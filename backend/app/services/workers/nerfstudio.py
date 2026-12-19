import asyncio
import shutil
from pathlib import Path

from ...config import NERFSTUDIO_BIN, NS_EXPORT_BIN, NS_PROCESS_DATA_BIN, SPZ_CONVERT_BIN
from ...models import JobStatus, ReconstructionQuality
from .base import ProgressCallback, ReconstructionWorker


class NerfstudioWorker(ReconstructionWorker):
    """COLMAP sequential alignment, Nerfstudio splatfacto/gsplat training, and SPZ export."""

    name = "nerfstudio"

    async def reconstruct(
        self,
        job_id: str,
        frames_dir: Path,
        output_path: Path,
        progress_cb: ProgressCallback,
        quality: ReconstructionQuality = ReconstructionQuality.fast,
    ) -> None:
        try:
            import torch
        except ImportError as exc:
            raise RuntimeError("PyTorch with CUDA support is required for the Nerfstudio worker.") from exc
        if not torch.cuda.is_available():
            raise RuntimeError("No CUDA GPU is available. Enable the local mock worker for CPU-only development.")

        binaries = (NS_PROCESS_DATA_BIN, NERFSTUDIO_BIN, NS_EXPORT_BIN)
        missing = [binary for binary in binaries if shutil.which(binary) is None]
        if missing:
            raise RuntimeError(f"Required reconstruction tools not found on PATH: {', '.join(missing)}")

        workspace = output_path.parent / f"nerfstudio_{job_id}"
        processed_dir = workspace / "processed"
        outputs_dir = workspace / "outputs"
        workspace.mkdir(parents=True, exist_ok=True)

        await progress_cb(JobStatus.aligning_cameras, 18, "Aligning cameras with COLMAP sequential matching...")
        await self._run_cmd(
            [
                NS_PROCESS_DATA_BIN,
                "images",
                "--data",
                str(frames_dir),
                "--output-dir",
                str(processed_dir),
                "--matching-method",
                "sequential",
            ],
            progress_cb=progress_cb,
            stage=JobStatus.aligning_cameras,
            progress_start=18,
            progress_end=38,
            expected_seconds=45,
            progress_message="Aligning cameras with COLMAP sequential matching",
        )

        iterations = {
            ReconstructionQuality.fast: 7000,
            ReconstructionQuality.balanced: 12000,
            ReconstructionQuality.high: 20000,
        }[quality]
        await progress_cb(
            JobStatus.training_splats,
            42,
            f"Training splatfacto/gsplat for {iterations:,} iterations...",
        )
        await self._run_cmd(
            [
                NERFSTUDIO_BIN,
                "splatfacto",
                "--data",
                str(processed_dir),
                "--output-dir",
                str(outputs_dir),
                "--viewer.quit-on-train-completion",
                "True",
                "--max-num-iterations",
                str(iterations),
            ],
            progress_cb=progress_cb,
            stage=JobStatus.training_splats,
            progress_start=42,
            progress_end=83,
            expected_seconds={
                ReconstructionQuality.fast: 90,
                ReconstructionQuality.balanced: 160,
                ReconstructionQuality.high: 280,
            }[quality],
            progress_message=f"Training splatfacto/gsplat for {iterations:,} iterations",
        )

        config_files = sorted(outputs_dir.rglob("config.yml"))
        if not config_files:
            raise RuntimeError("Nerfstudio completed without producing a config.yml checkpoint.")

        await progress_cb(JobStatus.compressing, 88, "Exporting and compressing the Gaussian splat to SPZ...")
        export_dir = workspace / "export"
        await self._run_cmd(
            [
                NS_EXPORT_BIN,
                "gaussian-splat",
                "--load-config",
                str(config_files[-1]),
                "--output-dir",
                str(export_dir),
            ],
            progress_cb=progress_cb,
            stage=JobStatus.compressing,
            progress_start=88,
            progress_end=93,
            expected_seconds=15,
            progress_message="Exporting Gaussian splat PLY",
        )
        exported_ply = next(export_dir.glob("*.ply"), None)
        if exported_ply is None:
            raise RuntimeError("Nerfstudio did not export a Gaussian splat PLY file.")

        if shutil.which(SPZ_CONVERT_BIN):
            await self._run_cmd(
                [SPZ_CONVERT_BIN, str(exported_ply), str(output_path)],
                progress_cb=progress_cb,
                stage=JobStatus.compressing,
                progress_start=94,
                progress_end=96,
                expected_seconds=10,
                progress_message="Compressing the scene to SPZ",
            )
            artifact_path = output_path
        else:
            # PLY is larger than SPZ but is supported directly by the mobile viewer.
            # This keeps Nerfstudio usable in fresh Colab runtimes without extra binaries.
            artifact_path = output_path.with_suffix(".ply")
            shutil.copy2(exported_ply, artifact_path)

        if not artifact_path.is_file() or artifact_path.stat().st_size == 0:
            raise RuntimeError("Nerfstudio did not create a readable splat artifact.")

    @staticmethod
    async def _run_cmd(
        command: list[str],
        progress_cb: ProgressCallback | None = None,
        stage: JobStatus | None = None,
        progress_start: int = 0,
        progress_end: int = 0,
        expected_seconds: int = 1,
        progress_message: str = "Running reconstruction command",
    ) -> None:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        async def collect_output(reader: asyncio.StreamReader) -> bytes:
            tail = bytearray()
            while chunk := await reader.read(8192):
                tail.extend(chunk)
                if len(tail) > 8192:
                    del tail[:-8192]
            return bytes(tail)

        stdout_task = asyncio.create_task(collect_output(process.stdout))
        stderr_task = asyncio.create_task(collect_output(process.stderr))
        wait_task = asyncio.create_task(process.wait())
        started = asyncio.get_running_loop().time()
        try:
            while not wait_task.done():
                done, _ = await asyncio.wait({wait_task}, timeout=5)
                if not done and progress_cb and stage:
                    elapsed = asyncio.get_running_loop().time() - started
                    fraction = min(0.95, elapsed / max(1, expected_seconds))
                    progress = progress_start + round((progress_end - progress_start) * fraction)
                    eta = max(5, round(expected_seconds - elapsed))
                    await progress_cb(
                        stage,
                        progress,
                        f"{progress_message} · about {eta}s remaining",
                    )
            await wait_task
        except BaseException:
            if process.returncode is None:
                process.terminate()
                await process.wait()
            await asyncio.gather(stdout_task, stderr_task, return_exceptions=True)
            raise

        stdout, stderr = await asyncio.gather(stdout_task, stderr_task)
        if process.returncode != 0:
            output = (stdout + b"\n" + stderr).decode("utf-8", errors="replace")[-2000:]
            error = output.strip()
            raise RuntimeError(f"Command '{command[0]}' failed with exit code {process.returncode}: {error}")
