import asyncio
import hmac
import json
import logging
import mimetypes
import os
import re
import shutil
import uuid
import zipfile
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text

from .config import (
    APP_ENV,
    ARTIFACTS_DIR,
    DEFAULT_FPS,
    FFMPEG_BIN,
    JOBS_DIR,
    MAX_UPLOAD_BYTES,
    MODAL_APP_NAME,
    MODAL_FUNCTION_NAME,
    UPLOAD_CHUNK_BYTES,
    WALKTHROUGH_MOCK,
    ensure_directories,
    get_callback_base_url,
    get_callback_secret,
    get_reconstruction_backend,
    get_s3_public_url,
    get_neon_function_url,
    NEON_AI_GATEWAY_BASE_URL,
    NEON_AUTH_BASE_URL,
    NEON_REALTIME_URL,
    is_modal_configured,
)
from .models import (
    GeoPoint,
    JobCallbackPayload,
    JobStatus,
    ReconstructionBackend,
    ReconstructionJob,
    ReconstructionQuality,
    SceneCreate,
    SceneMode,
    SceneRecord,
)
from .services.database import JobRow, SceneRow, SessionLocal
from .services.auth import require_neon_user
from .services.job_manager import job_manager
from .services.panorama_stitcher import stitch_panorama
from .services.storage import storage_service

logger = logging.getLogger(__name__)

VIDEO_EXTENSIONS = {".mp4", ".mov"}
MEDIA_VIDEO_EXTENSIONS = VIDEO_EXTENSIONS | {".webm"}
FRAME_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
SCENE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
JOB_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


@asynccontextmanager
async def lifespan(_: FastAPI):
    ensure_directories()
    job_manager.initialize()
    yield


ensure_directories()
app = FastAPI(
    title="Walkthrough Reconstruction API",
    version="2.0.0",
    description="Persistent reconstruction jobs, scene storage, and range-enabled walkthrough media.",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Accept-Ranges", "Content-Length", "Content-Range", "Content-Type"],
)

app.mount("/artifacts", StaticFiles(directory=str(ARTIFACTS_DIR)), name="artifacts")


async def _write_upload(upload: UploadFile, destination: Path, remaining_bytes: int) -> int:
    destination.parent.mkdir(parents=True, exist_ok=True)
    size = 0
    try:
        with destination.open("wb") as target:
            while chunk := await upload.read(UPLOAD_CHUNK_BYTES):
                size += len(chunk)
                if size > remaining_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=f"Upload exceeds the {MAX_UPLOAD_BYTES}-byte request limit.",
                    )
                target.write(chunk)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    finally:
        await upload.close()
    return size


def _validated_suffix(upload: UploadFile, allowed: set[str], label: str) -> str:
    suffix = Path(upload.filename or "").suffix.lower()
    if suffix not in allowed:
        choices = ", ".join(sorted(allowed))
        raise HTTPException(status_code=415, detail=f"{label} must use one of these extensions: {choices}.")
    return suffix


def _validate_scene_id(scene_id: str) -> None:
    if not SCENE_ID_PATTERN.fullmatch(scene_id):
        raise HTTPException(status_code=400, detail="Invalid scene id.")


def _validate_job_id(job_id: str) -> None:
    if not JOB_ID_PATTERN.fullmatch(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id.")


def _zip_keyframes(frames_dir: Path, zip_path: Path) -> Path:
    frame_files = sorted(path for path in frames_dir.iterdir() if path.is_file())
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED) as zf:
        for frame in frame_files:
            zf.write(frame, arcname=frame.name)
    return zip_path


