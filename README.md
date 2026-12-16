# Walkthrough Mobile

Cross-platform mobile application (**Android & iOS**) for capturing, reconstructing, and exploring spatial walkthroughs across three interactive modes, built with **React + TypeScript + Vite + Tailwind CSS + Capacitor 9** and a **Python FastAPI** 3D reconstruction backend.

---

## Features & Walkthrough Modes

### 1. 3D Scene Reconstruction (`SplatViewer.tsx`)
- **Mobile Gaussian Splatting Viewer** powered by `@mkkellogg/gaussian-splats-3d` with mobile performance tuning (`Eco` / `HD` toggle capping device pixel ratio, `halfPrecisionCovariancesOnGPU`, `sphericalHarmonicsDegree: 0`, and `sharedMemoryForWorkers: false` for Capacitor WebView compatibility).
- **Touch & Motion Controls:** Virtual bottom-left thumbstick for walking forward/backward and strafing, touch drag-to-look, pinch-to-zoom, optional Gyroscope look (`DeviceOrientationEvent`), and a **Reset** camera button.
- **Instant Demo Mode:** Preloads `/demo/courtyard.splat` immediately on launch.
- **Video → 3D Pipeline:** Upload a video or Guided Capture keyframes to `POST /api/reconstruct`; jobs persist in SQLite/PostgreSQL and report filtering, camera alignment, splat training, compression, and ready/failure stages.
- **Focus Capture:** Guided 3D Splat Room records up to 60 blur-gated 1080p keyframes while walking the perimeter; 30 frames unlock reconstruction.

### 2. Interactive / Branching Video Walkthrough (`BranchingVideoWalkthrough.tsx`)
- **Full-Screen Video Player** (`playsInline`, mute toggle) with touch drag-to-pan, pinch-to-zoom, and optional gyroscope tilt look.
- **Collapsible Minimap:** Switch between a **2D SVG Floorplan** and **GPS Path** view with a live dot synced to `video.currentTime` and clickable nodes.
- **Thumb Navigation & Haptics:** Press-and-hold **Hold: Walk Fwd** / **Hold: Step Back** controls, subtle `@capacitor/haptics` pulses at intersection timestamps defined in `src/data/branchingGraph.json`, and large thumb-friendly directional pills for seamless clip switching.

### 3. True 360° Video Walkthrough (`Video360Viewer.tsx`)
- **Photo Sphere Viewer 5** (`@photo-sphere-viewer/core`) configured with:
  - `@photo-sphere-viewer/equirectangular-video-adapter` + `@photo-sphere-viewer/video-plugin` for clips, and the core equirectangular adapter for still panoramas
  - `@photo-sphere-viewer/gyroscope-plugin` (with iOS motion permission prompt)
  - `@photo-sphere-viewer/markers-plugin` for timestamp-synced info cards and scene-jump arrows defined in `src/data/scenes360.json`
- **Mobile Overlay:** Play/pause, timeline scrubber, gyroscope toggle, mute toggle, and a horizontal swipeable scene selector.
- **Guided Panorama Capture:** Three relative-orientation sweep rings, 16 stable keyframes per ring, and `POST /api/panorama/stitch` to persist and display a stitched equirectangular still.

### Native Capacitor 9 Plugins (`src/services/nativeBridge.ts`)
- `@capacitor/camera` (`recordVideo` & `chooseFromGallery` with browser file-input fallback)
- `@capacitor/geolocation` (tags imported/recorded clips with GPS coordinates)
- `@capacitor/filesystem` (caches `.splat` and `.mp4` assets under `Directory.Cache` for offline playback)
- `@capacitor/haptics` (tactile feedback on tab switches, thumbstick grip, and intersections)

---

## Project Structure

```text
Walkthrough-Studio/
├── README.md
├── mobile-app/
│   ├── capacitor.config.ts
│   ├── package.json
│   ├── vite.config.ts
│   ├── android/                         # Capacitor Android native project
│   ├── ios/                             # Capacitor iOS native project (SPM)
│   ├── public/demo/
│   │   ├── courtyard.splat              # Preloaded 3D Gaussian Splat demo scene
│   │   ├── branching/*.mp4              # Sample forward-facing walkthrough clips
│   │   └── 360/*.mp4                    # Sample 2:1 equirectangular 360° clips
│   └── src/
│       ├── App.tsx
│       ├── index.css                    # Tailwind CSS + env(safe-area-inset-*) rules
│       ├── data/
│       │   ├── branchingGraph.json      # Nodes, edges, floorplan & GPS tracks
│       │   └── scenes360.json           # 360° scenes & timestamp-synced hotspots
│   ├── services/
│       │   ├── nativeBridge.ts          # Capacitor 9 plugin wrappers + web fallbacks
│       │   └── reconstructionApi.ts     # FastAPI client + offline simulation fallback
│       └── components/
│           ├── BottomNav.tsx
│           ├── CaptureFabModal.tsx
│           ├── SplatViewer.tsx
│           ├── BranchingVideoWalkthrough.tsx
│           └── Video360Viewer.tsx
└── backend/
    ├── requirements.txt
    ├── pyproject.toml
    ├── app/
    │   ├── main.py                      # FastAPI jobs, scenes, uploads, media ranges & health
    │   ├── config.py
    │   ├── models.py
    │   └── services/
    │       ├── database.py              # Persistent SQLAlchemy job and scene records
    │       ├── job_manager.py           # Persistent reconstruction queue
    │       ├── pipeline.py              # Deployable GPU pipeline boundary
    │       ├── storage.py               # Local or S3-compatible media storage
    │       ├── panorama_stitcher.py     # OpenCV guided-keyframe panorama stitching
    │       ├── ffmpeg_extractor.py      # 2 FPS extraction and OpenCV blur filtering
    │       └── workers/
    │           ├── base.py              # Pluggable worker interface
    │           ├── nerfstudio.py        # COLMAP sequential + splatfacto/gsplat + SPZ export
    │           └── mock.py              # Explicit local-only worker
    └── tests/
        └── test_api.py
```

