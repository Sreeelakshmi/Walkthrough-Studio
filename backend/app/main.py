import asyncio
import json
import mimetypes
import re
import shutil
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles

from .config import (
    APP_ENV,
    ARTIFACTS_DIR,
    CORS_ALLOWED_ORIGINS,
    CORS_ALLOWED_ORIGIN_REGEX,
    DEFAULT_FPS,
    FFMPEG_BIN,
    JOBS_DIR,
    MAX_UPLOAD_BYTES,
    UPLOAD_CHUNK_BYTES,
    WALKTHROUGH_MOCK,
    ensure_directories,
)
from .models import (
    GeoPoint,
    ReconstructionBackend,
    ReconstructionJob,
    ReconstructionQuality,
    SceneCreate,
    SceneMode,
    SceneRecord,
)
from .services.database import SceneRow, SessionLocal
from .services.job_manager import job_manager
from .services.panorama_stitcher import stitch_panorama
from .services.storage import storage_service

VIDEO_EXTENSIONS = {".mp4", ".mov"}
MEDIA_VIDEO_EXTENSIONS = VIDEO_EXTENSIONS | {".webm"}
FRAME_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
SCENE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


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
    allow_origins=["capacitor://localhost", "ionic://localhost", *CORS_ALLOWED_ORIGINS],
    allow_origin_regex=CORS_ALLOWED_ORIGIN_REGEX,
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE", "HEAD", "OPTIONS"],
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
    return {
        "status": "ok",
        "service": "walkthrough-reconstruction-api",
        "ffmpeg_available": shutil.which(FFMPEG_BIN) is not None,
        "cuda_available": cuda_available,
        "cuda_error": cuda_error,
        "disk_free_bytes": shutil.disk_usage(JOBS_DIR).free,
        "mock_enabled": WALKTHROUGH_MOCK and APP_ENV in {"development", "test"},
    }


def _detect_cuda() -> bool:
    import torch

    return bool(torch.cuda.is_available())


@app.post("/api/reconstruct", response_model=ReconstructionJob, status_code=202)
async def create_reconstruction_job(
    video: Optional[UploadFile] = File(None),
    keyframes: list[UploadFile] = File(default=[]),
    backend: ReconstructionBackend = Form(ReconstructionBackend.nerfstudio),
    fps: int = Form(DEFAULT_FPS),
    quality: ReconstructionQuality = Form(ReconstructionQuality.fast),
    lat: Optional[float] = Form(None),
    lng: Optional[float] = Form(None),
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
    if backend == ReconstructionBackend.mock and not (
        WALKTHROUGH_MOCK and APP_ENV in {"development", "test"}
    ):
        raise HTTPException(
            status_code=403,
            detail="The mock worker is available only when WALKTHROUGH_MOCK=1 in development or test.",
        )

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
        return job_manager.create_job(
            job_id=job_id,
            work_dir=work_dir,
            input_path=input_path,
            input_kind=input_kind,
            backend=backend,
            fps=fps,
            gps=gps,
            quality=quality,
        )
    except Exception:
        shutil.rmtree(work_dir, ignore_errors=True)
        raise


@app.get("/api/jobs/{job_id}", response_model=ReconstructionJob)
async def get_reconstruction_job(job_id: str) -> ReconstructionJob:
    job = job_manager.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found")
    return job


@app.get("/api/jobs", response_model=list[ReconstructionJob])
async def list_reconstruction_jobs() -> list[ReconstructionJob]:
    return job_manager.list_jobs()


@app.get("/api/scenes", response_model=list[SceneRecord])
async def list_scenes(limit: int = 100) -> list[SceneRecord]:
    if not 1 <= limit <= 500:
        raise HTTPException(status_code=422, detail="limit must be between 1 and 500.")
    with SessionLocal() as session:
        rows = session.query(SceneRow).order_by(SceneRow.updated_at.desc()).limit(limit).all()
        return [_scene_record(row) for row in rows]


@app.post("/api/scenes", response_model=SceneRecord, status_code=201)
async def create_scene(scene: SceneCreate) -> SceneRecord:
    scene_id = scene.id or uuid.uuid4().hex
    _validate_scene_id(scene_id)
    now = datetime.now(timezone.utc).isoformat()
    payload = scene.model_dump(exclude={"id", "title", "mode"}, exclude_none=True)
    with SessionLocal() as session:
        row = session.get(SceneRow, scene_id)
        if row is None:
            row = SceneRow(
                scene_id=scene_id,
                title=scene.title,
                mode=scene.mode.value,
                payload=payload,
                created_at=now,
                updated_at=now,
            )
            session.add(row)
        else:
            row.title = scene.title
            row.mode = scene.mode.value
            row.payload = payload
            row.updated_at = now
        session.commit()
        session.refresh(row)
        return _scene_record(row)


@app.delete("/api/scenes/{scene_id}", status_code=204)
async def delete_scene(scene_id: str) -> None:
    _validate_scene_id(scene_id)
    with SessionLocal() as session:
        row = session.get(SceneRow, scene_id)
        if row is None:
            raise HTTPException(status_code=404, detail=f"Scene '{scene_id}' not found.")
        session.delete(row)
        session.commit()
    await asyncio.to_thread(storage_service.delete_prefix, f"scenes/{scene_id}")


@app.post("/api/panorama/stitch", status_code=201)
async def create_stitched_panorama(
    keyframes: list[UploadFile] = File(...),
    keyframe_angles: Optional[str] = Form(None),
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
        panorama_url = f"/api/media/{scene_id}/panorama.jpg"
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
async def upload_scene_media(scene_id: str, media: UploadFile = File(...)) -> dict[str, str]:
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
        return {"url": f"/api/media/{scene_id}/{staged_file.name}"}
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
