from pathlib import Path

from ..models import JobStatus, ReconstructionQuality
from .workers.base import ProgressCallback, ReconstructionWorker


async def run_gpu_pipeline(
    job_dir: Path,
    worker: ReconstructionWorker,
    progress_cb: ProgressCallback,
    quality: ReconstructionQuality,
) -> Path:
    """Isolate the accelerator-dependent worker call for later Modal/RunPod deployment."""
    job_id = job_dir.name
    frames_dir = job_dir / "frames"
    output_name = "scene.splat" if worker.name == "mock" else "scene.spz"
    output_path = job_dir / output_name
    await worker.reconstruct(
        job_id=job_id,
        frames_dir=frames_dir,
        output_path=output_path,
        progress_cb=progress_cb,
        quality=quality,
    )
    await progress_cb(JobStatus.compressing, 97, "Finalizing scene artifact...")
    if output_path.is_file():
        return output_path
    # Nerfstudio can emit a directly viewable PLY when the optional SPZ converter is absent.
    ply_path = output_path.with_suffix(".ply")
    if ply_path.is_file():
        return ply_path
    raise RuntimeError("The reconstruction worker did not create a splat artifact.")
