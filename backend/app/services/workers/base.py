from abc import ABC, abstractmethod
from pathlib import Path
from typing import Awaitable, Callable
from ...models import JobStatus, ReconstructionQuality

ProgressCallback = Callable[[JobStatus, int, str], Awaitable[None]]


class ReconstructionWorker(ABC):
    """Pluggable interface for reconstructing a scene from ordered image frames."""

    name: str

    @abstractmethod
    async def reconstruct(
        self,
        job_id: str,
        frames_dir: Path,
        output_path: Path,
        progress_cb: ProgressCallback,
        quality: ReconstructionQuality = ReconstructionQuality.fast,
    ) -> None:
        """Run reconstruction and write the worker's native artifact to output_path."""
