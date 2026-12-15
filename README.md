# Walkthrough Mobile

Cross-platform mobile application (**Android & iOS**) for capturing, reconstructing, and exploring spatial walkthroughs across three interactive modes, built with **React + TypeScript + Vite + Tailwind CSS + Capacitor 9** and a **Python FastAPI** 3D reconstruction backend.

---

## Features & Walkthrough Modes

### 1. 3D Scene Reconstruction (`SplatViewer.tsx`)
- **Mobile Gaussian Splatting Viewer** powered by `@mkkellogg/gaussian-splats-3d` with mobile performance tuning (`Eco` / `HD` toggle capping device pixel ratio, `halfPrecisionCovariancesOnGPU`, `sphericalHarmonicsDegree: 0`, and `sharedMemoryForWorkers: false` for Capacitor WebView compatibility).
- **Touch & Motion Controls:** Virtual bottom-left thumbstick for walking forward/backward and strafing, touch drag-to-look, pinch-to-zoom, optional Gyroscope look (`DeviceOrientationEvent`), and a **Reset** camera button.
- **Instant Demo Mode:** Preloads `/demo/courtyard.splat` immediately on launch.
- **Video → 3D Pipeline:** Upload a recorded or gallery video via the FAB (`CaptureFabModal.tsx`) to `POST /api/reconstruct` and poll `GET /api/jobs/{job_id}` (with automatic local preview simulation when the backend is offline).

### 2. Interactive / Branching Video Walkthrough (`BranchingVideoWalkthrough.tsx`)
- **Full-Screen Video Player** (`playsInline`, mute toggle) with touch drag-to-pan, pinch-to-zoom, and optional gyroscope tilt look.
- **Collapsible Minimap:** Switch between a **2D SVG Floorplan** and **GPS Path** view with a live dot synced to `video.currentTime` and clickable nodes.
- **Thumb Navigation & Haptics:** Press-and-hold **Hold: Walk Fwd** / **Hold: Step Back** controls, subtle `@capacitor/haptics` pulses at intersection timestamps defined in `src/data/branchingGraph.json`, and large thumb-friendly directional pills for seamless clip switching.

### 3. True 360° Video Walkthrough (`Video360Viewer.tsx`)
- **Photo Sphere Viewer 5** (`@photo-sphere-viewer/core`) configured with:
  - `@photo-sphere-viewer/equirectangular-video-adapter` + `@photo-sphere-viewer/video-plugin`
  - `@photo-sphere-viewer/gyroscope-plugin` (with iOS motion permission prompt)
  - `@photo-sphere-viewer/markers-plugin` for timestamp-synced info cards and scene-jump arrows defined in `src/data/scenes360.json`
- **Mobile Overlay:** Play/pause, timeline scrubber, gyroscope toggle, mute toggle, and a horizontal swipeable scene selector.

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
│       ├── services/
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
    │   ├── main.py                      # FastAPI endpoints & /artifacts static mount
    │   ├── config.py
    │   ├── models.py
    │   └── services/
    │       ├── ffmpeg_extractor.py      # ffmpeg keyframe extraction
    │       ├── job_manager.py           # Async job queue & artifact manager
    │       └── workers/
    │           ├── base.py              # Pluggable worker interface
    │           ├── nerfstudio.py        # Nerfstudio (splatfacto) CLI worker
    │           ├── luma.py              # Luma AI Capture API adapter
    │           ├── polycam.py           # Polycam API adapter
    │           └── mock.py              # Local .splat generator for GPU-free dev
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
Open the Vite URL (for example `http://localhost:5173`) in your browser or mobile device on the same LAN (`vite --host` is enabled in `vite.config.ts`). All three tabs work immediately using the bundled demo media in `public/demo/`.

### 2. Run the FastAPI Reconstruction Backend (Optional for Local Demo, Required for Live Uploads)
Requires `ffmpeg` on your `PATH` (for frame extraction).
```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```
Vite proxies `/api/*` and `/artifacts/*` to `http://127.0.0.1:8000` automatically during `npm run dev`. For native device builds pointing to a remote or LAN server, set `VITE_API_BASE_URL=http://<YOUR_LAN_IP>:8000` before building.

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
