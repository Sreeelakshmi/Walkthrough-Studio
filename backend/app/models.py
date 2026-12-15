from enum import Enum
from typing import Optional
from pydantic import BaseModel


class ReconstructionBackend(str, Enum):
    nerfstudio = "nerfstudio"
    luma = "luma"
    polycam = "polycam"
    mock = "mock"


class JobStatus(str, Enum):
    queued = "queued"
    extracting_frames = "extracting_frames"
    reconstructing = "reconstructing"
    completed = "completed"
    failed = "failed"


class GeoPoint(BaseModel):
    lat: float
    lng: float


class ReconstructionJob(BaseModel):
    job_id: str
    status: JobStatus
    progress: int
    backend: ReconstructionBackend
    message: str
    splat_url: Optional[str] = None
    frames_extracted: Optional[int] = None
    gps: Optional[GeoPoint] = None
    created_at: str
