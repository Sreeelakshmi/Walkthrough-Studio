import shutil
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from .config import ARTIFACTS_DIR, DEFAULT_FPS, UPLOADS_DIR, ensure_directories
from .models import GeoPoint, ReconstructionBackend, ReconstructionJob
from .services.job_manager import job_manager


@asynccontextmanager
async def lifespan(_: FastAPI):
    ensure_directories()
    yield


ensure_directories()
app = FastAPI(
    title="Walkthrough Mobile Reconstruction API",
    version="1.0.0",
    description="FastAPI backend for ffmpeg frame extraction and pluggable 3D Gaussian Splatting workers (Nerfstudio splatfacto, Luma AI, Polycam).",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/artifacts", StaticFiles(directory=str(ARTIFACTS_DIR)), name="artifacts")


@app.get("/api/health")
async def health_check() -> dict[str, str]:
    return {"status": "ok", "service": "walkthrough-reconstruction-api"}


@app.post("/api/reconstruct", response_model=ReconstructionJob, status_code=202)
async def create_reconstruction_job(
    video: UploadFile = File(...),
    backend: ReconstructionBackend = Form(ReconstructionBackend.nerfstudio),
    fps: int = Form(DEFAULT_FPS),
    lat: Optional[float] = Form(None),
    lng: Optional[float] = Form(None),
) -> ReconstructionJob:
    ensure_directories()
    suffix = Path(video.filename or "capture.mp4").suffix or ".mp4"
    temp_name = f"upload_{id(video)}_{video.filename or 'capture.mp4'}"
    safe_name = "".join(c if c.isalnum() or c in "._-" else "_" for c in temp_name)
    upload_path = UPLOADS_DIR / (safe_name if safe_name.endswith(suffix) else f"{safe_name}{suffix}")

    with open(upload_path, "wb") as out_file:
        shutil.copyfileobj(video.file, out_file)

    gps = GeoPoint(lat=lat, lng=lng) if lat is not None and lng is not None else None
    return job_manager.create_job(
        video_path=upload_path,
        backend=backend,
        fps=fps,
        gps=gps,
    )


@app.get("/api/jobs/{job_id}", response_model=ReconstructionJob)
async def get_reconstruction_job(job_id: str) -> ReconstructionJob:
    job = job_manager.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found")
    return job


@app.get("/api/jobs", response_model=list[ReconstructionJob])
async def list_reconstruction_jobs() -> list[ReconstructionJob]:
    return job_manager.list_jobs()
