# Modal Serverless GPU Worker Setup

Walkthrough Studio offloads heavy 3D Gaussian Splatting reconstruction (`COLMAP` + `Nerfstudio splatfacto` / Apache-2.0 `gsplat` + `.spz` compression) to a serverless [Modal](https://modal.com) GPU container while keeping the FastAPI server lightweight and scale-to-zero friendly.

## Architecture & Security

1. Mobile/web client uploads keyframes or video to `POST /api/reconstruct`.
2. FastAPI validates size/extensions, stores a `queued` job in SQLite/PostgreSQL, uploads the input (keyframes zip or raw video) to Cloudflare R2 / S3, and calls `modal.Function.from_name("walkthrough-studio-gpu", "reconstruct_splat").spawn(...)`.
3. FastAPI returns immediately (`202 Accepted`) with `job_id`, `call_id`, and `status: "queued"`.
4. Modal's GPU worker downloads the input via presigned URL, extracts/filters frames, aligns cameras with COLMAP `sequential_matcher`, trains `splatfacto` (`gsplat`), compresses to `.spz` (with `.ksplat` / `.ply` fallback), and uploads the final 3D scene directly to R2/S3.
5. Modal sends authenticated `POST /api/internal/jobs/{job_id}/callback` updates (`Authorization: Bearer $CALLBACK_SECRET`) so existing `GET /api/jobs/{job_id}` polling keeps working unchanged.

> **Security:** Keep `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and `CALLBACK_SECRET` strictly in server environment variables and Modal Secrets. Never expose them to the React/Capacitor client.

---

## 1. Install Dependencies & Authenticate Modal

```bash
cd backend
pip install -r requirements.txt
modal token new
```

## 2. Create the Modal Secret (`walkthrough-secrets`)

Generate a strong random `CALLBACK_SECRET` (for example with `python -c "import secrets; print(secrets.token_urlsafe(32))"`):

```bash
modal secret create walkthrough-secrets \
  CALLBACK_SECRET="replace-with-strong-random-secret" \
  S3_BUCKET="walkthrough-media" \
  S3_ENDPOINT_URL="https://<account-id>.r2.cloudflarestorage.com" \
  S3_REGION="auto" \
  S3_ACCESS_KEY_ID="your-r2-access-key-id" \
  S3_SECRET_ACCESS_KEY="your-r2-secret-access-key"
```

Optional: if you expose your R2 bucket on a custom public domain (`https://media.yourdomain.com`) instead of proxying byte-ranges through FastAPI's `/api/media/{job_id}/{filename}`, also pass `S3_PUBLIC_URL="https://media.yourdomain.com"` in both `walkthrough-secrets` and the FastAPI environment.

## 3. Deploy the GPU Worker

Default GPU tier is `"L4"` (`timeout=900`, `retries=1`, `min_containers=0`, `scaledown_window=60`). You can switch GPU tiers (`L4`, `A10G`, `T4`) at deploy time with `MODAL_GPU_TYPE`:

```bash
cd backend
modal deploy modal_worker.py
# Or select another GPU tier:
# MODAL_GPU_TYPE=A10G modal deploy modal_worker.py
```

## 4. Smoke-Test Container Startup & `gsplat` Import

Run the built-in smoke test (verifies CUDA, `torch`, `gsplat`, `nerfstudio`, `cv2`, `ffmpeg`, and `colmap` inside the GPU container without running training):

```bash
cd backend
modal run modal_worker.py::smoke_test
```

Or check the deployed function directly via a one-line Python CLI test script:

```bash
python -c "import json, modal; fn = modal.Function.from_name('walkthrough-studio-gpu', 'smoke_test'); print(json.dumps(fn.remote(), indent=2))"
```

## 5. Run the Lightweight FastAPI Server

`CALLBACK_BASE_URL` **must** be a publicly reachable HTTPS URL so Modal's cloud container can post progress callbacks back to your FastAPI server. During local development, use a temporary Cloudflare Tunnel:

```bash
cloudflared tunnel --url http://127.0.0.1:8000
```

Then copy `backend/.env.example` to `backend/.env` and fill in your values (or export them in your shell), and start FastAPI with Modal dispatch enabled:

```bash
cd backend
cp .env.example .env
# Edit backend/.env with CALLBACK_BASE_URL, CALLBACK_SECRET, and S3_* values

.venv/Scripts/uvicorn app.main:app --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips="*"
```

Verify configuration via health check:

```bash
curl http://127.0.0.1:8000/api/health
```

Look for `"reconstruction_backend": "modal"`, `"modal_configured": true`, and `"storage_backend": "s3"`.

## Local Dev Modes

Keep using local CPU mock or local GPU Nerfstudio without Modal:

- **Mock mode (no GPU / no R2 required):**
  `RECONSTRUCTION_BACKEND=mock APP_ENV=development WALKTHROUGH_MOCK=1 uvicorn app.main:app --port 8000`
- **Local GPU mode:**
  `RECONSTRUCTION_BACKEND=local uvicorn app.main:app --port 8000`
