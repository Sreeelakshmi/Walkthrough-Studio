from abc import ABC, abstractmethod
from pathlib import Path
from typing import Awaitable, Callable

ProgressCallback = Callable[[int, str], Awaitable[None]]


class ReconstructionWorker(ABC):
    """Pluggable interface for converting extracted video frames/clips into a .splat file."""

    name: str

    @abstractmethod
    async def reconstruct(
        self,
        job_id: str,
        video_path: Path,
        frames_dir: Path,
        output_splat_path: Path,
        progress_cb: ProgressCallback,
    ) -> None:
        """Run 3D reconstruction and write a valid .splat binary to output_splat_path."""
