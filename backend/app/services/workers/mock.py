import asyncio
import math
import random
import struct
from pathlib import Path
from ...models import JobStatus, ReconstructionQuality
from .base import ProgressCallback, ReconstructionWorker


def generate_demo_splat(output_path: Path, seed: int = 101) -> int:
    """Write a lightweight, valid binary .splat scene (32 bytes per splat)."""
    rng = random.Random(seed)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    splats: list[tuple[tuple[float, float, float], tuple[float, float, float], tuple[int, int, int, int]]] = []

    # Ground plane
    for gx in range(-18, 19):
        for gz in range(-18, 19):
            x = gx * 0.25
            z = gz * 0.25
            checker = (gx + gz) % 2 == 0
            color = (48, 136, 184, 235) if checker else (30, 41, 59, 235)
            splats.append(((x, 0.0, z), (0.14, 0.02, 0.14), color))

    # Reconstructed centerpiece helix
    for i in range(420):
        t = i * 0.06
        px = math.cos(t) * (0.4 + 0.35 * math.sin(t * 0.5))
        py = 0.25 + (i / 420.0) * 2.2
        pz = math.sin(t) * (0.4 + 0.35 * math.sin(t * 0.5))
        r = int(90 + 140 * (0.5 + 0.5 * math.cos(t)))
        g = int(180 + 60 * (0.5 + 0.5 * math.sin(t)))
        b = 248
        splats.append(((px, py, pz), (0.08, 0.08, 0.08), (r, g, b, 248)))

    # Surrounding ambient point accents
    for _ in range(250):
        splats.append((
            (rng.uniform(-3.2, 3.2), rng.uniform(0.2, 2.6), rng.uniform(-3.2, 3.2)),
            (0.07, 0.07, 0.07),
            (rng.randint(70, 210), rng.randint(140, 235), rng.randint(180, 255), 210),
        ))

    with open(output_path, "wb") as f:
        for pos, scale, rgba in splats:
            f.write(struct.pack("<fff", *pos))
            f.write(struct.pack("<fff", *scale))
            f.write(struct.pack("<BBBB", *rgba))
            f.write(struct.pack("<BBBB", 255, 128, 128, 128))

    return len(splats)


class MockSplatWorker(ReconstructionWorker):
    name = "mock"

    async def reconstruct(
        self,
        job_id: str,
        frames_dir: Path,
        output_path: Path,
        progress_cb: ProgressCallback,
        quality: ReconstructionQuality = ReconstructionQuality.fast,
    ) -> None:
        await progress_cb(JobStatus.aligning_cameras, 25, "Mock: aligning ordered camera frames...")
        await asyncio.sleep(0.2)
        await progress_cb(JobStatus.training_splats, 65, "Mock: training demo splat...")
        await asyncio.sleep(0.2)
        count = generate_demo_splat(output_path, seed=hash(job_id) & 0xFFFF)
        await progress_cb(JobStatus.compressing, 92, f"Mock: exported {count} demo splats.")
