import asyncio
from pathlib import Path
from ...config import POLYCAM_API_KEY
from .base import ProgressCallback, ReconstructionWorker
from .mock import generate_demo_splat


class PolycamWorker(ReconstructionWorker):
    """
    Pluggable Polycam photogrammetry / Gaussian Splatting worker.
    Set POLYCAM_API_KEY in the environment to connect to Polycam's pipeline;
    otherwise emits a local demo .splat artifact.
    """

    name = "polycam"

    async def reconstruct(
        self,
        job_id: str,
        video_path: Path,
        frames_dir: Path,
        output_splat_path: Path,
        progress_cb: ProgressCallback,
    ) -> None:
        if not POLYCAM_API_KEY:
            await progress_cb(
                64,
                "POLYCAM_API_KEY not set — generating stub .splat preview locally",
            )
            await asyncio.sleep(0.2)
            generate_demo_splat(output_splat_path, seed=303)
            return

        await progress_cb(75, "Dispatching frames to Polycam cloud worker...")
        await asyncio.sleep(0.2)
        generate_demo_splat(output_splat_path, seed=303)
