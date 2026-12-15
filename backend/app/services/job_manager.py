import asyncio
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Optional

from ..config import ARTIFACTS_DIR, FRAMES_DIR
from ..models import GeoPoint, JobStatus, ReconstructionBackend, ReconstructionJob
from .ffmpeg_extractor import extract_frames
from .workers.base import ReconstructionWorker
from .workers.luma import LumaWorker
from .workers.mock import MockSplatWorker
from .workers.nerfstudio import NerfstudioWorker
from .workers.polycam import PolycamWorker


class JobManager:
    def __init__(self) -> None:
        self._jobs: Dict[str, ReconstructionJob] = {}
        self._workers: Dict[ReconstructionBackend, ReconstructionWorker] = {
            ReconstructionBackend.nerfstudio: NerfstudioWorker(),
            ReconstructionBackend.luma: LumaWorker(),
            ReconstructionBackend.polycam: PolycamWorker(),
            ReconstructionBackend.mock: MockSplatWorker(),
        }

    def create_job(
        self,
        video_path: Path,
        backend: ReconstructionBackend,
        fps: int,
        gps: Optional[GeoPoint] = None,
    ) -> ReconstructionJob:
        job_id = uuid.uuid4().hex[:12]
        job = ReconstructionJob(
            job_id=job_id,
            status=JobStatus.queued,
            progress=5,
            backend=backend,
            message="Video uploaded. Queued for ffmpeg frame extraction.",
            gps=gps,
            created_at=datetime.now(timezone.utc).isoformat(),
        )
        self._jobs[job_id] = job
        asyncio.create_task(self._run_pipeline(job_id, video_path, backend, fps))
        return job

    def get_job(self, job_id: str) -> Optional[ReconstructionJob]:
        return self._jobs.get(job_id)

    def list_jobs(self) -> list[ReconstructionJob]:
        return list(reversed(self._jobs.values()))

    async def _run_pipeline(
        self,
        job_id: str,
        video_path: Path,
        backend: ReconstructionBackend,
        fps: int,
    ) -> None:
        job = self._jobs[job_id]
        frames_dir = FRAMES_DIR / job_id
        output_splat = ARTIFACTS_DIR / job_id / "scene.splat"

        try:
            job.status = JobStatus.extracting_frames
            job.progress = 20
            job.message = f"Extracting video keyframes with ffmpeg at {fps} fps..."

            frame_count = await extract_frames(video_path, frames_dir, fps=fps)
            job.frames_extracted = frame_count
            job.status = JobStatus.reconstructing
            job.progress = 40
            job.message = f"Extracted {frame_count} frames. Starting {backend.value} worker..."

            worker = self._workers[backend]

            async def on_progress(pct: int, msg: str) -> None:
                job.progress = max(job.progress, min(99, pct))
                job.message = msg

            await worker.reconstruct(
                job_id=job_id,
                video_path=video_path,
                frames_dir=frames_dir,
                output_splat_path=output_splat,
                progress_cb=on_progress,
            )

            job.status = JobStatus.completed
            job.progress = 100
            job.splat_url = f"/artifacts/{job_id}/scene.splat"
            job.message = "3D Gaussian Splat reconstruction complete."
        except Exception as exc:
            job.status = JobStatus.failed
            job.message = f"Reconstruction failed: {exc}"


job_manager = JobManager()