def _scene_record(row: SceneRow) -> SceneRecord:
    return SceneRecord(
        id=row.scene_id,
        title=row.title,
        mode=SceneMode(row.mode),
        data=row.payload,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _parse_range(range_header: str, size: int) -> tuple[int, int]:
    if not range_header.startswith("bytes=") or "," in range_header:
        raise ValueError("Only a single byte range is supported.")
    value = range_header[6:].strip()
    start_text, separator, end_text = value.partition("-")
    if not separator:
        raise ValueError("Malformed byte range.")
    if not start_text:
        suffix_length = int(end_text)
        if suffix_length <= 0 or size == 0:
            raise ValueError("Invalid suffix byte range.")
        return max(0, size - suffix_length), size - 1
    start = int(start_text)
    end = int(end_text) if end_text else size - 1
    if start < 0 or start >= size or end < start:
        raise ValueError("Byte range is not satisfiable.")
    return start, min(end, size - 1)


@app.get("/api/health")
async def health_check() -> dict[str, object]:
    cuda_error = None
    try:
        cuda_available = bool(await asyncio.to_thread(_detect_cuda))
    except Exception as exc:
        cuda_available = False
        cuda_error = f"{type(exc).__name__}: {exc}"

    try:
        reconstruction_backend = get_reconstruction_backend()
    except ValueError:
        reconstruction_backend = "invalid"

    database_status = "ok"
    try:
        with SessionLocal() as session:
            session.execute(text("SELECT 1"))
    except Exception as exc:
        logger.warning("Neon PostgreSQL health check failed: %s", exc)
        database_status = "error"

    function_status = "not_configured"
    function_url = get_neon_function_url()
    if function_url:
        try:
            import httpx

            async with httpx.AsyncClient(timeout=5) as client:
                response = await client.get(f"{function_url}/health")
            function_status = "ok" if response.status_code == 200 else f"http_{response.status_code}"
        except Exception:
            function_status = "unreachable"

    return {
        "status": "ok",
        "service": "walkthrough-reconstruction-api",
        "neon_services": {
            "postgres": database_status,
            "auth": "configured" if NEON_AUTH_BASE_URL else "not_configured",
            "object_storage": "s3" if storage_service.is_remote else "local_fallback",
            "functions": function_status,
            "ai_gateway": "configured" if NEON_AI_GATEWAY_BASE_URL else "not_configured",
            "realtime": "configured" if NEON_REALTIME_URL else "not_configured",
        },
        "reconstruction_backend": reconstruction_backend,
        "modal_configured": is_modal_configured(),
        "ffmpeg_available": shutil.which(FFMPEG_BIN) is not None,
        "storage_backend": "s3" if storage_service.is_remote else "local",
        "storage_status": {
            "backend": "s3" if storage_service.is_remote else "local",
            "remote": storage_service.is_remote,
            "bucket": storage_service.bucket or None,
            "writable": os.access(JOBS_DIR, os.W_OK),
        },
        "cuda_available": cuda_available,
        "cuda_error": cuda_error,
        "disk_free_bytes": shutil.disk_usage(JOBS_DIR).free,
        "mock_enabled": WALKTHROUGH_MOCK and APP_ENV in {"development", "test"},
    }


def _detect_cuda() -> bool:
    import torch

    return bool(torch.cuda.is_available())


def _resolve_target_backend(
    requested_backend: ReconstructionBackend,
    configured_backend: str,
) -> tuple[bool, ReconstructionBackend]:
    """Return (use_modal, effective_backend) for the configured reconstruction runtime."""
    mock_allowed = (WALKTHROUGH_MOCK or configured_backend == "mock") and APP_ENV in {
        "development",
        "test",
    }

    if requested_backend == ReconstructionBackend.mock:
        if not mock_allowed:
            raise HTTPException(
                status_code=403,
                detail="The mock worker is available only when WALKTHROUGH_MOCK=1 in development or test.",
            )
        return False, ReconstructionBackend.mock

    if configured_backend == "mock":
        if not mock_allowed:
            raise HTTPException(
                status_code=403,
                detail="RECONSTRUCTION_BACKEND=mock is permitted only in development or test.",
            )
        return False, ReconstructionBackend.mock

    if configured_backend == "modal":
        return True, ReconstructionBackend.modal

    if configured_backend == "colab":
        return False, ReconstructionBackend.colab

    if requested_backend == ReconstructionBackend.modal:
        raise HTTPException(
            status_code=400,
            detail=f"Server RECONSTRUCTION_BACKEND is set to '{configured_backend}'; set it to 'modal' to dispatch to Modal.",
        )
    if requested_backend == ReconstructionBackend.colab:
        raise HTTPException(
            status_code=400,
            detail=f"Server RECONSTRUCTION_BACKEND is set to '{configured_backend}'; set it to 'colab' to train in a Colab GPU runtime.",
        )
    return False, ReconstructionBackend.nerfstudio


@app.post("/api/reconstruct", response_model=ReconstructionJob, status_code=202)
async def create_reconstruction_job(
    video: Optional[UploadFile] = File(None),
    keyframes: list[UploadFile] = File(default=[]),
    backend: ReconstructionBackend = Form(ReconstructionBackend.nerfstudio),
    fps: int = Form(DEFAULT_FPS),
    quality: ReconstructionQuality = Form(ReconstructionQuality.fast),
    lat: Optional[float] = Form(None),
    lng: Optional[float] = Form(None),
    current_user: str = Depends(require_neon_user),
) -> ReconstructionJob:
    if video is not None and keyframes:
        raise HTTPException(status_code=400, detail="Upload either a video or keyframes, not both.")
    if video is None and not keyframes:
        raise HTTPException(status_code=400, detail="Provide a video or captured keyframes.")
    if not 1 <= fps <= 2:
        raise HTTPException(status_code=422, detail="fps must be 1 or 2.")
    if len(keyframes) > 60:
        raise HTTPException(status_code=413, detail="A maximum of 60 keyframes is allowed.")
    if keyframes and len(keyframes) < 3:
        raise HTTPException(status_code=422, detail="At least 3 keyframes are required for camera alignment.")

    try:
        configured_backend = get_reconstruction_backend()
    except ValueError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    use_modal, effective_backend = _resolve_target_backend(backend, configured_backend)

    if use_modal and not storage_service.is_remote:
        raise HTTPException(
            status_code=503,
            detail="Modal reconstruction requires remote S3/R2 storage configuration (S3_BUCKET, S3_ENDPOINT_URL, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY).",
        )

    suffix = ""
    if video is not None:
        suffix = _validated_suffix(video, VIDEO_EXTENSIONS, "Video")
        input_kind = "video"
    else:
        input_kind = "keyframes"
        for frame in keyframes:
            _validated_suffix(frame, FRAME_EXTENSIONS, "Keyframe")

    job_id = uuid.uuid4().hex
    work_dir = JOBS_DIR / job_id
    work_dir.mkdir(parents=True, exist_ok=False)
    total_bytes = 0
    try:
        if video is not None:
            input_path = work_dir / f"source{suffix}"
            total_bytes += await _write_upload(video, input_path, MAX_UPLOAD_BYTES)
        else:
            input_path = work_dir / "keyframes"
            input_path.mkdir()
            for index, frame in enumerate(keyframes):
                frame_suffix = Path(frame.filename or "").suffix.lower()
                frame_path = input_path / f"frame_{index:05d}{frame_suffix}"
                total_bytes += await _write_upload(frame, frame_path, MAX_UPLOAD_BYTES - total_bytes)
            if not keyframes:
                raise HTTPException(status_code=400, detail="Provide at least one keyframe.")

        gps = GeoPoint(lat=lat, lng=lng) if lat is not None and lng is not None else None

        if not use_modal:
            return job_manager.create_job(
                job_id=job_id,
                owner_id=current_user,
                work_dir=work_dir,
                input_path=input_path,
                input_kind=input_kind,
                backend=effective_backend,
                fps=fps,
                gps=gps,
                quality=quality,
            )

        # Modal dispatch path: create queued job, upload input to R2/S3, and spawn GPU worker
        job_manager.create_remote_job(
            job_id=job_id,
            owner_id=current_user,
            input_kind=input_kind,
            fps=fps,
            gps=gps,
            quality=quality,
            backend=ReconstructionBackend.modal,
        )
        try:
            if input_kind == "keyframes":
                upload_source = await asyncio.to_thread(
                    _zip_keyframes, input_path, work_dir / "keyframes.zip"
                )
                input_key = f"uploads/{job_id}/keyframes.zip"
                upload_content_type = "application/zip"
            else:
                upload_source = input_path
                input_key = f"uploads/{job_id}/source{suffix}"
                upload_content_type = mimetypes.guess_type(upload_source.name)[0] or "video/mp4"

            await asyncio.to_thread(
                storage_service.put_file,
                upload_source,
                input_key,
                upload_content_type,
            )
            input_url = await asyncio.to_thread(storage_service.presign_get_url, input_key, 3600)
            output_key = f"scenes/{job_id}/scene.spz"
            output_upload_url = await asyncio.to_thread(
                storage_service.presign_put_url,
                output_key,
                "application/octet-stream",
                3600,
            )

            # NOTE: CALLBACK_BASE_URL must be a publicly reachable HTTPS URL (e.g., your
            # deployed API domain or a temporary Cloudflare Tunnel during dev) so Modal's
            # cloud GPU container can reach POST /api/internal/jobs/{job_id}/callback.
            callback_base = get_callback_base_url()
            callback_url = (
                f"{callback_base.rstrip('/')}/api/internal/jobs/{job_id}/callback"
                if callback_base
                else ""
            )
            if not callback_url:
                logger.warning(
                    "CALLBACK_BASE_URL is not set; job %s will rely on GET /api/jobs/%s Modal fallback polling.",
                    job_id,
                    job_id,
                )

            import modal

            fn = modal.Function.from_name(MODAL_APP_NAME, MODAL_FUNCTION_NAME)
            call = await asyncio.to_thread(
                fn.spawn,
                job_id=job_id,
                quality=quality.value,
                input_type=input_kind,
                input_url=input_url,
                output_upload_url=output_upload_url,
                callback_url=callback_url,
                output_key=output_key,
                output_bucket=storage_service.bucket,
                output_public_url=get_s3_public_url() or None,
                fps=fps,
            )
            call_id = getattr(call, "object_id", None) or str(call)
            return job_manager.attach_modal_call(
                job_id,
                call_id=call_id,
                input_key=input_key,
            )
        except Exception as exc:
            await job_manager.cleanup_remote_input(job_id)
            job_manager.mark_modal_failed(
                job_id,
                f"Failed to dispatch reconstruction to Modal: {type(exc).__name__}: {exc}"[:500],
                message="Failed to start GPU reconstruction worker.",
            )
            raise HTTPException(
                status_code=502,
                detail=f"Could not dispatch reconstruction to Modal: {exc}",
            ) from exc
        finally:
            await asyncio.to_thread(shutil.rmtree, work_dir, ignore_errors=True)
    except HTTPException:
        shutil.rmtree(work_dir, ignore_errors=True)
        raise
    except Exception:
        shutil.rmtree(work_dir, ignore_errors=True)
        raise


@app.post("/api/internal/jobs/{job_id}/callback", response_model=ReconstructionJob)
async def modal_job_callback(
    job_id: str,
    payload: JobCallbackPayload,
    authorization: Optional[str] = Header(default=None),
) -> ReconstructionJob:
    _validate_job_id(job_id)

    expected_secret = get_callback_secret()
    if not expected_secret:
        raise HTTPException(status_code=503, detail="CALLBACK_SECRET is not configured.")

    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing Bearer callback token.")

    provided_token = authorization[len("Bearer "):].strip()
    if not hmac.compare_digest(provided_token.encode("utf-8"), expected_secret.encode("utf-8")):
        raise HTTPException(status_code=401, detail="Invalid callback authorization token.")

    try:
        updated = job_manager.apply_modal_callback(job_id, payload)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=f"Invalid job stage/status: {exc}") from exc

    if updated is None:
        raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found")

    if updated.status in {JobStatus.ready, JobStatus.failed}:
        await job_manager.cleanup_remote_input(job_id)

    return updated


