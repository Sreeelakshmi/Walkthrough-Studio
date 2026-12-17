# Walkthrough Studio

[![React 19](https://img.shields.io/badge/React-19-087EA4?style=for-the-badge&logo=react&logoColor=white)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Capacitor 9](https://img.shields.io/badge/Capacitor-9-119EFF?style=for-the-badge&logo=capacitor&logoColor=white)](https://capacitorjs.com/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115+-009688?style=for-the-badge&logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![Modal GPU](https://img.shields.io/badge/Modal-Serverless_GPU-6B46C1?style=for-the-badge&logo=nvidia&logoColor=white)](https://modal.com/)
[![gsplat](https://img.shields.io/badge/Nerfstudio_+_gsplat-Apache_2.0-2EA44F?style=for-the-badge)](https://docs.gsplat.studio/)
[![Cloudflare R2](https://img.shields.io/badge/Cloudflare_R2-S3_Storage-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/r2/)
[![License: MIT](https://img.shields.io/badge/License-MIT-EAB308?style=for-the-badge)](LICENSE)

Cross-platform spatial walkthrough application (**Android, iOS, and Web**) for capturing, reconstructing, and exploring interactive spaces across three modes:

1. **3D Gaussian Splatting (`3D Splat`)** — Reconstruct real environments from video or guided keyframes into compressed `.spz` scenes and walk through them in WebGL.
2. **Branching Video Walkthrough (`Branching`)** — Navigate linked first-person clips with press-and-hold forward/step-back controls, intersection choices, and a live 2D SVG floorplan / GPS minimap.
3. **Interactive 360° Tour (`360° Tour`)** — Explore equirectangular 360° videos and stitched guided panoramas with gyroscope tilt, timeline scrubbing, and timestamp-synced hotspots.

Built with **React 19 + TypeScript + Vite + Tailwind CSS v4 + Capacitor 9** on the client, a lightweight **Python FastAPI** control plane, and an optional **Modal Serverless GPU** worker (`COLMAP` + **Nerfstudio `splatfacto` / Apache-2.0 `gsplat`** + **SPZ v2**).

---

## Table of Contents

- [How It Works — Architecture & Flowcharts](#how-it-works--architecture--flowcharts)
  - [1. System Architecture Graph](#1-system-architecture-graph)
  - [2. 3D Reconstruction Pipeline (Modal vs Local vs Mock)](#2-3d-reconstruction-pipeline-modal-vs-local-vs-mock)
  - [3. Async Modal Dispatch, Callbacks & Stale-Job Recovery](#3-async-modal-dispatch-callbacks--stale-job-recovery)
  - [4. Reconstruction Job Lifecycle State Graph](#4-reconstruction-job-lifecycle-state-graph)
  - [5. Guided Capture & 360° Panorama Stitching](#5-guided-capture--360-panorama-stitching)
- [Walkthrough Modes & Core Capabilities](#walkthrough-modes--core-capabilities)
- [What You Need Before Running](#what-you-need-before-running)
- [Step-by-Step Setup & How to Run](#step-by-step-setup--how-to-run)
  - [Mode A — Mobile Web Preview (Offline Demo)](#mode-a--mobile-web-preview-offline-demo)
  - [Mode B — FastAPI Mock Backend (CPU-Only Testing)](#mode-b--fastapi-mock-backend-cpu-only-testing)
  - [Mode C — Serverless Cloud GPU Mode (Modal + Cloudflare R2)](#mode-c--serverless-cloud-gpu-mode-modal--cloudflare-r2)
  - [Mode D — Local CUDA GPU Mode (Nerfstudio + COLMAP)](#mode-d--local-cuda-gpu-mode-nerfstudio--colmap)
  - [Running Tests](#running-tests)
  - [Building for Android & iOS (Capacitor 9)](#building-for-android--ios-capacitor-9)
- [Backend API Reference](#backend-api-reference)
- [Environment Variables](#environment-variables)
- [Project Structure](#project-structure)

---

## How It Works — Architecture & Flowcharts

> [!NOTE]
> **Color Legend across Diagrams:** 🔵 **Sky Blue** = Mobile/Web Client · 🟢 **Emerald** = FastAPI Control Plane · 🟡 **Amber** = Database / Decisions · 🟠 **Orange** = Cloudflare R2 / S3 Storage · 🟣 **Violet** = Modal Serverless GPU & CUDA Pipeline · 🔴 **Crimson** = Failure / Fallback Paths

### 1. System Architecture Graph

The mobile/web app never holds cloud GPU tokens or storage secrets. FastAPI acts as a thin control plane that persists job and scene metadata, generates short-lived presigned URLs for Cloudflare R2 / S3, dispatches heavy CUDA workloads to Modal (or local/mock workers), and streams media with HTTP byte-range support (`206 Partial Content`).

```mermaid
flowchart LR
    subgraph Client["Mobile & Web Client (React + Capacitor 9)"]
        UI["SplatViewer / BranchingVideoWalkthrough / Video360Viewer"]
        Capture["GuidedCapture & Upload Modal"]
        Offline["Local Cache (Capacitor Filesystem / Web Cache)"]
    end

    subgraph API["FastAPI Control Plane (backend/app/main.py)"]
        Endpoints["REST Endpoints (/api/reconstruct, /api/jobs, /api/scenes, /api/panorama/stitch)"]
        Callback["Internal Callback (/api/internal/jobs/job_id/callback)"]
        Media["Byte-Range Media Streamer (/api/media/scene_id/filename)"]
        DB[("SQLite or PostgreSQL (jobs & scenes)")]
        Manager["JobManager (Dispatch & Stale-Job Guard)"]
    end

    subgraph Cloud["Cloud Storage & Serverless GPU"]
        R2[("Cloudflare R2 / S3 Bucket")]
        ModalGPU["Modal Serverless GPU (walkthrough-studio-gpu: L4 / A10G / T4)"]
    end

    Capture -->|"Multipart video or 3-60 keyframes"| Endpoints
    UI -->|"Poll every 1.1s (GET /api/jobs/job_id)"| Endpoints
    UI -->|"Range GET (bytes=...)"| Media
    UI -->|"Direct fetch when S3_PUBLIC_URL set"| R2
    UI --> Offline

    Endpoints --> Manager
    Manager --> DB
    Manager -->|"1. Upload input & presign URLs"| R2
    Manager -->|"2. Async .spawn() & save call_id"| ModalGPU
    ModalGPU -->|"3. Presigned GET input"| R2
    ModalGPU -->|"4. Authenticated Bearer POST stages"| Callback
    ModalGPU -->|"5. Direct upload .spz / .ksplat / .ply"| R2
    Callback --> DB
    Media -->|"Stream bytes from local disk or R2"| R2

    classDef clientNode fill:#0284C7,stroke:#38BDF8,color:#FFFFFF,stroke-width:2px
    classDef apiNode fill:#059669,stroke:#34D399,color:#FFFFFF,stroke-width:2px
    classDef dbNode fill:#D97706,stroke:#FBBF24,color:#FFFFFF,stroke-width:2px
    classDef storageNode fill:#EA580C,stroke:#FB923C,color:#FFFFFF,stroke-width:2px
    classDef gpuNode fill:#7C3AED,stroke:#A78BFA,color:#FFFFFF,stroke-width:2px

    class UI,Capture,Offline clientNode
    class Endpoints,Callback,Media,Manager apiNode
    class DB dbNode
    class R2 storageNode
    class ModalGPU gpuNode

    style Client fill:rgba(14,165,233,0.10),stroke:#0EA5E9,stroke-width:2px
    style API fill:rgba(16,185,129,0.10),stroke:#10B981,stroke-width:2px
    style Cloud fill:rgba(139,92,246,0.10),stroke:#8B5CF6,stroke-width:2px
```

---

### 2. 3D Reconstruction Pipeline (Modal vs Local vs Mock)

`POST /api/reconstruct` routes through the server-side `RECONSTRUCTION_BACKEND` switch (`modal` | `local` | `mock`). Heavy reconstruction runs on a commercial-safe stack (**COLMAP** + **Nerfstudio `splatfacto`** + **Apache-2.0 `gsplat`** + **SPZ v2** compression; the non-commercial Inria 3DGS codebase is never installed).

```mermaid
flowchart TD
    Upload["POST /api/reconstruct (video .mp4/.mov or 3-60 keyframes)"] --> Validate["Validate extensions, frame count, and MAX_UPLOAD_BYTES (250 MB)"]
    Validate --> Switch{"RECONSTRUCTION_BACKEND?"}

    Switch -->|"mock (dev/test only)"| Mock["MockSplatWorker: write procedural scene.splat (32B/splat)"]
    Mock --> SaveLocal["Save artifact to storage & upsert SceneRow"]

    Switch -->|"local"| LocalGPU["NerfstudioWorker on local CUDA GPU"]
    LocalGPU --> SaveLocal

    Switch -->|"modal"| Presign["Zip keyframes (if any), upload to R2/S3, create presigned GET/PUT URLs"]
    Presign --> Spawn["modal.Function.from_name('walkthrough-studio-gpu', 'reconstruct_splat').spawn(...)"]
    Spawn --> FastReply["Immediate 202 Accepted ({ job_id, call_id, status: 'queued' })"]

    subgraph GPU["GPU Pipeline (Modal L4/A10G/T4 or Local GPU)"]
        InputType{"Input type?"}
        InputType -->|"video"| Ffmpeg["FFmpeg: extract 2 FPS capped at 1080p"]
        InputType -->|"keyframes"| Unzip["Unzip keyframe images (Zip-Slip checked)"]
        Ffmpeg --> Blur["OpenCV Laplacian variance filter (>= 100.0, fallback >= 12.0, cap 60 frames, max 1920px)"]
        Unzip --> Blur
        Blur --> Colmap["COLMAP via ns-process-data (--matching-method sequential)"]
        Colmap --> Train["Nerfstudio splatfacto / gsplat (fast: 7,000 | balanced: 12,000 | high: 20,000 iters)"]
        Train --> ExportPly["ns-export gaussian-splat -> binary .ply"]
        ExportPly --> Compress{"Compress to SPZ v2?"}
        Compress -->|"spz-convert / spz v2 / NumPy SPZ v2"| SpzOut["scene.spz (gzipped v2 for @mkkellogg/gaussian-splats-3d)"]
        Compress -->|"Fallback if converter fails"| FallbackOut["scene.ksplat (splat-transform) or scene.ply"]
    end

    Spawn -.->|"Runs asynchronously in container (timeout 900s, min_containers=0)"| InputType
    LocalGPU -.-> InputType
    SpzOut --> UploadR2["Direct upload to Cloudflare R2 / S3"]
    FallbackOut --> UploadR2
    UploadR2 --> Ready["Callback status='ready' + output_url + frame_count + splat_count"]

    classDef ingressNode fill:#0284C7,stroke:#38BDF8,color:#FFFFFF,stroke-width:2px
    classDef switchNode fill:#D97706,stroke:#FBBF24,color:#FFFFFF,stroke-width:2px
    classDef mockNode fill:#475569,stroke:#94A3B8,color:#FFFFFF,stroke-width:2px
    classDef apiNode fill:#059669,stroke:#34D399,color:#FFFFFF,stroke-width:2px
    classDef gpuStep fill:#7C3AED,stroke:#A78BFA,color:#FFFFFF,stroke-width:2px
    classDef storageNode fill:#EA580C,stroke:#FB923C,color:#FFFFFF,stroke-width:2px
    classDef readyNode fill:#16A34A,stroke:#4ADE80,color:#FFFFFF,stroke-width:2px
    classDef fallbackNode fill:#E11D48,stroke:#FB7185,color:#FFFFFF,stroke-width:2px

    class Upload,Validate,FastReply ingressNode
    class Switch,InputType,Compress switchNode
    class Mock mockNode
    class SaveLocal,LocalGPU apiNode
    class Presign,UploadR2 storageNode
    class Spawn,Ffmpeg,Unzip,Blur,Colmap,Train,ExportPly gpuStep
    class SpzOut,Ready readyNode
    class FallbackOut fallbackNode

    style GPU fill:rgba(139,92,246,0.10),stroke:#8B5CF6,stroke-width:2px
```

---

### 3. Async Modal Dispatch, Callbacks & Stale-Job Recovery

Because `POST /api/reconstruct` responds in under a second (`202 Accepted`), the mobile app polls `GET /api/jobs/{job_id}` every `1.1s` without holding open long HTTP connections. If a callback is delayed or a container crashes/times out, `GET /api/jobs/{job_id}` triggers a non-blocking `modal.FunctionCall.from_id(call_id).get(timeout=0)` check once `updated_at` exceeds `MODAL_STALE_CHECK_SECONDS` (`120s` default).

```mermaid
sequenceDiagram
    autonumber
    participant App as Mobile / Web App
    participant API as FastAPI Server
    participant DB as SQLite / PostgreSQL
    participant R2 as Cloudflare R2 / S3
    participant Modal as Modal GPU Worker

    rect rgba(14, 165, 233, 0.10)
        App->>API: POST /api/reconstruct (media + quality + gps)
        API->>DB: Insert JobRow (status='queued', backend='modal')
        API->>R2: Upload uploads/{job_id}/keyframes.zip or source.mp4
        API->>Modal: reconstruct_splat.spawn(input_url, output_upload_url, callback_url)
        Modal-->>API: FunctionCall (call_id)
        API->>DB: Store call_id on JobRow
        API-->>App: 202 Accepted (job_id, call_id, status='queued')
    end

    rect rgba(16, 185, 129, 0.10)
        loop Every 1.1s until ready or failed
            App->>API: GET /api/jobs/{job_id}
            API->>DB: Fetch JobRow
            alt updated_age >= MODAL_STALE_CHECK_SECONDS and non-terminal
                API->>Modal: FunctionCall.from_id(call_id).get(timeout=0)
                alt Crashed / FunctionTimeoutError / OutputExpiredError
                    API->>DB: Mark status='failed' + error_log
                    API->>R2: Delete uploads/{job_id}/
                else Completed while callback was lost
                    API->>DB: Recover status='ready' + upsert SceneRow
                    API->>R2: Delete uploads/{job_id}/
                else Still running (TimeoutError)
                    API-->>App: Return current progress
                end
            else Normal polling
                API-->>App: Return JobRow JSON
            end
        end
    end

    rect rgba(139, 92, 246, 0.12)
        par Modal GPU Execution (max 900s)
            Modal->>R2: GET input_url (presigned download)
            Modal->>API: POST /api/internal/jobs/{job_id}/callback (Bearer $CALLBACK_SECRET)
            Note over API: Verify constant-time hmac.compare_digest and update DB
            Modal->>R2: PUT scene.spz directly to R2 / S3
            Modal->>API: POST callback (status='ready', output_url, frame_count, splat_count)
            API->>DB: Update JobRow + upsert SceneRow
            API->>R2: Cleanup temporary uploads/{job_id}/
        end
    end

    rect rgba(249, 115, 22, 0.10)
        App->>API: GET /api/media/{job_id}/scene.spz (or direct R2 S3_PUBLIC_URL)
    end
```

---

### 4. Reconstruction Job Lifecycle State Graph

```mermaid
stateDiagram-v2
    [*] --> queued: POST /api/reconstruct
    queued --> filtering_frames: Worker starts input extraction / blur check
    filtering_frames --> aligning_cameras: >= 3 sharp frames retained
    aligning_cameras --> training_splats: COLMAP produces transforms.json
    training_splats --> compressing: splatfacto checkpoint saved (config.yml)
    compressing --> ready: .spz/.ksplat/.ply uploaded & SceneRow persisted

    queued --> failed: Dispatch error or server crash before spawn
    filtering_frames --> failed: < 3 sharp frames or ffmpeg/zip error
    aligning_cameras --> failed: COLMAP alignment failure
    training_splats --> failed: CUDA/training error or 900s timeout
    compressing --> failed: Export/upload error or stale FunctionCall lost

    ready --> [*]
    failed --> [*]

    classDef queuedStyle fill:#475569,stroke:#94A3B8,color:#FFFFFF
    classDef activeStyle fill:#6366F1,stroke:#A5B4FC,color:#FFFFFF
    classDef readyStyle fill:#16A34A,stroke:#4ADE80,color:#FFFFFF
    classDef failedStyle fill:#DC2626,stroke:#FCA5A5,color:#FFFFFF

    class queued queuedStyle
    class filtering_frames activeStyle
    class aligning_cameras activeStyle
    class training_splats activeStyle
    class compressing activeStyle
    class ready readyStyle
    class failed failedStyle
```

---

### 5. Guided Capture & 360° Panorama Stitching

The in-app `GuidedCapture` module uses live `RelativeOrientationSensor` quaternion tracking (smoothed with a One-Euro filter) to gate frames by angular stability and motion blur before sending them to FastAPI:

```mermaid
flowchart LR
    subgraph SplatCapture["Guided 3D Splat Perimeter Mode"]
        Cam1["Live 1080p Camera + Stability Ring"] --> Gate1["One-Euro Angular Velocity & Blur Gate (700ms interval)"]
        Gate1 --> Frames1["Collect 30-60 sharp keyframes"]
        Frames1 --> PostReconstruct["POST /api/reconstruct"]
    end

    subgraph PanoCapture["Guided 360° Panorama Mode"]
        Cam2["3 Elevation Rings x 16 Yaw Slices"] --> Gate2["Pitch (+/-12 deg) + Angular Stability Gate"]
        Gate2 --> Frames2["Collect 16-48 keyframes + angles JSON"]
        Frames2 --> PostStitch["POST /api/panorama/stitch"]
        PostStitch --> OpenCV["cv2.Stitcher_create(PANORAMA) -> 2048x1024 equirectangular JPEG"]
        OpenCV --> Scene360["Save SceneRow & view in Photo Sphere Viewer 5"]
    end

    classDef splatFlow fill:#0284C7,stroke:#38BDF8,color:#FFFFFF,stroke-width:2px
    classDef panoFlow fill:#7C3AED,stroke:#A78BFA,color:#FFFFFF,stroke-width:2px
    classDef stitchFlow fill:#059669,stroke:#34D399,color:#FFFFFF,stroke-width:2px

    class Cam1,Gate1,Frames1,PostReconstruct splatFlow
    class Cam2,Gate2,Frames2,PostStitch panoFlow
    class OpenCV,Scene360 stitchFlow

    style SplatCapture fill:rgba(14,165,233,0.10),stroke:#0EA5E9,stroke-width:2px
    style PanoCapture fill:rgba(139,92,246,0.10),stroke:#8B5CF6,stroke-width:2px
```

---

## Walkthrough Modes & Core Capabilities

| Mode | Frontend Component | Key Libraries & Features |
| :--- | :--- | :--- |
| 🟦 **3D Splat** | [SplatViewer.tsx](mobile-app/src/components/SplatViewer.tsx) | `@mkkellogg/gaussian-splats-3d` (`0.4.7`), Eco/HD quality toggle (`sharedMemoryForWorkers: false` for Capacitor WebView), virtual walk/strafe thumbstick, touch drag/pinch, gyroscope look, Eye Level / Orbit / Overview presets, `.spz`/`.ksplat`/`.ply`/`.splat` download, and standalone self-contained HTML viewer export (`walkthrough-3d.html`). |
| 🟩 **Branching** | [BranchingVideoWalkthrough.tsx](mobile-app/src/components/BranchingVideoWalkthrough.tsx) | Multi-node clip graph (`src/data/branchingGraph.json`), hold-to-walk-forward / step-back controls, `@capacitor/haptics` pulses at intersections, directional turn pills, and collapsible 2D SVG floorplan + GPS track minimap synced to `video.currentTime`. |
| 🟪 **360° Tour** | [Video360Viewer.tsx](mobile-app/src/components/Video360Viewer.tsx) | `@photo-sphere-viewer/core` (`5.x`) with `EquirectangularVideoAdapter`, `EquirectangularAdapter` (for stitched panoramas), `GyroscopePlugin` (with iOS motion permission prompt), and `MarkersPlugin` for time-windowed info cards and scene-jump arrows (`src/data/scenes360.json`). |
| 🟧 **Native Bridge** | [nativeBridge.ts](mobile-app/src/services/nativeBridge.ts) | `@capacitor/camera`, `@capacitor/geolocation`, `@capacitor/filesystem` (offline `Directory.Cache`), and `@capacitor/haptics` with automatic browser fallbacks. |

### Quality Presets

| Quality | `splatfacto` Iterations | Intended Use |
| :--- | :--- | :--- |
| 🟢 `fast` | `7,000` | Quick previews and rapid mobile captures (default) |
| 🟡 `balanced` | `12,000` | Higher detail without full high-iteration runtime |
| 🟣 `high` | `20,000` | Maximum Gaussian density and visual fidelity |

> [!TIP]
> **SPZ v2 Compatibility:** `@mkkellogg/gaussian-splats-3d@0.4.7` decodes gzipped **SPZ v1/v2** payloads. [modal_worker.py](backend/modal_worker.py) checks native `spz` output for v1/v2 compatibility and includes a built-in vectorized NumPy SPZ v2 compressor (`convert_ply_to_spz_v2`) plus automatic fallback to `.ksplat` or `.ply` so reconstructed scenes always render in the mobile viewer.

---

## What You Need Before Running

| Component | Minimum Requirement | When Needed |
| :--- | :--- | :--- |
| 🟦 **Node.js** | `Node.js 20+` and `npm` | Always (to run or build `mobile-app/`) |
| 🟩 **Python** | `Python 3.11+` | When running `backend/` |
| 🟡 **FFmpeg** | `ffmpeg` binary on `PATH` | Only for local video uploads (`keyframes` skip `ffmpeg`) |
| 🟣 **Modal + R2 + Tunnel** | Modal account, Cloudflare R2 / S3 bucket, public HTTPS URL (e.g., `cloudflared`) | Only for `RECONSTRUCTION_BACKEND=modal` |
| 🟠 **Local CUDA Stack** | NVIDIA GPU + CUDA Toolkit + MSVC/GCC, CUDA PyTorch, `colmap`, `nerfstudio`, `gsplat`, `spz-convert` | Only for `RECONSTRUCTION_BACKEND=local` |

---

## Step-by-Step Setup & How to Run

### Mode A — Mobile Web Preview (Offline Demo)

All three walkthrough tabs work immediately with bundled sample assets in `mobile-app/public/demo/` without starting the Python backend:

```bash
cd mobile-app
npm install
npm run dev
```

Open the printed HTTPS Vite URL (for example `https://localhost:5173`) and accept the self-signed local development certificate prompt (HTTPS is enabled in [vite.config.ts](mobile-app/vite.config.ts) so camera, orientation, and motion sensors work in browsers).

---

### Mode B — FastAPI Mock Backend (CPU-Only Testing)

Tests full upload, blur filtering, SQLite/PostgreSQL job persistence, `/api/scenes` CRUD, byte-range streaming (`/api/media/...`), and OpenCV panorama stitching without needing a GPU:

**macOS / Linux:**
```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

APP_ENV=development WALKTHROUGH_MOCK=1 RECONSTRUCTION_BACKEND=mock \
  uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

**Windows (PowerShell):**
```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\pip.exe install -r requirements.txt

$env:APP_ENV="development"
$env:WALKTHROUGH_MOCK="1"
$env:RECONSTRUCTION_BACKEND="mock"
.\.venv\Scripts\uvicorn.exe app.main:app --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips="*"
```

In `mobile-app/` (`npm run dev`), Vite automatically proxies `/api/*`, `/media/*`, and `/artifacts/*` to `http://127.0.0.1:8000` (override with `API_PROXY_TARGET=http://127.0.0.1:8001` if port `8000` is in use). In the app's **Import Media → Engine & Server Settings**, select **Mock** and click **Test Connection**.

---

### Mode C — Serverless Cloud GPU Mode (Modal + Cloudflare R2)

Offloads COLMAP + `splatfacto`/`gsplat` + `.spz` compression to an on-demand Modal GPU container (`L4` default, switchable to `A10G` or `T4`) that scales to zero (`min_containers=0`, `scaledown_window=60`, `timeout=900`). See [backend/README_MODAL.md](backend/README_MODAL.md) for the full deployment walkthrough.

> [!IMPORTANT]
> **Security Boundary:** Keep `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and `CALLBACK_SECRET` strictly inside `backend/.env` / server environment variables and `modal.Secret.from_name("walkthrough-secrets")`. Never expose them to `mobile-app/`.

1. **Authenticate Modal & create `walkthrough-secrets`:**
   ```bash
   cd backend
   pip install -r requirements.txt
   modal token new

   modal secret create walkthrough-secrets \
     CALLBACK_SECRET="replace-with-strong-random-secret" \
     S3_BUCKET="your-r2-bucket" \
     S3_ENDPOINT_URL="https://<account-id>.r2.cloudflarestorage.com" \
     S3_REGION="auto" \
     S3_ACCESS_KEY_ID="your-r2-access-key-id" \
     S3_SECRET_ACCESS_KEY="your-r2-secret-access-key"
   ```
2. **Deploy and smoke-test the GPU container** (verifies CUDA + `gsplat` import without running training):
   ```bash
   modal deploy modal_worker.py
   modal run modal_worker.py::smoke_test
   ```
3. **Expose a public HTTPS callback URL** (required so Modal's cloud container can `POST` progress back to FastAPI; in production use your API domain, or locally run a Cloudflare Tunnel):
   ```bash
   cloudflared tunnel --url http://127.0.0.1:8000
   ```
4. **Configure [backend/.env.example](backend/.env.example) → `backend/.env` and start FastAPI:**
   ```bash
   cp .env.example .env
   # Set RECONSTRUCTION_BACKEND=modal, CALLBACK_BASE_URL, CALLBACK_SECRET, and S3_* values
   uvicorn app.main:app --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips="*"
   ```
5. **Verify via `GET /api/health`:** Confirm `"reconstruction_backend": "modal"`, `"modal_configured": true`, and `"storage_backend": "s3"`.

---

### Mode D — Local CUDA GPU Mode (Nerfstudio + COLMAP)

If you are running on a local Linux/WSL2 or CUDA-configured workstation with **PyTorch CUDA**, **COLMAP**, **Nerfstudio (`ns-process-data`, `ns-train`, `ns-export`)**, **`gsplat`**, **`ffmpeg`**, and **`spz-convert`** on `PATH`:

```bash
cd backend
RECONSTRUCTION_BACKEND=local \
  uvicorn app.main:app --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips="*"
```

> [!WARNING]
> On Windows, compiling `gsplat` and `spz-convert` locally requires the NVIDIA CUDA Toolkit (`nvcc`) and Visual Studio C++ Build Tools (`cl.exe`), plus a Windows CUDA COLMAP build. For zero-compile GPU setup on Windows, use **Mode C (Modal)** or run **Mode D** inside **WSL2 Ubuntu**.

---

### Running Tests

```bash
cd backend
# macOS / Linux:
.venv/bin/python -m pytest -v

# Windows (PowerShell):
.\.venv\Scripts\python.exe -m pytest -v
```

Covers API diagnostics, CORS, keyframe/video validation, OpenCV blur filtering, byte-range streaming, panorama stitching, Modal dispatch, authenticated callbacks, stale-job recovery, and SPZ v2 binary compression (`21` tests).

---

### Building for Android & iOS (Capacitor 9)

```bash
cd mobile-app
npm install
npm run build
npx cap sync

# Optional: regenerate native launcher icons & splash screens
npm run generate:icons

# Open native IDEs
npx cap open android
npx cap open ios
```

For physical mobile devices on the same LAN, open **Import Media → Engine & Server Settings** and enter your backend's HTTPS tunnel URL (for browser/PWA) or LAN/HTTPS URL (for native Capacitor builds).

---

## Backend API Reference

| Method | Path | Purpose |
| :--- | :--- | :--- |
| 🟦 `GET` | `/api/health` | Reports `reconstruction_backend`, `modal_configured`, `ffmpeg_available`, `storage_backend`, `storage_status`, `cuda_available`, `disk_free_bytes`, and `mock_enabled`. |
| 🟩 `POST` | `/api/reconstruct` | Accepts multipart `video` (`.mp4`/`.mov`) or `keyframes` (`3–60` images), `backend`, `fps` (`1` or `2`), `quality`, and optional `lat`/`lng`. Returns `202` immediately with `job_id`, `call_id`, and `status: "queued"`. |
| 🟦 `GET` | `/api/jobs/{job_id}` | Polled by the frontend; performs non-blocking stale-job safety checks on Modal `FunctionCall.from_id(call_id)` if callbacks stop arriving. |
| 🟦 `GET` | `/api/jobs` | Lists up to 200 most recent reconstruction jobs. |
| 🟪 `POST` | `/api/internal/jobs/{job_id}/callback` | Internal authenticated webhook (`Authorization: Bearer $CALLBACK_SECRET`) used by Modal to report stage updates, `output_url`, `frame_count`, `splat_count`, and errors. |
| 🟨 `GET` / `POST` / `DELETE` | `/api/scenes` & `/api/scenes/{scene_id}` | Persistent CRUD for `splat`, `branching`, and `panorama` scene graphs. |
| 🟩 `POST` | `/api/panorama/stitch` | Accepts `16–48` guided keyframes (+ optional `keyframe_angles`), stitches an equirectangular `2048×1024` JPEG via OpenCV, and creates a `panorama` scene. |
| 🟧 `POST` | `/api/scenes/{scene_id}/media` | Uploads scene media (`.mp4`, `.mov`, `.webm`, images, `.spz`, `.ksplat`, `.splat`, `.ply`) to storage. |
| 🟧 `GET` | `/api/media/{scene_id}/{filename}` | Byte-range (`Accept-Ranges: bytes`, `206 Partial Content`) streaming backed by local storage or Cloudflare R2 / S3. |

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `RECONSTRUCTION_BACKEND` | `local` | Worker dispatch target: `modal`, `local`, or `mock`. |
| `MODAL_GPU_TYPE` | `L4` | Modal GPU tier used by `backend/modal_worker.py` at deploy time (`L4`, `A10G`, `T4`). |
| `MODAL_TOKEN_ID` / `MODAL_TOKEN_SECRET` | `""` | Modal API credentials (or use `~/.modal.toml` via `modal token new`). Server-only. |
| `CALLBACK_BASE_URL` | `""` | Public HTTPS origin of the FastAPI server so Modal can deliver callbacks. |
| `CALLBACK_SECRET` | `""` | Shared Bearer secret checked with `hmac.compare_digest` on callbacks (also set in Modal secret `walkthrough-secrets`). |
| `MODAL_STALE_CHECK_SECONDS` | `120` | Seconds without a callback before `GET /api/jobs/{job_id}` checks Modal `FunctionCall.from_id`. |
| `MODAL_JOB_MAX_AGE_SECONDS` | `1200` | Maximum job age before a stalled Modal job is failed. |
| `S3_BUCKET` / `S3_ENDPOINT_URL` / `S3_REGION` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | `""` (`auto`) | S3-compatible / Cloudflare R2 credentials (required for `modal` mode). |
| `S3_PUBLIC_URL` | `""` | Optional public CDN/bucket base URL for `.spz` output (defaults to FastAPI `/api/media/{job_id}/...` range proxy). |
| `DATABASE_URL` | `sqlite:///.../walkthrough.sqlite3` | SQLite path or `postgresql://...` (`psycopg`). |
| `MAX_UPLOAD_BYTES` | `262144000` (`250 MB`) | Maximum multipart upload size. |
| `APP_ENV` / `WALKTHROUGH_MOCK` | `production` / `false` | Mock worker is rejected unless `APP_ENV` is `development` or `test` with `WALKTHROUGH_MOCK=1` (or `RECONSTRUCTION_BACKEND=mock`). |

---

## Project Structure

```text
Walkthrough-Studio/
├── README.md
├── mobile-app/
│   ├── capacitor.config.ts               # Capacitor 9 Android & iOS config
│   ├── package.json
│   ├── vite.config.ts                    # HTTPS dev server & /api proxy
│   ├── android/ & ios/                   # Native Capacitor projects
│   ├── public/demo/                      # Preloaded courtyard.splat, branching/*.mp4, 360/*.mp4
│   └── src/
│       ├── App.tsx                       # Tab navigation & 1.1s job polling loop
│       ├── components/
│       │   ├── SplatViewer.tsx           # 3D Gaussian Splatting viewport & export tools
│       │   ├── BranchingVideoWalkthrough.tsx
│       │   ├── Video360Viewer.tsx
│       │   ├── GuidedCapture.tsx         # Orientation-stabilized splat & 360° keyframe capture
│       │   ├── CaptureFabModal.tsx       # Upload / record / server connection settings
│       │   └── BottomNav.tsx
│       ├── data/                         # branchingGraph.json & scenes360.json
│       ├── services/
│       │   ├── nativeBridge.ts           # Capacitor 9 plugins + offline cache + web fallbacks
│       │   └── reconstructionApi.ts      # FastAPI client & offline preview fallback
│       └── types/walkthrough.ts
└── backend/
    ├── .env.example                      # Template for Modal, R2, and callback env vars
    ├── README_MODAL.md                   # Modal secret, deploy, and smoke-test guide
    ├── modal_worker.py                   # Modal App ('walkthrough-studio-gpu') & GPU pipeline
    ├── requirements.txt
    ├── pyproject.toml
    ├── app/
    │   ├── main.py                       # FastAPI routes, callbacks, byte-range streaming & health
    │   ├── config.py                     # .env loader, backend switches & Modal config checks
    │   ├── models.py                     # Pydantic schemas for jobs, callbacks & scenes
    │   └── services/
    │       ├── database.py               # SQLAlchemy models & auto-migration
    │       ├── job_manager.py            # Async job persistence, Modal stale-job check & scenes
    │       ├── pipeline.py               # Local GPU pipeline boundary
    │       ├── storage.py                # Local disk or S3/R2 storage + presigned URLs
    │       ├── panorama_stitcher.py      # OpenCV 360° equirectangular stitcher
    │       ├── ffmpeg_extractor.py       # 2 FPS extraction & Laplacian variance blur filter
    │       └── workers/
    │           ├── base.py
    │           ├── nerfstudio.py         # Local COLMAP + splatfacto + SPZ worker
    │           └── mock.py               # Local demo .splat generator
    └── tests/
        ├── test_api.py
        └── test_modal.py
```
