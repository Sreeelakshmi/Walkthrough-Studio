import atexit
import json
import os
import shutil
import tempfile
import time
from pathlib import Path

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

TEST_STORAGE = tempfile.mkdtemp(prefix="walkthrough-api-tests-")
os.environ["WALKTHROUGH_DATA_DIR"] = TEST_STORAGE
os.environ["APP_ENV"] = "test"
os.environ["WALKTHROUGH_MOCK"] = "1"
atexit.register(shutil.rmtree, TEST_STORAGE, ignore_errors=True)

from app.main import app
from app.services.job_manager import JobManager
from app.services.panorama_stitcher import stitch_panorama


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as test_client:
        yield test_client


def _sharp_frame(index: int) -> bytes:
    image = np.zeros((256, 256, 3), dtype=np.uint8)
    cell_size = 16
    for y in range(0, 256, cell_size):
        for x in range(0, 256, cell_size):
            if ((x // cell_size) + (y // cell_size) + index) % 2:
                image[y:y + cell_size, x:x + cell_size] = 255
    success, encoded = cv2.imencode(".jpg", image)
    assert success
    return encoded.tobytes()


def _wait_for_job(client: TestClient, job_id: str) -> dict:
    job = {}
    for _ in range(100):
        time.sleep(0.05)
        response = client.get(f"/api/jobs/{job_id}")
        assert response.status_code == 200
        job = response.json()
        if job["status"] in {"ready", "failed"}:
            break
    return job


def test_health_includes_runtime_diagnostics(client: TestClient):
    response = client.get("/api/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert isinstance(body["ffmpeg_available"], bool)
    assert isinstance(body["cuda_available"], bool)
    assert body["disk_free_bytes"] > 0


@pytest.mark.parametrize(
    "origin",
    ["capacitor://localhost", "https://localhost:5173", "http://192.168.1.50:5173"],
)
def test_cors_preflight_allows_mobile_and_lan_origins_without_credentials(client: TestClient, origin: str):
    response = client.options(
        "/api/reconstruct",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "*"
    assert "access-control-allow-credentials" not in response.headers


def test_unknown_job_returns_404(client: TestClient):
    response = client.get("/api/jobs/nonexistent-id")
    assert response.status_code == 404


def test_keyframes_skip_ffmpeg_persist_job_and_support_range_media(client: TestClient):
    files = [
        ("keyframes", (f"frame_{index}.jpg", _sharp_frame(index), "image/jpeg"))
        for index in range(3)
    ]
    response = client.post(
        "/api/reconstruct",
        data={"backend": "mock", "quality": "fast", "lat": "37.775", "lng": "-122.419"},
        files=files,
    )
    assert response.status_code == 202, response.text
    initial = response.json()
    job_id = initial["job_id"]
    assert initial["status"] == "queued"
    assert initial["gps"] == {"lat": 37.775, "lng": -122.419}

    final = _wait_for_job(client, job_id)
    assert final["status"] == "ready", final
    assert final["progress"] == 100
    assert final["frames_extracted"] == 3
    assert final["splat_url"] == f"/api/media/{job_id}/scene.splat"

    ranged = client.get(final["splat_url"], headers={"Range": "bytes=0-31"})
    assert ranged.status_code == 206
    assert len(ranged.content) == 32
    assert ranged.headers["content-range"].startswith("bytes 0-31/")

    persisted = client.get(f"/api/jobs/{job_id}").json()
    assert persisted["status"] == "ready"
    assert JobManager().get_job(job_id).status.value == "ready"
    scenes = client.get("/api/scenes").json()
    assert any(scene["id"] == job_id and scene["mode"] == "splat" for scene in scenes)


def test_video_upload_extracts_frames_and_keeps_source_media_rangeable(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    async def fake_extract_frames(video_path: Path, output_dir: Path, fps: int) -> int:
        assert video_path.read_bytes() == b"streamed-video-bytes"
        assert fps == 2
        output_dir.mkdir(parents=True, exist_ok=True)
        for index in range(3):
            (output_dir / f"frame_{index:05d}.jpg").write_bytes(_sharp_frame(index))
        return 3

    monkeypatch.setattr("app.services.job_manager.extract_frames", fake_extract_frames)
    response = client.post(
        "/api/reconstruct",
        data={"backend": "mock"},
        files={"video": ("capture.mov", b"streamed-video-bytes", "video/quicktime")},
    )
    assert response.status_code == 202, response.text
    job_id = response.json()["job_id"]
    final = _wait_for_job(client, job_id)
    assert final["status"] == "ready", final
    source = client.get(
        f"/api/media/{job_id}/source.mov",
        headers={"Range": "bytes=0-7"},
    )
    assert source.status_code == 206
    assert source.content == b"streamed"


def test_blurry_keyframes_are_removed(client: TestClient):
    blank, encoded = cv2.imencode(".jpg", np.zeros((128, 128, 3), dtype=np.uint8))
    assert blank
    files = [
        ("keyframes", ("blur.jpg", encoded.tobytes(), "image/jpeg")),
        *[
            ("keyframes", (f"sharp_{index}.jpg", _sharp_frame(index), "image/jpeg"))
            for index in range(3)
        ],
    ]
    response = client.post(
        "/api/reconstruct",
        data={"backend": "mock"},
        files=files,
    )
    assert response.status_code == 202
    final = _wait_for_job(client, response.json()["job_id"])
    assert final["status"] == "ready", final
    assert final["frames_extracted"] == 3


def test_upload_validation_and_limits(client: TestClient, monkeypatch: pytest.MonkeyPatch):
    unsupported = client.post(
        "/api/reconstruct",
        data={"backend": "mock"},
        files={"video": ("capture.exe", b"not a video", "application/octet-stream")},
    )
    assert unsupported.status_code == 415

    monkeypatch.setattr("app.main.MAX_UPLOAD_BYTES", 10)
    oversized = client.post(
        "/api/reconstruct",
        data={"backend": "mock"},
        files={"video": ("capture.mp4", b"x" * 11, "video/mp4")},
    )
    assert oversized.status_code == 413


def test_scene_graph_crud_and_scene_media_range(client: TestClient):
    created = client.post(
        "/api/scenes",
        json={
            "id": "branching-demo",
            "title": "Hallway walkthrough",
            "mode": "branching",
            "nodes": {"entrance": {"id": "entrance"}},
            "edges": [{"from": "entrance", "to": "left", "timestamp": 4.2}],
            "intersections": [{"time": 4.2, "direction": "left"}],
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["data"]["edges"][0]["timestamp"] == 4.2
    assert any(scene["id"] == "branching-demo" for scene in client.get("/api/scenes").json())

    media = client.post(
        "/api/scenes/branching-demo/media",
        files={"media": ("hallway.mp4", b"0123456789", "video/mp4")},
    )
    assert media.status_code == 201
    ranged = client.get(media.json()["url"], headers={"Range": "bytes=3-6"})
    assert ranged.status_code == 206
    assert ranged.content == b"3456"

    deleted = client.delete("/api/scenes/branching-demo")
    assert deleted.status_code == 204
    assert all(scene["id"] != "branching-demo" for scene in client.get("/api/scenes").json())


def test_guided_panorama_stitch_stores_still_scene_and_range_media(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    def fake_stitch(frames_dir: Path, output_path: Path) -> int:
        assert len(list(frames_dir.iterdir())) == 16
        output_path.write_bytes(b"stitched-panorama")
        return 16

    monkeypatch.setattr("app.main.stitch_panorama", fake_stitch)
    frame_files = [
        ("keyframes", (f"panorama_{index:03d}.jpg", _sharp_frame(index), "image/jpeg"))
        for index in range(16)
    ]
    angle_data = [
        {"ring": 0, "slice": index, "yaw": index * 22.5, "pitch": 0}
        for index in range(16)
    ]
    response = client.post(
        "/api/panorama/stitch",
        data={"keyframe_angles": json.dumps(angle_data)},
        files=frame_files,
    )
    assert response.status_code == 201, response.text
    result = response.json()
    assert result["frame_count"] == 16

    scenes = client.get("/api/scenes").json()
    scene = next(scene for scene in scenes if scene["id"] == result["scene_id"])
    assert scene["mode"] == "panorama"
    assert len(scene["data"]["keyframe_angles"]) == 16

    ranged = client.get(result["panorama_url"], headers={"Range": "bytes=0-6"})
    assert ranged.status_code == 206
    assert ranged.content == b"stitche"


def test_guided_panorama_requires_sixteen_keyframes(client: TestClient):
    files = [
        ("keyframes", (f"frame_{index}.jpg", _sharp_frame(index), "image/jpeg"))
        for index in range(15)
    ]
    response = client.post("/api/panorama/stitch", files=files)
    assert response.status_code == 422
    assert "16 and 48" in response.json()["detail"]


def test_stitcher_returns_a_two_to_one_equirectangular_image(tmp_path: Path):
    frames_dir = tmp_path / "frames"
    frames_dir.mkdir()
    rng = np.random.default_rng(42)
    source = rng.integers(0, 256, (320, 2048, 3), dtype=np.uint8)
    for index in range(16):
        x = index * 90
        assert cv2.imwrite(
            str(frames_dir / f"frame_{index:03d}.jpg"),
            source[:, x:x + 320],
        )

    output = tmp_path / "panorama.jpg"
    assert stitch_panorama(frames_dir, output) == 16
    result = cv2.imread(str(output))
    assert result is not None
    assert result.shape[:2] == (1024, 2048)


def test_range_not_satisfiable_returns_416(client: TestClient):
    scene = client.post("/api/scenes", json={"id": "range-case", "title": "Range test", "mode": "panorama"})
    assert scene.status_code == 201
    media = client.post(
        "/api/scenes/range-case/media",
        files={"media": ("clip.mov", b"0123", "video/quicktime")},
    )
    assert media.status_code == 201
    response = client.get(media.json()["url"], headers={"Range": "bytes=99-100"})
    assert response.status_code == 416
    assert response.headers["content-range"] == "bytes */4"