@app.get("/api/jobs/{job_id}", response_model=ReconstructionJob)
async def get_reconstruction_job(
    job_id: str,
    current_user: str = Depends(require_neon_user),
) -> ReconstructionJob:
    with SessionLocal() as session:
        row = session.get(JobRow, job_id)
        if row is None or row.owner_id != current_user:
            raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found")
    job = await job_manager.get_job_with_stale_check(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found")
    if storage_service.is_remote and job.splat_url and job.splat_url.startswith("/api/media/"):
        filename = Path(job.splat_url).name
        signed_url = await asyncio.to_thread(
            storage_service.presign_get_url,
            f"scenes/{job_id}/{filename}",
            3600,
        )
        job.splat_url = signed_url
        job.output_url = signed_url
    return job


@app.get("/api/jobs", response_model=list[ReconstructionJob])
async def list_reconstruction_jobs(
    current_user: str = Depends(require_neon_user),
) -> list[ReconstructionJob]:
    return job_manager.list_jobs(current_user)


@app.get("/api/scenes", response_model=list[SceneRecord])
async def list_scenes(
    limit: int = 100,
    current_user: str = Depends(require_neon_user),
) -> list[SceneRecord]:
    if not 1 <= limit <= 500:
        raise HTTPException(status_code=422, detail="limit must be between 1 and 500.")
    with SessionLocal() as session:
        rows = (
            session.query(SceneRow)
            .filter(SceneRow.owner_id == current_user)
            .order_by(SceneRow.updated_at.desc())
            .limit(limit)
            .all()
        )
        return [_scene_record(row) for row in rows]


@app.post("/api/scenes", response_model=SceneRecord, status_code=201)
async def create_scene(
    scene: SceneCreate,
    current_user: str = Depends(require_neon_user),
) -> SceneRecord:
    scene_id = scene.id or uuid.uuid4().hex
    _validate_scene_id(scene_id)
    now = datetime.now(timezone.utc).isoformat()
    payload = scene.model_dump(exclude={"id", "title", "mode"}, exclude_none=True)
    with SessionLocal() as session:
        row = session.get(SceneRow, scene_id)
        if row is None:
            row = SceneRow(
                scene_id=scene_id,
                owner_id=current_user,
                title=scene.title,
                mode=scene.mode.value,
                payload=payload,
                created_at=now,
                updated_at=now,
            )
            session.add(row)
        else:
            if row.owner_id != current_user:
                raise HTTPException(status_code=404, detail=f"Scene '{scene_id}' not found.")
            row.title = scene.title
            row.mode = scene.mode.value
            row.payload = payload
            row.updated_at = now
        session.commit()
        session.refresh(row)
        return _scene_record(row)


@app.delete("/api/scenes/{scene_id}", status_code=204)
async def delete_scene(
    scene_id: str,
    current_user: str = Depends(require_neon_user),
) -> None:
    _validate_scene_id(scene_id)
    with SessionLocal() as session:
        row = session.get(SceneRow, scene_id)
        if row is None or row.owner_id != current_user:
            raise HTTPException(status_code=404, detail=f"Scene '{scene_id}' not found.")
        session.delete(row)
        session.commit()
    await asyncio.to_thread(storage_service.delete_prefix, f"scenes/{scene_id}")


@app.post("/api/panorama/stitch", status_code=201)
async def create_stitched_panorama(
    keyframes: list[UploadFile] = File(...),
    keyframe_angles: Optional[str] = Form(None),
    current_user: str = Depends(require_neon_user),
) -> dict[str, object]:
    if not 16 <= len(keyframes) <= 48:
        raise HTTPException(
            status_code=422,
            detail="A guided panorama requires between 16 and 48 keyframes.",
        )
    for frame in keyframes:
        _validated_suffix(frame, FRAME_EXTENSIONS, "Panorama keyframe")

    angles: list[dict[str, object]] | None = None
    if keyframe_angles:
        try:
            parsed_angles = json.loads(keyframe_angles)
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=422, detail="keyframe_angles must be valid JSON.") from exc
        if not isinstance(parsed_angles, list) or len(parsed_angles) != len(keyframes):
            raise HTTPException(
                status_code=422,
                detail="keyframe_angles must contain one entry per uploaded keyframe.",
            )
        angles = parsed_angles

    scene_id = uuid.uuid4().hex
    staging_dir = JOBS_DIR / f"panorama_{scene_id}"
    frames_dir = staging_dir / "frames"
    output_path = staging_dir / "panorama.jpg"
    staging_dir.mkdir(parents=True, exist_ok=False)
    total_bytes = 0
    try:
        frames_dir.mkdir()
        for index, frame in enumerate(keyframes):
            suffix = Path(frame.filename or "").suffix.lower()
            destination = frames_dir / f"frame_{index:03d}{suffix}"
            total_bytes += await _write_upload(frame, destination, MAX_UPLOAD_BYTES - total_bytes)

        try:
            frame_count = await asyncio.to_thread(stitch_panorama, frames_dir, output_path)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

        storage_key = f"scenes/{scene_id}/panorama.jpg"
        try:
            await asyncio.to_thread(storage_service.put_file, output_path, storage_key, "image/jpeg")
        except Exception as exc:
            await asyncio.to_thread(storage_service.delete_prefix, f"scenes/{scene_id}")
            raise HTTPException(
                status_code=502,
                detail=f"Panorama storage could not be reached: {exc}",
            ) from exc
        panorama_url = (
            await asyncio.to_thread(storage_service.presign_get_url, storage_key, 3600)
            if storage_service.is_remote
            else f"/api/media/{scene_id}/panorama.jpg"
        )
        now = datetime.now(timezone.utc).isoformat()
        payload: dict[str, object] = {
            "panorama_url": panorama_url,
            "frame_count": frame_count,
        }
        if angles is not None:
            payload["keyframe_angles"] = angles

        try:
            with SessionLocal() as session:
                session.add(
                    SceneRow(
                        scene_id=scene_id,
                        owner_id=current_user,
                        title="Guided 360° Panorama",
                        mode=SceneMode.panorama.value,
                        payload=payload,
                        created_at=now,
                        updated_at=now,
                    )
                )
                session.commit()
        except Exception:
            await asyncio.to_thread(storage_service.delete_prefix, f"scenes/{scene_id}")
            raise

        return {
            "scene_id": scene_id,
            "panorama_url": panorama_url,
            "frame_count": frame_count,
        }
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


