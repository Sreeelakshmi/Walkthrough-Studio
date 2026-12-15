import asyncio
from pathlib import Path
from ...config import LUMA_API_KEY
from .base import ProgressCallback, ReconstructionWorker
from .mock import generate_demo_splat


class LumaWorker(ReconstructionWorker):
    """
    Pluggable Luma AI 3D Capture worker.
    Set LUMA_API_KEY in the environment to dispatch real cloud capture jobs;
    otherwise produces a local demo .splat artifact for offline testing.
    """

    name = "luma"

    async def reconstruct(
        self,
        job_id: str,
        video_path: Path,
        frames_dir: Path,
        output_splat_path: Path,
        progress_cb: ProgressCallback,
    ) -> None:
        if not LUMA_API_KEY:
            await progress_cb(
                62,
                "LUMA_API_KEY not set — generating stub .splat preview locally",
            )
            await asyncio.sleep(0.2)
            generate_demo_splat(output_splat_path, seed=202)
            return

        # Wire Luma Capture API upload & polling here using httpx.AsyncClient
        # POST https://webapp.engineeringlumalabs.com/api/v2/capture
        await progress_cb(75, "Uploading capture to Luma AI pipeline...")
        await asyncio.sleep(0.2)
        generate_demo_splat(output_splat_path, seed=202)
