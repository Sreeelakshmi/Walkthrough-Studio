import time
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app

SAMPLE_VIDEO = (
    Path(__file__).resolve().parents[2]
    / "mobile-app"
    / "public"
    / "demo"
    / "branching"
    / "design_studio.mp4"
)


def test_health_endpoint():
    with TestClient(app) as client:
        res = client.get("/api/health")
        assert res.status_code == 200
        assert res.json()["status"] == "ok"


def test_unknown_job_returns_404():
    with TestClient(app) as client:
        res = client.get("/api/jobs/nonexistent-id")
        assert res.status_code == 404


def test_reconstruct_pipeline_end_to_end():
    assert SAMPLE_VIDEO.exists(), f"Missing sample video at {SAMPLE_VIDEO}"

    with TestClient(app) as client:
        with open(SAMPLE_VIDEO, "rb") as f:
            res = client.post(
                "/api/reconstruct",
                data={"backend": "nerfstudio", "fps": "1", "lat": "37.775", "lng": "-122.419"},
                files={"video": ("design_studio.mp4", f, "video/mp4")},
            )
        assert res.status_code == 202
        job = res.json()
        job_id = job["job_id"]
        assert job["backend"] == "nerfstudio"
        assert job["gps"] == {"lat": 37.775, "lng": -122.419}

        # Poll until background task completes
        final_job = job
        for _ in range(30):
            poll = client.get(f"/api/jobs/{job_id}")
            assert poll.status_code == 200
            final_job = poll.json()
            if final_job["status"] in ("completed", "failed"):
                break
            time.sleep(0.15)

        assert final_job["status"] == "completed", final_job
        assert final_job["progress"] == 100
        assert final_job["frames_extracted"] >= 1
        assert final_job["splat_url"] == f"/artifacts/{job_id}/scene.splat"

        # Verify generated .splat artifact is downloadable and 32-byte aligned
        splat_res = client.get(final_job["splat_url"])
        assert splat_res.status_code == 200
        assert len(splat_res.content) > 0
        assert len(splat_res.content) % 32 == 0
