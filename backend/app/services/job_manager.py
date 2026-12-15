import asyncio
import logging
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from sqlalchemy import update

from ..models import (
    GeoPoint,
    JobStatus,
    ReconstructionBackend,
    ReconstructionJob,
    ReconstructionQuality,
    SceneMode,
)
from .database import JobRow, SceneRow, SessionLocal, initialize_database
from .ffmpeg_extractor import extract_frames, filter_blurry_frames
from .pipeline import run_gpu_pipeline
from .storage import storage_service
from .workers.base import ReconstructionWorker
from .workers.mock import MockSplatWorker
from .workers.nerfstudio import NerfstudioWorker

logger = logging.getLogger(__name__)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class JobManager:
    def __init__(self) -> None:
        self._workers: dict[ReconstructionBackend, ReconstructionWorker] = {
            ReconstructionBackend.nerfstudio: NerfstudioWorker(),
            ReconstructionBackend.mock: MockSplatWorker(),
        }

    def initialize(self) -> None:
        initialize_database()
        with SessionLocal() as session:
            rows = session.query(JobRow).all()
            interrupted: list[str] = []
            queued: list[JobRow] = []
            for row in rows:
                if row.status == JobStatus.queued.value:
                    queued.append(row)
                elif row.status not in {JobStatus.ready.value, JobStatus.failed.value}:
                    row.status = JobStatus.failed.value
                    row.message = "Reconstruction interrupted by a server restart."
                    row.error_log = row.message
                    row.estimated_seconds_remaining = None
                    row.updated_at = _now()
                    interrupted.append(row.job_id)
            session.commit()

        for job_id in interrupted:
            logger.warning("Marking interrupted reconstruction job %s as failed", job_id)
        for row in queued:
            work_dir = Path(row.work_dir)
            input_path = Path(row.input_path)
            if work_dir.is_dir() and input_path.exists():
                self._schedule(row.job_id, work_dir, input_path, row.input_kind)
            else:
                self._update(
                    row.job_id,
                    status=JobStatus.failed,
                    message="Queued job input is missing after server restart.",
                    error_log="Queued job input is missing after server restart.",
                    estimated_seconds_remaining=None,
                )

    def create_job(
        self,
        job_id: str,
        work_dir: Path,
        input_path: Path,
        input_kind: str,
        backend: ReconstructionBackend,
        fps: int,
        gps: Optional[GeoPoint] = None,
        quality: ReconstructionQuality = ReconstructionQuality.fast,
    ) -> ReconstructionJob:
        now = _now()
        row = JobRow(
            job_id=job_id,
            status=JobStatus.queued.value,
            progress=0,
            backend=backend.value,
            quality=quality.value,
            message="Upload saved. Waiting for reconstruction worker.",
            gps=gps.model_dump() if gps else None,
            created_at=now,
            updated_at=now,
            work_dir=str(work_dir),
            input_path=str(input_path),
            input_kind=input_kind,
            fps=fps,
            estimated_seconds_remaining=90 if quality == ReconstructionQuality.fast else 240,
        )
        with SessionLocal() as session:
            session.add(row)
            session.commit()
        self._schedule(job_id, work_dir, input_path, input_kind)
        return self._to_model(row)

    def get_job(self, job_id: str) -> Optional[ReconstructionJob]:
        with SessionLocal() as session:
            row = session.get(JobRow, job_id)
            return self._to_model(row) if row else None

    def list_jobs(self) -> list[ReconstructionJob]:
        with SessionLocal() as session:
            rows = session.query(JobRow).order_by(JobRow.created_at.desc()).limit(200).all()
            return [self._to_model(row) for row in rows]

    @staticmethod
    def _to_model(row: JobRow) -> ReconstructionJob:
        return ReconstructionJob(
            job_id=row.job_id,
            status=JobStatus(row.status),
            progress=row.progress,
            backend=ReconstructionBackend(row.backend),
            quality=ReconstructionQuality(row.quality),
            message=row.message,
            error_log=row.error_log,
            splat_url=row.splat_url,
            frames_extracted=row.frames_extracted,
            estimated_seconds_remaining=row.estimated_seconds_remaining,
            gps=GeoPoint(**row.gps) if row.gps else None,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    def _update(self, job_id: str, **fields: object) -> None:
        with SessionLocal() as session:
            row = session.get(JobRow, job_id)
            if row is None:
                raise RuntimeError(f"Reconstruction job {job_id} no longer exists.")
            for key, value in fields.items():
                setattr(row, key, value.value if isinstance(value, JobStatus) else value)
            row.updated_at = _now()
            session.commit()

    def _schedule(self, job_id: str, work_dir: Path, input_path: Path, input_kind: str) -> None:
        with SessionLocal() as session:
            claimed = session.execute(
                update(JobRow)
                .where(JobRow.job_id == job_id, JobRow.status == JobStatus.queued.value)
                .values(
                    status=JobStatus.filtering_frames.value,
                    progress=5,
                    message="Worker claimed job; preparing frames.",
                    updated_at=_now(),
                )
            )
            session.commit()
        if claimed.rowcount:
            asyncio.create_task(self._run_pipeline(job_id, work_dir, input_path, input_kind))

    async def _run_pipeline(
        self,
        job_id: str,
        work_dir: Path,
        input_path: Path,
        input_kind: str,
    ) -> None:
        frames_dir = work_dir / "frames"
        try:
            job = self.get_job(job_id)
            if job is None:
                raise RuntimeError(f"Reconstruction job {job_id} was not found.")

            self._update(
                job_id,
                status=JobStatus.filtering_frames,
                progress=8,
                message="Filtering blurry frames and preparing ordered camera images...",
            )
            if input_kind == "keyframes":
                frames_dir.mkdir(parents=True, exist_ok=True)
                supported = {".jpg", ".jpeg", ".png", ".webp"}
                source_frames = sorted(
                    path for path in input_path.iterdir()
                    if path.is_file() and path.suffix.lower() in supported
                )
                for index, frame in enumerate(source_frames):
                    shutil.copy2(frame, frames_dir / f"frame_{index:05d}{frame.suffix.lower()}")
                frame_count = await asyncio.to_thread(
                    filter_blurry_frames,
                    frames_dir,
                    sorted(frames_dir.iterdir()),
                )
            else:
                frame_count = await extract_frames(input_path, frames_dir, fps=self._fps(job_id))

            if frame_count < 3:
                raise RuntimeError(
                    f"Only {frame_count} usable frames remain after blur filtering; capture at least 3 sharp frames."
                )
            self._update(
                job_id,
                frames_extracted=frame_count,
                progress=15,
                message=f"Kept {frame_count} sharp frames. Preparing camera alignment...",
            )

            worker = self._workers[job.backend]
            quality = job.quality

            async def on_progress(stage: JobStatus, progress: int, message: str) -> None:
                duration = {
                    JobStatus.filtering_frames: 20,
                    JobStatus.aligning_cameras: 45,
                    JobStatus.training_splats: {
                        ReconstructionQuality.fast: 90,
                        ReconstructionQuality.balanced: 160,
                        ReconstructionQuality.high: 280,
                    }[quality],
                    JobStatus.compressing: 15,
                }.get(stage, 30)
                remaining = max(3, round(duration * (100 - progress) / 100))
                self._update(
                    job_id,
                    status=stage,
                    progress=max(15, min(98, progress)),
                    message=message,
                    estimated_seconds_remaining=remaining,
                )

            output_path = await run_gpu_pipeline(
                job_dir=work_dir,
                worker=worker,
                progress_cb=on_progress,
                quality=quality,
            )
            if not output_path.is_file():
                raise RuntimeError("Reconstruction worker completed without an output artifact.")

            artifact_key = f"scenes/{job_id}/{output_path.name}"
            await asyncio.to_thread(storage_service.put_file, output_path, artifact_key)
            splat_url = f"/api/media/{job_id}/{output_path.name}"
            source_url = None
            if input_kind == "video":
                source_suffix = input_path.suffix.lower()
                source_key = f"scenes/{job_id}/source{source_suffix}"
                await asyncio.to_thread(storage_service.put_file, input_path, source_key)
                source_url = f"/api/media/{job_id}/source{source_suffix}"

            now = _now()
            payload = {
                "id": job_id,
                "title": f"Reconstruction {job_id[:8]}",
                "mode": SceneMode.splat.value,
                "splat_url": splat_url,
                "video_url": source_url,
                "gps": job.gps.model_dump() if job.gps else None,
                "quality": quality.value,
                "frames_extracted": frame_count,
            }
            with SessionLocal() as session:
                scene = session.get(SceneRow, job_id)
                if scene is None:
                    session.add(SceneRow(
                        scene_id=job_id,
                        title=payload["title"],
                        mode=SceneMode.splat.value,
                        payload=payload,
                        created_at=now,
                        updated_at=now,
                    ))
                else:
                    scene.payload = payload
                    scene.updated_at = now
                session.commit()

            self._update(
                job_id,
                status=JobStatus.ready,
                progress=100,
                splat_url=splat_url,
                message="Reconstruction is ready.",
                estimated_seconds_remaining=0,
            )
        except Exception as exc:
            logger.exception("Reconstruction job %s failed", job_id)
            try:
                self._update(
                    job_id,
                    status=JobStatus.failed,
                    progress=100,
                    message="Reconstruction failed.",
                    error_log=f"{type(exc).__name__}: {exc}",
                    estimated_seconds_remaining=None,
                )
            except Exception:
                logger.exception("Could not persist failure state for job %s", job_id)
        finally:
            await asyncio.to_thread(shutil.rmtree, work_dir, ignore_errors=True)

    def _fps(self, job_id: str) -> int:
        with SessionLocal() as session:
            row = session.get(JobRow, job_id)
            return row.fps if row else 2


job_manager = JobManager()
