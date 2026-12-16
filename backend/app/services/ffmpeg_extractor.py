import asyncio
import logging
import shutil
from pathlib import Path
import cv2
import numpy as np
from ..config import FFMPEG_BIN

logger = logging.getLogger(__name__)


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


def filter_blurry_frames(
    output_dir: Path,
    frames: list[Path],
    variance_threshold: float = 100.0,
    max_frames: int = 60,
    fallback_threshold: float = 12.0,
) -> int:
    """Remove unusable frames, tolerate softer phone captures, and cap frames for COLMAP."""
    output_dir.mkdir(parents=True, exist_ok=True)
    kept: list[Path] = []
    scored: list[tuple[Path, float]] = []
    for frame in frames:
        image = cv2.imread(str(frame))
        if image is None:
            frame.unlink(missing_ok=True)
            continue
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        variance = float(cv2.Laplacian(gray, cv2.CV_64F).var())
        scored.append((frame, variance))
        if variance >= variance_threshold:
            kept.append(frame)

    # A fixed Laplacian threshold varies with camera resolution and scene texture.
    # If it would leave COLMAP fewer than three images, keep frames with measurable
    # detail so the alignment stage can make the final quality decision.
    if len(kept) < 3:
        fallback = [frame for frame, variance in scored if variance >= fallback_threshold]
        if len(fallback) >= 3:
            kept = fallback

    scores = [variance for _, variance in scored]
    if scores:
        logger.info(
            "Frame sharpness: %d/%d passed strict cutoff %.1f; retained %d after fallback %.1f; score range %.1f–%.1f",
            sum(variance >= variance_threshold for _, variance in scored),
            len(frames),
            variance_threshold,
            len(kept),
            fallback_threshold,
            min(scores),
            max(scores),
        )

    if len(kept) > max_frames:
        step = len(kept) / max_frames
        kept = [kept[round(index * step)] for index in range(max_frames) if round(index * step) < len(kept)]

    keep_names = {frame.name for frame in kept}
    for frame in frames:
        if frame.name not in keep_names:
            frame.unlink(missing_ok=True)
    return len(kept)
