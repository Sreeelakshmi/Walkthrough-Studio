from enum import Enum
from typing import Any, Optional
from pydantic import BaseModel, ConfigDict


class ReconstructionBackend(str, Enum):
    nerfstudio = "nerfstudio"
    modal = "modal"
    colab = "colab"
    local = "local"
    mock = "mock"


class ReconstructionQuality(str, Enum):
    fast = "fast"
    balanced = "balanced"
    high = "high"


class JobStatus(str, Enum):
    queued = "queued"
    filtering_frames = "filtering_frames"
    aligning_cameras = "aligning_cameras"
    training_splats = "training_splats"
    compressing = "compressing"
    ready = "ready"
    failed = "failed"


class GeoPoint(BaseModel):
    lat: float
    lng: float


class ReconstructionJob(BaseModel):
    job_id: str
    call_id: Optional[str] = None
    status: JobStatus
    stage: Optional[str] = None
    progress: int
    backend: ReconstructionBackend
    message: str
    splat_url: Optional[str] = None
    output_url: Optional[str] = None
    frames_extracted: Optional[int] = None
    splat_count: Optional[int] = None
    quality: ReconstructionQuality = ReconstructionQuality.fast
    estimated_seconds_remaining: Optional[int] = None
    gps: Optional[GeoPoint] = None
    created_at: str
    updated_at: str
    error_log: Optional[str] = None
    error: Optional[str] = None


class JobCallbackPayload(BaseModel):
    status: Optional[JobStatus] = None
    stage: Optional[str] = None
    progress: Optional[int] = None
    message: Optional[str] = None
    output_url: Optional[str] = None
    splat_url: Optional[str] = None
    frame_count: Optional[int] = None
    frames_extracted: Optional[int] = None
    splat_count: Optional[int] = None
    error: Optional[str] = None


class SceneMode(str, Enum):
    splat = "splat"
    branching = "branching"
    panorama = "panorama"


class SceneCreate(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: Optional[str] = None
    title: str = "Untitled walkthrough"
    mode: SceneMode


class SceneRecord(BaseModel):
    id: str
    title: str
    mode: SceneMode
    data: dict[str, Any]
    created_at: str
    updated_at: str
