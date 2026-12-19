import asyncio
import logging
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from sqlalchemy import update

from ..config import (
    get_colab_worker_stale_seconds,
    get_modal_job_max_age_seconds,
    get_modal_stale_check_seconds,
)
from ..models import (
    GeoPoint,
    JobCallbackPayload,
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

TERMINAL_STATUSES = {JobStatus.ready.value, JobStatus.failed.value}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse_iso(ts: str) -> datetime:
    dt = datetime.fromisoformat(ts)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


def _estimate_remaining_seconds(
    stage: JobStatus,
    progress: int,
    quality: ReconstructionQuality,
) -> Optional[int]:
    if stage == JobStatus.ready:
        return 0
    if stage == JobStatus.failed:
        return None
    duration = {
        JobStatus.queued: 120,
        JobStatus.filtering_frames: 20,
        JobStatus.aligning_cameras: 45,
        JobStatus.training_splats: {
            ReconstructionQuality.fast: 90,
            ReconstructionQuality.balanced: 160,
            ReconstructionQuality.high: 280,
        }[quality],
        JobStatus.compressing: 15,
    }.get(stage, 30)
    return max(3, round(duration * (100 - progress) / 100))


class JobManager:
    def __init__(self) -> None:
        self._workers: dict[ReconstructionBackend, ReconstructionWorker] = {
            ReconstructionBackend.nerfstudio: NerfstudioWorker(),
            ReconstructionBackend.colab: NerfstudioWorker(),
            ReconstructionBackend.local: NerfstudioWorker(),
            ReconstructionBackend.mock: MockSplatWorker(),
        }

    def initialize(self) -> None:
        initialize_database()
        with SessionLocal() as session:
            rows = session.query(JobRow).all()
            interrupted: list[str] = []
            queued: list[JobRow] = []
            for row in rows:
                is_remote_job = row.backend == ReconstructionBackend.modal.value or bool(row.call_id)
                if is_remote_job:
                    # Remote Modal jobs continue running across API restarts.
                    if row.backend == ReconstructionBackend.modal.value and row.status == JobStatus.queued.value and not row.call_id:
                        row.status = JobStatus.failed.value
                        row.stage = JobStatus.failed.value
                        row.message = "Modal dispatch interrupted before remote job started."
                        row.error_log = row.message
                        row.estimated_seconds_remaining = None
                        row.updated_at = _now()
                        interrupted.append(row.job_id)
                    continue

                if row.status == JobStatus.queued.value:
                    queued.append(row)
                elif row.status not in TERMINAL_STATUSES:
                    row.status = JobStatus.failed.value
                    row.stage = JobStatus.failed.value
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
                    stage=JobStatus.failed.value,
                    message="Queued job input is missing after server restart.",
                    error_log="Queued job input is missing after server restart.",
                    estimated_seconds_remaining=None,
                )

    def create_job(
        self,
        job_id: str,
        owner_id: str,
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
            owner_id=owner_id,
            status=JobStatus.queued.value,
            stage=JobStatus.queued.value,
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

    def create_remote_job(
        self,
        *,
        job_id: str,
        owner_id: str,
        input_kind: str,
        fps: int,
        gps: Optional[GeoPoint] = None,
        quality: ReconstructionQuality = ReconstructionQuality.fast,
        backend: ReconstructionBackend = ReconstructionBackend.modal,
        work_dir: Optional[Path] = None,
        input_path: Optional[Path] = None,
    ) -> ReconstructionJob:
        now = _now()
        row = JobRow(
            job_id=job_id,
            owner_id=owner_id,
            call_id=None,
            status=JobStatus.queued.value,
            stage=JobStatus.queued.value,
            progress=0,
            backend=backend.value,
            quality=quality.value,
            message=(
                "Upload received. Waiting for the Colab GPU worker..."
                if backend == ReconstructionBackend.colab
                else "Upload received. Dispatching to Modal GPU worker..."
            ),
            gps=gps.model_dump() if gps else None,
            created_at=now,
            updated_at=now,
            work_dir=str(work_dir) if work_dir else "",
            input_path=str(input_path) if input_path else "",
            input_kind=input_kind,
            fps=fps,
            estimated_seconds_remaining=90 if quality == ReconstructionQuality.fast else 240,
        )
        with SessionLocal() as session:
            session.add(row)
            session.commit()
            session.refresh(row)
        return self._to_model(row)

    def claim_colab_job(self, worker_id: str) -> Optional[dict[str, object]]:
        """Atomically claim one queued Colab job and return its input metadata."""
        stale_before = datetime.now(timezone.utc).timestamp() - get_colab_worker_stale_seconds()
        stale_before_iso = datetime.fromtimestamp(stale_before, timezone.utc).isoformat()
        now = _now()
        with SessionLocal() as session:
            session.execute(
                update(JobRow)
                .where(
                    JobRow.backend == ReconstructionBackend.colab.value,
                    JobRow.status.in_(
                        [
                            JobStatus.filtering_frames.value,
                            JobStatus.aligning_cameras.value,
                            JobStatus.training_splats.value,
                            JobStatus.compressing.value,
                        ]
                    ),
                    JobRow.updated_at < stale_before_iso,
                )
                .values(
                    status=JobStatus.queued.value,
                    stage=JobStatus.queued.value,
                    progress=0,
                    call_id=None,
                    message="Colab worker disconnected; job returned to the queue.",
                    updated_at=now,
                )
            )
            session.commit()

        for _ in range(3):
            with SessionLocal() as session:
                row = (
                    session.query(JobRow)
                    .filter(
                        JobRow.backend == ReconstructionBackend.colab.value,
                        JobRow.status == JobStatus.queued.value,
                    )
                    .order_by(JobRow.created_at.asc())
                    .first()
                )
                if row is None:
                    return None
                claimed = session.execute(
                    update(JobRow)
                    .where(
                        JobRow.job_id == row.job_id,
                        JobRow.backend == ReconstructionBackend.colab.value,
                        JobRow.status == JobStatus.queued.value,
                    )
                    .values(
                        status=JobStatus.filtering_frames.value,
                        stage=JobStatus.filtering_frames.value,
                        progress=5,
                        call_id=worker_id,
                        message="Colab GPU worker claimed the job.",
                        updated_at=_now(),
                    )
                )
                session.commit()
                if not claimed.rowcount:
                    continue
                session.refresh(row)
                return {
                    "job_id": row.job_id,
                    "input_kind": row.input_kind,
                    "quality": row.quality,
                    "fps": row.fps,
                }
        return None

    def get_colab_input_path(self, job_id: str) -> Optional[tuple[Path, str]]:
        with SessionLocal() as session:
            row = session.get(JobRow, job_id)
            if (
                row is None
                or row.backend != ReconstructionBackend.colab.value
                or row.status in TERMINAL_STATUSES
                or not row.call_id
            ):
                return None
            path = Path(row.input_path)
            work_dir = Path(row.work_dir)
            try:
                path.resolve().relative_to(work_dir.resolve())
            except ValueError:
                return None
            return path, row.input_kind

    def attach_modal_call(
        self,
        job_id: str,
        *,
        call_id: str,
        input_key: str,
    ) -> ReconstructionJob:
        with SessionLocal() as session:
            row = session.get(JobRow, job_id)
            if row is None:
                raise RuntimeError(f"Reconstruction job {job_id} no longer exists.")
            row.call_id = call_id
            row.input_key = input_key
            if row.status == JobStatus.queued.value:
                row.message = "Queued on Modal serverless GPU worker."
            row.updated_at = _now()
            session.commit()
            session.refresh(row)
            return self._to_model(row)

    def get_job(self, job_id: str) -> Optional[ReconstructionJob]:
        with SessionLocal() as session:
            row = session.get(JobRow, job_id)
            return self._to_model(row) if row else None

    def list_jobs(self, owner_id: str) -> list[ReconstructionJob]:
        with SessionLocal() as session:
            rows = (
                session.query(JobRow)
                .filter(JobRow.owner_id == owner_id)
                .order_by(JobRow.created_at.desc())
                .limit(200)
                .all()
            )
            return [self._to_model(row) for row in rows]

    @staticmethod
    def _to_model(row: JobRow) -> ReconstructionJob:
        return ReconstructionJob(
            job_id=row.job_id,
            call_id=row.call_id,
            status=JobStatus(row.status),
            stage=row.stage or row.status,
            progress=row.progress,
            backend=ReconstructionBackend(row.backend),
            quality=ReconstructionQuality(row.quality),
            message=row.message,
            error_log=row.error_log,
            error=row.error_log,
            splat_url=row.splat_url,
            output_url=row.splat_url,
            frames_extracted=row.frames_extracted,
            splat_count=row.splat_count,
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
            if "status" in fields and "stage" not in fields:
                status_val = fields["status"]
                row.stage = status_val.value if isinstance(status_val, JobStatus) else str(status_val)
            row.updated_at = _now()
            session.commit()

    @staticmethod
    def _upsert_splat_scene(
        session: object,
        *,
        job_id: str,
        splat_url: str,
        source_url: Optional[str],
        gps: Optional[dict],
        quality: str,
        frame_count: Optional[int],
        splat_count: Optional[int] = None,
    ) -> None:
        now = _now()
        payload: dict[str, object] = {
            "id": job_id,
            "title": f"Reconstruction {job_id[:8]}",
            "mode": SceneMode.splat.value,
            "splat_url": splat_url,
            "video_url": source_url,
            "gps": gps,
            "quality": quality,
            "frames_extracted": frame_count,
        }
        if splat_count is not None:
            payload["splat_count"] = splat_count

        scene = session.get(SceneRow, job_id)  # type: ignore[attr-defined]
        job = session.get(JobRow, job_id)  # type: ignore[attr-defined]
        owner_id = job.owner_id if job else "legacy"
        if scene is None:
            session.add(  # type: ignore[attr-defined]
                SceneRow(
                    scene_id=job_id,
                    owner_id=owner_id,
                    title=str(payload["title"]),
                    mode=SceneMode.splat.value,
                    payload=payload,
                    created_at=now,
                    updated_at=now,
                )
            )
        else:
            scene.payload = payload
            scene.updated_at = now

    def apply_modal_callback(
        self,
        job_id: str,
        payload: JobCallbackPayload,
        *,
        source_url: Optional[str] = None,
    ) -> Optional[ReconstructionJob]:
        with SessionLocal() as session:
            row = session.get(JobRow, job_id)
            if row is None:
                return None

            # Never regress a job that already reached a terminal state.
            if row.status in TERMINAL_STATUSES:
                return self._to_model(row)

            target_status = payload.status
            if target_status is None and payload.stage:
                target_status = JobStatus(payload.stage)
            if target_status is None:
                target_status = JobStatus(row.status)

            row.status = target_status.value
            row.stage = payload.stage or target_status.value

            quality = ReconstructionQuality(row.quality)
            if target_status == JobStatus.ready:
                row.progress = 100
                row.estimated_seconds_remaining = 0
                row.message = payload.message or "Reconstruction is ready."
            elif target_status == JobStatus.failed:
                row.progress = 100
                row.estimated_seconds_remaining = None
                row.message = payload.message or "Reconstruction failed."
            else:
                if payload.progress is not None:
                    row.progress = max(0, min(99, int(payload.progress)))
                if payload.message is not None:
                    row.message = payload.message
                row.estimated_seconds_remaining = _estimate_remaining_seconds(
                    target_status, row.progress, quality
                )

            resolved_url = payload.output_url or payload.splat_url
            if resolved_url:
                row.splat_url = resolved_url

            resolved_frames = (
                payload.frame_count
                if payload.frame_count is not None
                else payload.frames_extracted
            )
            if resolved_frames is not None:
                row.frames_extracted = resolved_frames

            if payload.splat_count is not None:
                row.splat_count = payload.splat_count

            if payload.error is not None:
                row.error_log = payload.error
            elif target_status == JobStatus.failed and not row.error_log:
                row.error_log = row.message

            row.updated_at = _now()

            if target_status == JobStatus.ready and row.splat_url:
                self._upsert_splat_scene(
                    session,
                    job_id=job_id,
                    splat_url=row.splat_url,
                    source_url=source_url,
                    gps=row.gps,
                    quality=row.quality,
                    frame_count=row.frames_extracted,
                    splat_count=row.splat_count,
                )

            session.commit()
            session.refresh(row)
            return self._to_model(row)

    def mark_modal_failed(
        self,
        job_id: str,
        error_message: str,
        message: str = "Reconstruction failed on Modal GPU worker.",
    ) -> Optional[ReconstructionJob]:
        return self.apply_modal_callback(
            job_id,
            JobCallbackPayload(
                status=JobStatus.failed,
                stage=JobStatus.failed.value,
                progress=100,
                message=message,
                error=error_message,
            ),
        )

    async def _fail_stale_modal_job(
        self,
        job_id: str,
        error_message: str,
        message: str,
    ) -> Optional[ReconstructionJob]:
        failed = self.mark_modal_failed(job_id, error_message, message=message)
        await self.cleanup_remote_input(job_id)
        return failed

    async def get_job_with_stale_check(self, job_id: str) -> Optional[ReconstructionJob]:
        with SessionLocal() as session:
            row = session.get(JobRow, job_id)
            if row is None:
                return None
            model = self._to_model(row)
            call_id = row.call_id
            backend = row.backend
            status = row.status
            updated_at = row.updated_at
            created_at = row.created_at

        if backend != ReconstructionBackend.modal.value or not call_id or status in TERMINAL_STATUSES:
            return model

        now = datetime.now(timezone.utc)
        updated_age = (now - _parse_iso(updated_at)).total_seconds()
        created_age = (now - _parse_iso(created_at)).total_seconds()

        if updated_age < get_modal_stale_check_seconds():
            return model

        import modal
        import modal.exception

        try:
            call = modal.FunctionCall.from_id(call_id)
            result = await asyncio.to_thread(call.get, 0)
            if isinstance(result, dict) and (result.get("output_url") or result.get("splat_url")):
                recovered = self.apply_modal_callback(
                    job_id,
                    JobCallbackPayload(
                        status=JobStatus.ready,
                        stage=JobStatus.ready.value,
                        progress=100,
                        message=str(result.get("message") or "Reconstruction is ready."),
                        output_url=result.get("output_url") or result.get("splat_url"),
                        frame_count=result.get("frame_count"),
                        splat_count=result.get("splat_count"),
                    ),
                )
                await self.cleanup_remote_input(job_id)
                return recovered
            return await self._fail_stale_modal_job(
                job_id,
                "Modal GPU job finished without returning a valid output_url.",
                "Reconstruction finished without an output artifact.",
            )
        except (modal.exception.FunctionTimeoutError, modal.exception.ExecTimeoutError) as exc:
            return await self._fail_stale_modal_job(
                job_id,
                f"Modal GPU worker timed out: {exc}"[:500],
                "Reconstruction timed out on GPU worker.",
            )
        except (modal.exception.OutputExpiredError, modal.exception.NotFoundError) as exc:
            return await self._fail_stale_modal_job(
                job_id,
                f"Modal function call lost or expired: {type(exc).__name__}: {exc}"[:500],
                "Reconstruction job expired before completing.",
            )
        except (TimeoutError, modal.exception.TimeoutError):
            if created_age > get_modal_job_max_age_seconds():
                return await self._fail_stale_modal_job(
                    job_id,
                    f"Modal GPU job exceeded maximum runtime ({get_modal_job_max_age_seconds()}s) without completing.",
                    "Reconstruction timed out.",
                )
            return model
        except (
            modal.exception.RemoteError,
            modal.exception.ExecutionError,
            modal.exception.FunctionCallError,
            modal.exception.InternalFailure,
        ) as exc:
            return await self._fail_stale_modal_job(
                job_id,
                f"{type(exc).__name__}: {exc}"[:500],
                "Reconstruction failed on Modal GPU worker.",
            )
        except Exception as exc:
            logger.warning("Modal stale-job check failed for %s (%s): %s", job_id, call_id, exc)
            if created_age > get_modal_job_max_age_seconds():
                return await self._fail_stale_modal_job(
                    job_id,
                    f"Modal status check timed out after {round(created_age)}s: {exc}"[:500],
                    "Reconstruction stalled and timed out.",
                )
            return model

    @staticmethod
    async def cleanup_remote_input(job_id: str) -> None:
        if not storage_service.is_remote:
            return
        try:
            await asyncio.to_thread(storage_service.delete_prefix, f"uploads/{job_id}")
        except Exception as exc:
            logger.warning("Failed to clean up R2 input prefix uploads/%s: %s", job_id, exc)

    def _schedule(self, job_id: str, work_dir: Path, input_path: Path, input_kind: str) -> None:
        with SessionLocal() as session:
            claimed = session.execute(
                update(JobRow)
                .where(JobRow.job_id == job_id, JobRow.status == JobStatus.queued.value)
                .values(
                    status=JobStatus.filtering_frames.value,
                    stage=JobStatus.filtering_frames.value,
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
                remaining = _estimate_remaining_seconds(stage, progress, quality)
                self._update(
                    job_id,
                    status=stage,
                    stage=stage.value,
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

            with SessionLocal() as session:
                self._upsert_splat_scene(
                    session,
                    job_id=job_id,
                    splat_url=splat_url,
                    source_url=source_url,
                    gps=job.gps.model_dump() if job.gps else None,
                    quality=quality.value,
                    frame_count=frame_count,
                )
                session.commit()

            self._update(
                job_id,
                status=JobStatus.ready,
                stage=JobStatus.ready.value,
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
                    stage=JobStatus.failed.value,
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