---

## Quick Start (Browser Preview)

### 1. Run the Mobile Web App
```bash
cd mobile-app
npm install
npm run dev
```
Open the HTTPS Vite URL (for example `https://localhost:5173`) in your browser or mobile device on the same LAN (`vite --host` and a development certificate are enabled). Accept the browser's development-certificate warning when prompted. All three tabs work immediately using the bundled demo media in `public/demo/`.

### 2. Run the FastAPI Reconstruction Backend (Optional for Local Demo, Required for Live Uploads)
Video reconstruction requires `ffmpeg`; GPU reconstruction also requires Nerfstudio/COLMAP, CUDA-enabled PyTorch, and the `spz-convert` executable. Keyframe uploads skip ffmpeg extraction. The mock worker is opt-in and only enabled outside production with `APP_ENV=development` and `WALKTHROUGH_MOCK=1`.
```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips="*"
```
For a CPU-only local preview, set `APP_ENV=development` and `WALKTHROUGH_MOCK=1` before starting the server; the API rejects mock jobs in production.
Vite listens on all network interfaces and proxies `/api/*`, `/media/*`, and `/artifacts/*` to `http://127.0.0.1:8000` automatically during `npm run dev`. The mobile browser uses this same-origin proxy by default. If port 8000 is occupied, start FastAPI on 8001 and set `API_PROXY_TARGET=http://127.0.0.1:8001` before starting Vite. For an HTTPS browser page, leave Backend URL blank to use the Vite proxy or enter an HTTPS tunnel URL; direct HTTP URLs are blocked as mixed content. Native Android builds may use the laptop's LAN URL (for example `http://192.168.1.100:8001`). The settings panel's **Test Connection** reports latency, GPU status, and connection failures. The URL is saved in local storage; `VITE_API_BASE_URL` can also provide a build-time default.

On Windows, if port 8000 is free, run `python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips="*"`. For a temporary HTTPS tunnel to a backend on port 8001, run `cloudflared tunnel --url http://127.0.0.1:8001` or `ngrok http 8001`; use the resulting `https://` URL in Backend URL. A public tunnel exposes this unauthenticated development API to the internet, so use it only temporarily and avoid uploading sensitive media.

The API persists jobs and scenes using `DATABASE_URL` (SQLite by default; `postgresql://...` uses psycopg). Media is stored under `backend/storage/` by default; set `S3_BUCKET`, `S3_ENDPOINT_URL`, `S3_REGION`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY` to use an S3-compatible service such as Cloudflare R2. CORS allows all origins without credentials to support LAN and Capacitor clients. Uploads are limited to 250 MB by default (`MAX_UPLOAD_BYTES`).

Available endpoints include `GET /api/health`, `GET /api/jobs/{job_id}`, `POST /api/panorama/stitch` (16–48 guided keyframes), scene graph CRUD at `/api/scenes`, and byte-range-enabled media at `/api/media/{scene_id}/{filename}`. Scene media can be uploaded with `POST /api/scenes/{scene_id}/media`.

Run backend tests:
```bash
cd backend
.venv/bin/python -m pytest tests/test_api.py -v
```

---

## Build & Run on Physical Devices (Android & iOS)

From the `mobile-app/` directory:

```bash
cd mobile-app
npm run build
npx cap sync
```

### Generate Native App Icons and Splash Screens

The source launcher artwork is `mobile-app/resources/icon.svg` and `mobile-app/resources/icon.png` (1024×1024), with a matching browser icon at `mobile-app/public/favicon.svg`. After installing dependencies, generate the Android, iOS, and PWA icon/splash assets with:

```bash
cd mobile-app
npm run generate:icons
```

### Android (Android Studio)
```bash
npx cap open android
```
Then wait for Gradle sync in Android Studio, select your connected Android device or emulator, and press **Run**.

### iOS (Xcode on macOS)
```bash
npx cap open ios
```
In Xcode, select your Apple Developer Team under **Signing & Capabilities**, choose your connected iPhone/iPad (recommended for Camera, GPS, Haptics, and Gyroscope) or iOS Simulator, and press **Run**.
