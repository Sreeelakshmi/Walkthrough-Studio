import atexit
import gzip
import io
import os
import shutil
import struct
import tempfile
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import cv2
import modal.exception
import numpy as np
import pytest
from fastapi.testclient import TestClient

if "WALKTHROUGH_DATA_DIR" not in os.environ:
    _TEST_STORAGE = tempfile.mkdtemp(prefix="walkthrough-modal-tests-")
    os.environ["WALKTHROUGH_DATA_DIR"] = _TEST_STORAGE
    atexit.register(shutil.rmtree, _TEST_STORAGE, ignore_errors=True)

os.environ.setdefault("APP_ENV", "test")
os.environ.setdefault("WALKTHROUGH_MOCK", "1")

import modal_worker
from app.main import app
from app.models import JobStatus, ReconstructionBackend
from app.services.database import JobRow, SessionLocal
from app.services.job_manager import JobManager
from app.services.storage import storage_service


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as test_client:
        yield test_client


def _sharp_frame(index: int) -> bytes:
    image = np.zeros((128, 128, 3), dtype=np.uint8)
    cell = 16
    for y in range(0, 128, cell):
        for x in range(0, 128, cell):
            if ((x // cell) + (y // cell) + index) % 2:
                image[y:y + cell, x:x + cell] = 255
    ok, encoded = cv2.imencode(".jpg", image)
    assert ok
    return encoded.tobytes()


class _FakeRemoteStorage:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.deleted_prefixes: list[str] = []

    def put_file(self, source: Path, key: str, content_type: str | None = None) -> None:
        self.objects[key] = source.read_bytes()

    def presign_get_url(self, key: str, expires_in: int = 3600) -> str:
        return f"https://r2.example.com/{key}?sig=get&exp={expires_in}"

    def presign_put_url(
        self,
        key: str,
        content_type: str = "application/octet-stream",
        expires_in: int = 3600,
    ) -> str:
        return f"https://r2.example.com/{key}?sig=put&exp={expires_in}"

    def delete_prefix(self, prefix: str) -> None:
        normalized = prefix.rstrip("/") + "/"
        self.deleted_prefixes.append(normalized)
        for key in [k for k in self.objects if k.startswith(normalized)]:
            del self.objects[key]


def _enable_fake_r2(monkeypatch: pytest.MonkeyPatch) -> _FakeRemoteStorage:
    fake = _FakeRemoteStorage()
    monkeypatch.setattr(storage_service, "client", object())
    monkeypatch.setattr(storage_service, "bucket", "test-r2-bucket")
    monkeypatch.setattr(storage_service, "put_file", fake.put_file)
    monkeypatch.setattr(storage_service, "presign_get_url", fake.presign_get_url)
    monkeypatch.setattr(storage_service, "presign_put_url", fake.presign_put_url)
    monkeypatch.setattr(storage_service, "delete_prefix", fake.delete_prefix)
    return fake


def test_health_reports_modal_and_storage_diagnostics(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv("RECONSTRUCTION_BACKEND", "modal")
    monkeypatch.setenv("MODAL_TOKEN_ID", "ak-test")
    monkeypatch.setenv("MODAL_TOKEN_SECRET", "as-test")

    res = client.get("/api/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["reconstruction_backend"] == "modal"
    assert body["modal_configured"] is True
    assert isinstance(body["ffmpeg_available"], bool)
    assert body["storage_backend"] in {"local", "s3"}
    assert isinstance(body["storage_status"], dict)


def test_modal_dispatch_requires_remote_storage(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv("RECONSTRUCTION_BACKEND", "modal")
    monkeypatch.setattr(storage_service, "client", None)

    files = [
        ("keyframes", (f"f_{i}.jpg", _sharp_frame(i), "image/jpeg"))
        for i in range(3)
    ]
    res = client.post("/api/reconstruct", data={"backend": "nerfstudio"}, files=files)
    assert res.status_code == 503
    assert "S3/R2" in res.json()["detail"]


def test_modal_keyframes_dispatch_and_authenticated_callbacks(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    fake_r2 = _enable_fake_r2(monkeypatch)
    monkeypatch.setenv("RECONSTRUCTION_BACKEND", "modal")
    monkeypatch.setenv("CALLBACK_BASE_URL", "https://api.example.com")
    monkeypatch.setenv("CALLBACK_SECRET", "top-secret-token")

    spawned_calls: list[dict] = []

    class _FakeCall:
        object_id = "fc-keyframes-001"

    class _FakeFunction:
        def spawn(self, **kwargs):
            spawned_calls.append(kwargs)
            return _FakeCall()

    monkeypatch.setattr(
        "modal.Function.from_name",
        lambda app_name, fn_name: _FakeFunction(),
    )

    files = [
        ("keyframes", (f"frame_{i}.jpg", _sharp_frame(i), "image/jpeg"))
        for i in range(3)
    ]
    res = client.post(
        "/api/reconstruct",
        data={"backend": "nerfstudio", "quality": "fast", "lat": "37.77", "lng": "-122.41"},
        files=files,
    )
    assert res.status_code == 202, res.text
    created = res.json()
    job_id = created["job_id"]
    assert created["status"] == "queued"
    assert created["call_id"] == "fc-keyframes-001"
    assert created["backend"] == "modal"

    # Verify keyframes zip uploaded to R2 and Modal was called with expected args
    input_key = f"uploads/{job_id}/keyframes.zip"
    assert input_key in fake_r2.objects
    with zipfile.ZipFile(io.BytesIO(fake_r2.objects[input_key])) as zf:
        assert len(zf.namelist()) == 3

    assert len(spawned_calls) == 1
    call_kwargs = spawned_calls[0]
    assert call_kwargs["job_id"] == job_id
    assert call_kwargs["input_type"] == "keyframes"
    assert call_kwargs["quality"] == "fast"
    assert call_kwargs["output_key"] == f"scenes/{job_id}/scene.spz"
    assert call_kwargs["callback_url"] == f"https://api.example.com/api/internal/jobs/{job_id}/callback"

    # Callback authentication checks
    unauth = client.post(
        f"/api/internal/jobs/{job_id}/callback",
        json={"status": "filtering_frames", "progress": 12},
    )
    assert unauth.status_code == 401

    wrong_auth = client.post(
        f"/api/internal/jobs/{job_id}/callback",
        headers={"Authorization": "Bearer wrong-token"},
        json={"status": "filtering_frames", "progress": 12},
    )
    assert wrong_auth.status_code == 401

    # Progress updates through stages
    for stage, pct in [
        ("filtering_frames", 14),
        ("aligning_cameras", 32),
        ("training_splats", 70),
        ("compressing", 95),
    ]:
        cb = client.post(
            f"/api/internal/jobs/{job_id}/callback",
            headers={"Authorization": "Bearer top-secret-token"},
            json={
                "status": stage,
                "stage": stage,
                "progress": pct,
                "message": f"Running {stage}",
                "frame_count": 3,
            },
        )
        assert cb.status_code == 200
        polled = client.get(f"/api/jobs/{job_id}").json()
        assert polled["status"] == stage
        assert polled["stage"] == stage
        assert polled["progress"] == pct
        assert polled["frames_extracted"] == 3

    # Ready callback persists scene and cleans up temporary upload zip
    final_url = f"https://cdn.example.com/scenes/{job_id}/scene.spz"
    ready_cb = client.post(
        f"/api/internal/jobs/{job_id}/callback",
        headers={"Authorization": "Bearer top-secret-token"},
        json={
            "status": "ready",
            "stage": "ready",
            "progress": 100,
            "message": "Reconstruction is ready.",
            "output_url": final_url,
            "frame_count": 3,
            "splat_count": 12500,
        },
    )
    assert ready_cb.status_code == 200
    final = client.get(f"/api/jobs/{job_id}").json()
    assert final["status"] == "ready"
    assert final["progress"] == 100
    assert final["splat_url"] == final_url
    assert final["output_url"] == final_url
    assert final["splat_count"] == 12500
    assert f"uploads/{job_id}/" in fake_r2.deleted_prefixes

    scenes = client.get("/api/scenes").json()
    assert any(scene["id"] == job_id and scene["data"]["splat_url"] == final_url for scene in scenes)

    # Late out-of-order callback must not overwrite terminal ready state
    stale_cb = client.post(
        f"/api/internal/jobs/{job_id}/callback",
        headers={"Authorization": "Bearer top-secret-token"},
        json={"status": "training_splats", "progress": 50},
    )
    assert stale_cb.status_code == 200
    assert client.get(f"/api/jobs/{job_id}").json()["status"] == "ready"


def test_modal_video_dispatch_uploads_source_and_spawns(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    fake_r2 = _enable_fake_r2(monkeypatch)
    monkeypatch.setenv("RECONSTRUCTION_BACKEND", "modal")
    monkeypatch.setenv("CALLBACK_BASE_URL", "https://api.example.com")
    monkeypatch.setenv("CALLBACK_SECRET", "top-secret-token")

    spawned: list[dict] = []

    class _FakeCall:
        object_id = "fc-video-002"

    class _FakeFunction:
        def spawn(self, **kwargs):
            spawned.append(kwargs)
            return _FakeCall()

    monkeypatch.setattr("modal.Function.from_name", lambda *_: _FakeFunction())

    res = client.post(
        "/api/reconstruct",
        data={"backend": "nerfstudio", "quality": "high", "fps": "2"},
        files={"video": ("walk.mov", b"fake-mov-data", "video/quicktime")},
    )
    assert res.status_code == 202
    body = res.json()
    job_id = body["job_id"]
    assert body["call_id"] == "fc-video-002"
    assert fake_r2.objects[f"uploads/{job_id}/source.mov"] == b"fake-mov-data"
    assert spawned[0]["input_type"] == "video"
    assert spawned[0]["quality"] == "high"
    assert spawned[0]["fps"] == 2


def test_stale_modal_job_safety_on_timeout_and_crash_and_recovery(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _enable_fake_r2(monkeypatch)
    monkeypatch.setenv("MODAL_STALE_CHECK_SECONDS", "30")
    monkeypatch.setenv("MODAL_JOB_MAX_AGE_SECONDS", "1200")

    def _insert_stale_job(job_id: str, call_id: str, age_seconds: int = 120) -> None:
        old_ts = (datetime.now(timezone.utc) - timedelta(seconds=age_seconds)).isoformat()
        with SessionLocal() as session:
            session.add(
                JobRow(
                    job_id=job_id,
                    call_id=call_id,
                    status="training_splats",
                    stage="training_splats",
                    progress=55,
                    backend="modal",
                    quality="fast",
                    message="Training splats...",
                    created_at=old_ts,
                    updated_at=old_ts,
                    work_dir="",
                    input_path="",
                    input_kind="video",
                    fps=2,
                )
            )
            session.commit()

    # 1. FunctionTimeoutError transitions job to failed
    _insert_stale_job("stale-timeout", "fc-timeout")

    class _TimeoutCall:
        def get(self, timeout=None):
            raise modal.exception.FunctionTimeoutError("900s exceeded")

    monkeypatch.setattr("modal.FunctionCall.from_id", lambda cid: _TimeoutCall())
    res = client.get("/api/jobs/stale-timeout")
    assert res.status_code == 200
    assert res.json()["status"] == "failed"
    assert "timed out" in res.json()["error"].lower()

    # 1b. OutputExpiredError transitions job to failed
    _insert_stale_job("stale-expired", "fc-expired")

    class _ExpiredCall:
        def get(self, timeout=None):
            raise modal.exception.OutputExpiredError("expired")

    monkeypatch.setattr("modal.FunctionCall.from_id", lambda cid: _ExpiredCall())
    res = client.get("/api/jobs/stale-expired")
    assert res.status_code == 200
    assert res.json()["status"] == "failed"
    assert "expired" in res.json()["error"].lower()

    # 2. Still running (TimeoutError) stays in progress when under max age
    _insert_stale_job("stale-running", "fc-running", age_seconds=90)

    class _RunningCall:
        def get(self, timeout=None):
            raise TimeoutError("still running")

    monkeypatch.setattr("modal.FunctionCall.from_id", lambda cid: _RunningCall())
    res = client.get("/api/jobs/stale-running")
    assert res.status_code == 200
    assert res.json()["status"] == "training_splats"

    # 3. Recovery when callback was lost but Modal call returned result
    _insert_stale_job("stale-recover", "fc-recover", age_seconds=90)

    class _DoneCall:
        def get(self, timeout=None):
            return {
                "status": "ready",
                "output_url": "/api/media/stale-recover/scene.spz",
                "frame_count": 18,
                "splat_count": 9000,
            }

    monkeypatch.setattr("modal.FunctionCall.from_id", lambda cid: _DoneCall())
    res = client.get("/api/jobs/stale-recover")
    assert res.status_code == 200
    assert res.json()["status"] == "ready"
    assert res.json()["splat_url"] == "/api/media/stale-recover/scene.spz"
    assert res.json()["splat_count"] == 9000


def test_initialize_keeps_inflight_modal_jobs_active(client: TestClient):
    now = datetime.now(timezone.utc).isoformat()
    with SessionLocal() as session:
        session.add(
            JobRow(
                job_id="modal-inflight",
                call_id="fc-inflight-1",
                status="aligning_cameras",
                stage="aligning_cameras",
                progress=25,
                backend="modal",
                quality="fast",
                message="Aligning...",
                created_at=now,
                updated_at=now,
                work_dir="",
                input_path="",
                input_kind="video",
                fps=2,
            )
        )
        session.add(
            JobRow(
                job_id="local-inflight",
                call_id=None,
                status="aligning_cameras",
                stage="aligning_cameras",
                progress=25,
                backend="nerfstudio",
                quality="fast",
                message="Aligning...",
                created_at=now,
                updated_at=now,
                work_dir="",
                input_path="",
                input_kind="video",
                fps=2,
            )
        )
        session.commit()

    JobManager().initialize()
    assert JobManager().get_job("modal-inflight").status == JobStatus.aligning_cameras
    assert JobManager().get_job("local-inflight").status == JobStatus.failed


def test_modal_worker_spz_v2_compression_and_filters(tmp_path: Path):
    assert modal_worker.app.name == "walkthrough-studio-gpu"

    # Build a synthetic 4-splat binary_little_endian 3DGS PLY (SH degree 1 -> 9 f_rest props)
    ply_path = tmp_path / "splat.ply"
    header_lines = [
        "ply",
        "format binary_little_endian 1.0",
        "element vertex 4",
        "property float x",
        "property float y",
        "property float z",
        "property float f_dc_0",
        "property float f_dc_1",
        "property float f_dc_2",
        *[f"property float f_rest_{i}" for i in range(9)],
        "property float opacity",
        "property float scale_0",
        "property float scale_1",
        "property float scale_2",
        "property float rot_0",
        "property float rot_1",
        "property float rot_2",
        "property float rot_3",
        "end_header\n",
    ]
    with ply_path.open("wb") as f:
        f.write("\n".join(header_lines).encode("ascii"))
        for idx in range(4):
            row = [
                0.25 * idx, -0.5, 1.5,        # x, y, z
                0.1, -0.2, 0.3,               # f_dc
                *[0.01 * j for j in range(9)],
                1.2,                          # opacity logit
                -2.0, -2.5, -3.0,             # log scales
                1.0, 0.0, 0.0, 0.0,           # rot (w, x, y, z)
            ]
            f.write(struct.pack(f"<{len(row)}f", *row))

    spz_path = tmp_path / "scene.spz"
    count = modal_worker.convert_ply_to_spz_v2(ply_path, spz_path)
    assert count == 4
    assert spz_path.is_file()

    decompressed = gzip.decompress(spz_path.read_bytes())
    magic, version, num_points, sh_degree, frac_bits, flags, reserved = struct.unpack(
        "<IIIBBBB", decompressed[:16]
    )
    assert magic == 0x5053474E
    assert version == 2
    assert num_points == 4
    assert sh_degree == 1
    assert frac_bits == 12
    assert flags == 0
    assert reserved == 0
    # SH degree 1 => sh_dim = 3 => 3*3 = 9 bytes/point; total = 9 + 1 + 3 + 3 + 3 + 9 = 28 bytes/point
    assert len(decompressed) == 16 + 4 * 28

    # Zip-slip guard check
    bad_zip = tmp_path / "evil.zip"
    with zipfile.ZipFile(bad_zip, "w") as zf:
        zf.writestr("../escape.jpg", b"bad")
    with pytest.raises(RuntimeError, match="Unsafe path"):
        modal_worker._extract_keyframes_zip(bad_zip, tmp_path / "extracted")

    # OpenCV Laplacian blur filter check
    frames_dir = tmp_path / "frames"
    frames_dir.mkdir()
    blank = np.zeros((128, 128, 3), dtype=np.uint8)
    cv2.imwrite(str(frames_dir / "frame_00000.jpg"), blank)
    for i in range(3):
        (frames_dir / f"frame_0000{i + 1}.jpg").write_bytes(_sharp_frame(i))
    kept = modal_worker.filter_blurry_frames_opencv(frames_dir)
    assert kept == 3
    assert not (frames_dir / "frame_00000.jpg").exists()
