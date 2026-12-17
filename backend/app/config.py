import os
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env", override=False)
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
S3_PUBLIC_URL = os.getenv("S3_PUBLIC_URL", "")

# Reconstruction dispatch switch: "modal" | "local" | "mock"
VALID_RECONSTRUCTION_BACKENDS = {"modal", "local", "mock"}
RECONSTRUCTION_BACKEND = os.getenv("RECONSTRUCTION_BACKEND", "local").strip().lower()
MODAL_APP_NAME = os.getenv("MODAL_APP_NAME", "walkthrough-studio-gpu")
MODAL_FUNCTION_NAME = os.getenv("MODAL_FUNCTION_NAME", "reconstruct_splat")

# NOTE: CALLBACK_BASE_URL must be a publicly reachable HTTPS URL (for example, your
# deployed API domain or a temporary Cloudflare Tunnel such as
# `cloudflared tunnel --url http://127.0.0.1:8000` during local development) so Modal's
# remote cloud GPU container can deliver progress callbacks back to FastAPI.
CALLBACK_BASE_URL = os.getenv("CALLBACK_BASE_URL", "").strip()
CALLBACK_SECRET = os.getenv("CALLBACK_SECRET", "").strip()

MODAL_STALE_CHECK_SECONDS = int(os.getenv("MODAL_STALE_CHECK_SECONDS", "120"))
MODAL_JOB_MAX_AGE_SECONDS = int(os.getenv("MODAL_JOB_MAX_AGE_SECONDS", "1200"))


def get_reconstruction_backend() -> str:
    value = os.getenv("RECONSTRUCTION_BACKEND", RECONSTRUCTION_BACKEND).strip().lower()
    if value not in VALID_RECONSTRUCTION_BACKENDS:
        raise ValueError(
            f"Unsupported RECONSTRUCTION_BACKEND '{value}'. Expected one of: modal, local, mock."
        )
    return value


def get_callback_base_url() -> str:
    return os.getenv("CALLBACK_BASE_URL", CALLBACK_BASE_URL).strip()


def get_callback_secret() -> str:
    return os.getenv("CALLBACK_SECRET", CALLBACK_SECRET).strip()


def get_s3_public_url() -> str:
    return os.getenv("S3_PUBLIC_URL", S3_PUBLIC_URL).strip()


def get_modal_stale_check_seconds() -> int:
    return int(os.getenv("MODAL_STALE_CHECK_SECONDS", str(MODAL_STALE_CHECK_SECONDS)))


def get_modal_job_max_age_seconds() -> int:
    return int(os.getenv("MODAL_JOB_MAX_AGE_SECONDS", str(MODAL_JOB_MAX_AGE_SECONDS)))


def is_modal_configured() -> bool:
    if os.getenv("MODAL_TOKEN_ID", "").strip() and os.getenv("MODAL_TOKEN_SECRET", "").strip():
        return True
    try:
        import modal.config

        return bool(
            modal.config.config.get("token_id") and modal.config.config.get("token_secret")
        )
    except Exception:
        return False


def ensure_directories() -> None:
    for directory in (DATA_DIR, STORAGE_DIR, ARTIFACTS_DIR, JOBS_DIR):
        directory.mkdir(parents=True, exist_ok=True)