@app.post("/api/scenes/{scene_id}/media", status_code=201)
async def upload_scene_media(
    scene_id: str,
    media: UploadFile = File(...),
    current_user: str = Depends(require_neon_user),
) -> dict[str, str]:
    _validate_scene_id(scene_id)
    suffix = _validated_suffix(
        media,
        MEDIA_VIDEO_EXTENSIONS | FRAME_EXTENSIONS | {".spz", ".ksplat", ".splat", ".ply"},
        "Media",
    )
    staging_dir = JOBS_DIR / f"media_{uuid.uuid4().hex}"
    staging_dir.mkdir(parents=True, exist_ok=False)
    staged_file = staging_dir / f"upload{suffix}"
    try:
        await _write_upload(media, staged_file, MAX_UPLOAD_BYTES)
        key = f"scenes/{scene_id}/{staged_file.name}"
        await asyncio.to_thread(storage_service.put_file, staged_file, key, mimetypes.guess_type(staged_file.name)[0])
        media_url = (
            await asyncio.to_thread(storage_service.presign_get_url, key, 3600)
            if storage_service.is_remote
            else f"/api/media/{scene_id}/{staged_file.name}"
        )
        return {"url": media_url}
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


@app.get("/api/media/{scene_id}/{filename}")
async def stream_media(scene_id: str, filename: str, request: Request) -> StreamingResponse:
    _validate_scene_id(scene_id)
    if Path(filename).name != filename or filename in {".", ".."}:
        raise HTTPException(status_code=400, detail="Invalid media filename.")
    key = f"scenes/{scene_id}/{filename}"
    try:
        size = await asyncio.to_thread(storage_service.size, key)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Media storage could not be reached: {exc}") from exc
    if size is None:
        raise HTTPException(status_code=404, detail="Media file not found.")

    status_code = 200
    start, end = 0, size - 1
    headers = {"Accept-Ranges": "bytes"}
    if range_header := request.headers.get("range"):
        try:
            start, end = _parse_range(range_header, size)
        except (ValueError, TypeError):
            raise HTTPException(
                status_code=416,
                detail="Requested byte range is not satisfiable.",
                headers={"Content-Range": f"bytes */{size}"},
            )
        status_code = 206
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    headers["Content-Length"] = str(max(0, end - start + 1))
    return StreamingResponse(
        storage_service.read_range(key, start, end),
        status_code=status_code,
        media_type=storage_service.content_type(key),
        headers=headers,
    )
