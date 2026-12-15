import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.getenv("WALKTHROUGH_DATA_DIR", str(BASE_DIR / "data")))
UPLOADS_DIR = DATA_DIR / "uploads"
FRAMES_DIR = DATA_DIR / "frames"
ARTIFACTS_DIR = DATA_DIR / "artifacts"

FFMPEG_BIN = os.getenv("FFMPEG_BIN", "ffmpeg")
FFPROBE_BIN = os.getenv("FFPROBE_BIN", "ffprobe")
DEFAULT_FPS = int(os.getenv("DEFAULT_EXTRACT_FPS", "2"))

NERFSTUDIO_BIN = os.getenv("NERFSTUDIO_BIN", "ns-train")
LUMA_API_KEY = os.getenv("LUMA_API_KEY", "")
POLYCAM_API_KEY = os.getenv("POLYCAM_API_KEY", "")


def ensure_directories() -> None:
    for directory in (DATA_DIR, UPLOADS_DIR, FRAMES_DIR, ARTIFACTS_DIR):
        directory.mkdir(parents=True, exist_ok=True)
