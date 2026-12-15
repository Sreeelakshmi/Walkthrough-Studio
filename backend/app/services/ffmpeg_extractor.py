import asyncio
import shutil
from pathlib import Path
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
        f"fps={max(1, min(fps, 15))}",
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
    return len(frames)
