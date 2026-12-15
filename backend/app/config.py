import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.getenv("WALKTHROUGH_DATA_DIR", str(BASE_DIR / "storage")))
STORAGE_DIR = Path(os.getenv("STORAGE_DIR", str(DATA_DIR)))
ARTIFACTS_DIR = DATA_DIR / "artifacts"
JOBS_DIR = DATA_DIR / "jobs"

DATABASE_URL = os.getenv(
    "DATABASE_URL",
    f"sqlite:///{(DATA_DIR / 'walkthrough.sqlite3').as_posix()}",
)
APP_ENV = os.getenv("APP_ENV", "production").lower()
WALKTHROUGH_MOCK = os.getenv("WALKTHROUGH_MOCK", "false").lower() in {"1", "true", "yes"}
MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_BYTES", str(250 * 1024 * 1024)))
UPLOAD_CHUNK_BYTES = 1024 * 1024

FFMPEG_BIN = os.getenv("FFMPEG_BIN", "ffmpeg")
DEFAULT_FPS = int(os.getenv("DEFAULT_EXTRACT_FPS", "2"))

NERFSTUDIO_BIN = os.getenv("NERFSTUDIO_BIN", "ns-train")
NS_PROCESS_DATA_BIN = os.getenv("NS_PROCESS_DATA_BIN", "ns-process-data")
NS_EXPORT_BIN = os.getenv("NS_EXPORT_BIN", "ns-export")
SPZ_CONVERT_BIN = os.getenv("SPZ_CONVERT_BIN", "spz-convert")

S3_BUCKET = os.getenv("S3_BUCKET", "")
S3_ENDPOINT_URL = os.getenv("S3_ENDPOINT_URL", "")
S3_REGION = os.getenv("S3_REGION", "auto")
S3_ACCESS_KEY_ID = os.getenv("S3_ACCESS_KEY_ID", "")
S3_SECRET_ACCESS_KEY = os.getenv("S3_SECRET_ACCESS_KEY", "")
CORS_ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.getenv("CORS_ALLOWED_ORIGINS", "").split(",")
    if origin.strip()
]
CORS_ALLOWED_ORIGIN_REGEX = os.getenv(
    "CORS_ALLOWED_ORIGIN_REGEX",
    r"^(https?://localhost(?::\d+)?|capacitor://localhost|ionic://localhost)$",
)


def ensure_directories() -> None:
    for directory in (DATA_DIR, STORAGE_DIR, ARTIFACTS_DIR, JOBS_DIR):
        directory.mkdir(parents=True, exist_ok=True)
