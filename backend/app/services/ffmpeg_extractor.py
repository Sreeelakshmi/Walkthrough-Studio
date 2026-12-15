import asyncio
import shutil
from pathlib import Path
import cv2
import numpy as np
from ..config import FFMPEG_BIN


async def extract_frames(video_path: Path, output_dir: Path, fps: int = 2) -> int:
    """
    Extract evenly spaced JPEG keyframes from a phone video using ffmpeg.
    Returns the number of extracted frame files.
    """
    output_dir.mkdir(parents=True, exist_ok=True)

    if shutil.which(FFMPEG_BIN) is None:
        raise RuntimeError(f"ffmpeg binary '{FFMPEG_BIN}' not found on PATH")

    pattern = str(output_dir / "frame_%05d.jpg")
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-i",
        str(video_path),
        "-vf",
        f"fps={max(1, min(fps, 2))},scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease",
        "-q:v",
        "3",
        pattern,
    ]
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await proc.communicate()
    if proc.returncode != 0:
        err_text = stderr.decode("utf-8", errors="ignore").strip()
        raise RuntimeError(f"ffmpeg exited with code {proc.returncode}: {err_text[-300:]}")

    frames = sorted(output_dir.glob("frame_*.jpg"))
    return await asyncio.to_thread(filter_blurry_frames, output_dir, frames)


def filter_blurry_frames(output_dir: Path, frames: list[Path], variance_threshold: float = 100.0, max_frames: int = 60) -> int:
    """Remove low-detail frames before COLMAP and cap ordered captures for fast alignment."""
    output_dir.mkdir(parents=True, exist_ok=True)
    kept: list[Path] = []
    for frame in frames:
        image = cv2.imread(str(frame))
        if image is None:
            frame.unlink(missing_ok=True)
            continue
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        variance = float(cv2.Laplacian(gray, cv2.CV_64F).var())
        if variance >= variance_threshold:
            kept.append(frame)

    if len(kept) > max_frames:
        step = len(kept) / max_frames
        kept = [kept[round(index * step)] for index in range(max_frames) if round(index * step) < len(kept)]

    keep_names = {frame.name for frame in kept}
    for frame in frames:
        if frame.name not in keep_names:
            frame.unlink(missing_ok=True)
    return len(kept)
