import React, { useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import * as GaussianSplats3D from '@mkkellogg/gaussian-splats-3d';
import * as THREE from 'three';
import {
  Check,
  Box,
  Compass,
  Copy,
  Cpu,
  Download,
  FileCode2,
  Gamepad2,
  Loader2,
  Plus,
  RotateCcw,
  Settings,
  X,
} from 'lucide-react';
import type { ReconstructionJob, SplatSceneItem } from '../types/walkthrough';
import {
  cacheAssetOffline,
  requestGyroscopePermission,
  triggerHaptic,
} from '../services/nativeBridge';

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      resolve(result.split(',')[1] ?? '');
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

interface SplatViewerProps {
  scene: SplatSceneItem;
  activeJob: ReconstructionJob | null;
  isSimulatedJob: boolean;
  onOpenCaptureForSplat: () => void;
  onLoadDemoScene: () => void;
}

type CameraPreset = 'eye' | 'orbit' | 'overview';

const CAMERA_PRESETS: Array<{
  id: CameraPreset;
  label: string;
  position: [number, number, number];
  lookAt: [number, number, number];
}> = [
  { id: 'eye', label: 'Eye Level', position: [0, 1.6, 4.2], lookAt: [0, 1.5, 0] },
  { id: 'orbit', label: 'Orbit', position: [4.1, 2.4, 4.1], lookAt: [0, 1.3, 0] },
  { id: 'overview', label: 'Overview', position: [0, 5.2, 8.2], lookAt: [0, 1.0, 0] },
];

export const SplatViewer: React.FC<SplatViewerProps> = ({
  scene,
  activeJob,
  isSimulatedJob,
  onOpenCaptureForSplat,
  onLoadDemoScene,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<GaussianSplats3D.Viewer | null>(null);
  const viewerLifecycleRef = useRef<Promise<void>>(Promise.resolve());
  const cameraAnimationRef = useRef<number | null>(null);
  const stickRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const stickVecRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const gyroRef = useRef<{
    enabled: boolean;
    lastBeta: number | null;
    lastGamma: number | null;
  }>({ enabled: false, lastBeta: null, lastGamma: null });

  const [stickOffset, setStickOffset] = useState<{ x: number; y: number }>({
    x: 0,
    y: 0,
  });
  const [lowBudgetMode, setLowBudgetMode] = useState<boolean>(
    () => typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
  );
  const [gyroEnabled, setGyroEnabled] = useState<boolean>(false);
  const [loadProgress, setLoadProgress] = useState<number>(0);
  const [isLoaded, setIsLoaded] = useState<boolean>(false);
  const [splatCount, setSplatCount] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState<boolean>(false);
  const [exportBusy, setExportBusy] = useState<boolean>(false);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [embedCopied, setEmbedCopied] = useState<boolean>(false);
  const [localAsset, setLocalAsset] = useState<{
    file: File;
    url: string;
    scene: SplatSceneItem;
  } | null>(null);
  const [retryAttempt, setRetryAttempt] = useState<number>(0);
  const [hasInteracted, setHasInteracted] = useState<boolean>(false);
  const [showHint, setShowHint] = useState<boolean>(true);
  const [isTouchDevice, setIsTouchDevice] = useState<boolean>(false);
  const [desktopStickVisible, setDesktopStickVisible] = useState<boolean>(false);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('eye');
  const [sceneInspectorOpen, setSceneInspectorOpen] = useState<boolean>(false);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [processingMinimized, setProcessingMinimized] = useState<boolean>(false);
  const activeScene = localAsset?.scene ?? scene;

  useEffect(() => {
    const pointerQuery = window.matchMedia('(pointer: coarse)');
    const updatePointerMode = () => setIsTouchDevice(pointerQuery.matches);
    updatePointerMode();
    pointerQuery.addEventListener('change', updatePointerMode);
    return () => pointerQuery.removeEventListener('change', updatePointerMode);
  }, []);

  useEffect(() => {
    if (!hasInteracted) return;
    const timeout = window.setTimeout(() => setShowHint(false), 4000);
    return () => window.clearTimeout(timeout);
  }, [hasInteracted]);

  useEffect(() => {
    setCameraPreset('eye');
    setShowHint(true);
    setHasInteracted(false);
  }, [activeScene.id]);

  // Serialize async disposal and creation so StrictMode never overlaps WebGL contexts.
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let cancelled = false;
    let viewer: GaussianSplats3D.Viewer | null = null;
    setIsLoaded(false);
    setLoadProgress(0);
    setErrorMsg(null);

    const loadScene = async () => {
      try {
        await viewerLifecycleRef.current;
        if (cancelled) return;

        viewer = new GaussianSplats3D.Viewer({
          rootElement: container,
          cameraUp: [0, 1, 0],
          initialCameraPosition: activeScene.initialCameraPosition,
          initialCameraLookAt: activeScene.initialCameraLookAt,
          ignoreDevicePixelRatio: lowBudgetMode,
          halfPrecisionCovariancesOnGPU: lowBudgetMode,
          sharedMemoryForWorkers: false,
          gpuAcceleratedSort: false,
          integerBasedSort: true,
          sphericalHarmonicsDegree: lowBudgetMode ? 0 : 2,
          antialiased: !lowBudgetMode,
        });
        viewer.renderer.setClearColor(0x0f172a, 1);
        viewerRef.current = viewer;

        // Cache remote/demo splat locally for offline mobile playback
        const { playableUrl } = await cacheAssetOffline(
          activeScene.url,
          `${activeScene.id}.${(localAsset?.file.name ?? activeScene.url).split(/[?#]/)[0].split('.').pop() || 'splat'}`,
          localAsset?.file
        );
        if (cancelled) return;

        const extension = (localAsset?.file.name ?? activeScene.url).split(/[?#]/)[0].split('.').pop()?.toLowerCase();
        const format = extension === 'ply'
          ? GaussianSplats3D.SceneFormat.Ply
          : extension === 'ksplat'
            ? GaussianSplats3D.SceneFormat.KSplat
            : extension === 'spz'
              ? GaussianSplats3D.SceneFormat.Spz
              : GaussianSplats3D.SceneFormat.Splat;

        await viewer.addSplatScene(playableUrl, {
          splatAlphaRemovalThreshold: lowBudgetMode ? 18 : 5,
          showLoadingUI: false,
          progressiveLoad: false,
          format,
          sphericalHarmonicsDegree: lowBudgetMode ? 0 : 2,
          onProgress: (percentComplete) => {
            if (!cancelled) {
              setLoadProgress(Math.round(percentComplete));
            }
          },
        });

        if (cancelled) return;
        viewer.splatMesh?.setSplatScale(lowBudgetMode ? 0.28 : 0.18);
        const finalPosition = new THREE.Vector3(...activeScene.initialCameraPosition);
        const finalTarget = new THREE.Vector3(...activeScene.initialCameraLookAt);
        const flyInStart = finalPosition.clone().add(new THREE.Vector3(0, 0.65, 2.4));
        viewer.camera.position.copy(flyInStart);
        viewer.controls.target.copy(finalTarget);
        viewer.controls.update();
        viewer.start();
        const flyStartTime = performance.now();
        const animateFlyIn = (now: number) => {
          if (cancelled || !viewer) return;
          const progress = Math.min(1, (now - flyStartTime) / 850);
          const eased = 1 - Math.pow(1 - progress, 3);
          viewer.camera.position.lerpVectors(flyInStart, finalPosition, eased);
          viewer.controls.target.copy(finalTarget);
          viewer.controls.update();
          if (progress < 1) {
            cameraAnimationRef.current = window.requestAnimationFrame(animateFlyIn);
          } else {
            cameraAnimationRef.current = null;
          }
        };
        cameraAnimationRef.current = window.requestAnimationFrame(animateFlyIn);
        setSplatCount(viewer.splatMesh?.getSplatCount?.() ?? 0);
        setIsLoaded(true);
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(
            err instanceof Error ? err.message : 'Unable to load 3D Gaussian Splat.'
          );
        }
      }
    };

    void loadScene();

    return () => {
      cancelled = true;
      if (cameraAnimationRef.current !== null) {
        window.cancelAnimationFrame(cameraAnimationRef.current);
        cameraAnimationRef.current = null;
      }
      if (viewer) {
        if (viewerRef.current === viewer) viewerRef.current = null;
        viewerLifecycleRef.current = viewer.dispose()
          .catch(() => undefined)
          .then(() => container.replaceChildren());
      }
    };
  }, [activeScene.id, activeScene.url, activeScene.initialCameraPosition, activeScene.initialCameraLookAt, lowBudgetMode, localAsset?.file, retryAttempt]);

  useEffect(() => {
    const objectUrl = localAsset?.url;
    return () => {
      if (objectUrl) {
        void viewerLifecycleRef.current.then(() => URL.revokeObjectURL(objectUrl));
      }
    };
  }, [localAsset?.url]);

  const handleLocalFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    const extension = file.name.toLowerCase().split('.').pop();
    if (!extension || !['splat', 'ply', 'ksplat', 'spz'].includes(extension)) {
      setErrorMsg('Unsupported file type. Choose a .splat, .ply, .ksplat, or .spz file.');
      return;
    }
    setErrorMsg(null);
    const url = URL.createObjectURL(file);
    setLocalAsset({
      file,
      url,
      scene: {
        ...scene,
        id: `local-${Date.now()}`,
        title: file.name,
        subtitle: 'Imported 3D Gaussian Splat',
        url,
      },
    });
  };

  useEffect(() => {
    setLocalAsset(null);
  }, [scene.id, scene.url]);

  const getCurrentAsset = async () => {
    const response = await fetch(activeScene.url);
    if (!response.ok) throw new Error(`Could not read ${activeScene.title}.`);
    return response.blob();
  };

  const saveBlob = async (blob: Blob, filename: string) => {
    if (Capacitor.isNativePlatform()) {
      await Filesystem.writeFile({
        path: filename,
        data: await blobToBase64(blob),
        directory: Directory.Documents,
        recursive: true,
      });
      setExportMessage(`Saved ${filename} to Documents.`);
      return;
    }
    downloadBlob(blob, filename);
    setExportMessage(`Downloaded ${filename}.`);
  };

  const handleDownloadAsset = async () => {
    setExportBusy(true);
    setExportMessage(null);
    try {
      const blob = localAsset?.file ?? await getCurrentAsset();
      const filename = localAsset?.file.name ?? activeScene.url.split('/').pop()?.split(/[?#]/)[0] ?? 'walkthrough-scene.splat';
      await saveBlob(blob, filename);
    } catch (err) {
      setExportMessage(err instanceof Error ? err.message : 'Could not export this scene.');
    } finally {
      setExportBusy(false);
    }
  };

  const handleExportWebsite = async () => {
    setExportBusy(true);
    setExportMessage(null);
    try {
      const blob = localAsset?.file ?? await getCurrentAsset();
      const base64 = await blobToBase64(blob);
      const extension = (localAsset?.file.name ?? activeScene.url).split(/[?#]/)[0].split('.').pop()?.toLowerCase() ?? 'splat';
      const mimeType = extension === 'ply' ? 'application/octet-stream' : 'application/octet-stream';
      const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#09090b"><title>Walkthrough 3D Viewer</title>
<style>*{box-sizing:border-box}html,body,#viewer{width:100%;height:100%;margin:0;overflow:hidden;background:#09090b;color:#f4f4f5;font:14px Inter,system-ui,sans-serif}#viewer canvas{display:block;width:100%;height:100%}.toolbar{position:fixed;z-index:2;top:max(14px,env(safe-area-inset-top));right:max(14px,env(safe-area-inset-right));display:flex;gap:8px;padding:8px;border:1px solid #ffffff14;border-radius:12px;background:rgba(17,17,19,.94);backdrop-filter:blur(12px)}button{border:1px solid #ffffff14;border-radius:8px;padding:9px 12px;background:#18181b;color:#e4e4e7;font:inherit;cursor:pointer}button:active{transform:scale(.98)}#status{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);padding:14px 18px;border:1px solid #ffffff14;border-radius:10px;background:rgba(17,17,19,.96)}#progress{width:220px;height:5px;margin-top:10px;overflow:hidden;border-radius:5px;background:#ffffff20}#bar{height:100%;width:0;background:#d4d4d8;transition:width .2s}</style></head>
<body><div id="viewer"></div><div class="toolbar"><button id="reset">Reset view</button><button id="fullscreen">Fullscreen</button></div><div id="status">Loading 3D scene<div id="progress"><div id="bar"></div></div></div>
<script type="module">
import * as GaussianSplats3D from 'https://esm.sh/@mkkellogg/gaussian-splats-3d@0.4.7?bundle';
const source='data:${mimeType};base64,${base64}';
const extension=${JSON.stringify(extension)};
const format=extension==='ply'?GaussianSplats3D.SceneFormat.Ply:extension==='ksplat'?GaussianSplats3D.SceneFormat.KSplat:extension==='spz'?GaussianSplats3D.SceneFormat.Spz:GaussianSplats3D.SceneFormat.Splat;
const status=document.querySelector('#status'),bar=document.querySelector('#bar');
try{const viewer=new GaussianSplats3D.Viewer({rootElement:document.querySelector('#viewer'),cameraUp:[0,1,0],initialCameraPosition:[0,2.3,5.6],initialCameraLookAt:[0,1,0],sharedMemoryForWorkers:false,gpuAcceleratedSort:false,antialiased:true});await viewer.addSplatScene(source,{format,showLoadingUI:false,progressiveLoad:true,onProgress:(value)=>bar.style.width=value+'%'});viewer.start();status.remove();document.querySelector('#reset').onclick=()=>viewer.controls.reset();document.querySelector('#fullscreen').onclick=()=>document.documentElement.requestFullscreen?.()}catch(error){status.textContent='Unable to load scene: '+error.message}
</script></body></html>`;
      await saveBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), 'walkthrough-3d.html');
    } catch (err) {
      setExportMessage(err instanceof Error ? err.message : 'Could not export the website viewer.');
    } finally {
      setExportBusy(false);
    }
  };

  const handleCopyEmbed = async () => {
    try {
      await navigator.clipboard.writeText('<iframe src="walkthrough-3d.html" title="3D walkthrough" width="100%" height="600" loading="lazy" allowfullscreen></iframe>');
      setEmbedCopied(true);
      window.setTimeout(() => setEmbedCopied(false), 1800);
    } catch {
      setExportMessage('Clipboard access is unavailable in this browser.');
    }
  };

  // Virtual thumbstick walk loop (forward/backward/strafe)
  useEffect(() => {
    let rafId = 0;
    const forward = new THREE.Vector3();
    const right = new THREE.Vector3();
    const move = new THREE.Vector3();

    const step = () => {
      const viewer = viewerRef.current;
      const { x, y } = stickVecRef.current;
      if (viewer && viewer.camera && viewer.controls && (Math.abs(x) > 0.04 || Math.abs(y) > 0.04)) {
        viewer.camera.getWorldDirection(forward);
        forward.y = 0;
        if (forward.lengthSq() > 1e-6) {
          forward.normalize();
        }
        right.crossVectors(forward, viewer.camera.up).normalize();

        const speed = 0.055;
        move.set(0, 0, 0);
        move.addScaledVector(forward, -y * speed);
        move.addScaledVector(right, x * speed);

        viewer.camera.position.add(move);
        viewer.controls.target.add(move);
        viewer.controls.update();
      }
      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  // Optional DeviceOrientation (Gyroscope) look control
  useEffect(() => {
    gyroRef.current.enabled = gyroEnabled;
    gyroRef.current.lastBeta = null;
    gyroRef.current.lastGamma = null;

    if (!gyroEnabled) return;

    const offset = new THREE.Vector3();
    const spherical = new THREE.Spherical();

    const onOrientation = (ev: DeviceOrientationEvent) => {
      const viewer = viewerRef.current;
      if (!viewer || !viewer.camera || !viewer.controls) return;
      if (ev.beta === null || ev.gamma === null) return;

      if (gyroRef.current.lastBeta === null || gyroRef.current.lastGamma === null) {
        gyroRef.current.lastBeta = ev.beta;
        gyroRef.current.lastGamma = ev.gamma;
        return;
      }

      const dBeta = (ev.beta - gyroRef.current.lastBeta) * (Math.PI / 180) * 0.45;
      const dGamma = (ev.gamma - gyroRef.current.lastGamma) * (Math.PI / 180) * 0.45;
      gyroRef.current.lastBeta = ev.beta;
      gyroRef.current.lastGamma = ev.gamma;

      offset.copy(viewer.camera.position).sub(viewer.controls.target);
      spherical.setFromVector3(offset);
      spherical.theta -= dGamma;
      spherical.phi = Math.max(0.15, Math.min(Math.PI - 0.15, spherical.phi - dBeta));
      offset.setFromSpherical(spherical);
      viewer.camera.position.copy(viewer.controls.target).add(offset);
      viewer.controls.update();
    };

    window.addEventListener('deviceorientation', onOrientation);
    return () => window.removeEventListener('deviceorientation', onOrientation);
  }, [gyroEnabled]);

  const handleResetView = () => {
    void triggerHaptic('light');
    setCameraPreset('eye');
    animateCameraTo(activeScene.initialCameraPosition, activeScene.initialCameraLookAt);
  };

  const handleToggleGyro = async () => {
    void triggerHaptic('selection');
    if (gyroEnabled) {
      setGyroEnabled(false);
      return;
    }
    const granted = await requestGyroscopePermission();
    if (granted) {
      setGyroEnabled(true);
    }
  };

  const updateStickFromPointer = (clientX: number, clientY: number) => {
    const el = stickRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxR = rect.width * 0.36;
    let dx = clientX - cx;
    let dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > maxR) {
      dx = (dx / dist) * maxR;
      dy = (dy / dist) * maxR;
    }
    setStickOffset({ x: dx, y: dy });
    stickVecRef.current = { x: dx / maxR, y: dy / maxR };
  };

  const releaseStick = () => {
    setStickOffset({ x: 0, y: 0 });
    stickVecRef.current = { x: 0, y: 0 };
  };

  const animateCameraTo = (
    position: [number, number, number],
    lookAt: [number, number, number]
  ) => {
    const viewer = viewerRef.current;
    if (!viewer?.camera || !viewer.controls) return;
    if (cameraAnimationRef.current !== null) {
      window.cancelAnimationFrame(cameraAnimationRef.current);
    }
    const fromPosition = viewer.camera.position.clone();
    const fromTarget = viewer.controls.target.clone();
    const toPosition = new THREE.Vector3(...position);
    const toTarget = new THREE.Vector3(...lookAt);
    const startTime = performance.now();
    const tick = (now: number) => {
      const progress = Math.min(1, (now - startTime) / 550);
      const eased = 1 - Math.pow(1 - progress, 3);
      viewer.camera.position.lerpVectors(fromPosition, toPosition, eased);
      viewer.controls.target.lerpVectors(fromTarget, toTarget, eased);
      viewer.controls.update();
      if (progress < 1) {
        cameraAnimationRef.current = window.requestAnimationFrame(tick);
      } else {
        cameraAnimationRef.current = null;
      }
    };
    cameraAnimationRef.current = window.requestAnimationFrame(tick);
  };

  const handleCameraPreset = (preset: (typeof CAMERA_PRESETS)[number]) => {
    void triggerHaptic('selection');
    setCameraPreset(preset.id);
    setHasInteracted(true);
    animateCameraTo(preset.position, preset.lookAt);
  };

  return (
    <div
      className="relative h-full w-full overflow-hidden bg-[radial-gradient(ellipse_at_52%_42%,#1e293b_0%,#0f172a_66%,#09090b_100%)]"
      onPointerDown={() => setHasInteracted(true)}
    >
      <div className="pointer-events-none absolute inset-0 z-0 opacity-20 [background-image:linear-gradient(rgba(255,255,255,0.06)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.06)_1px,transparent_1px)] [background-size:48px_48px] [mask-image:radial-gradient(ellipse_at_center,black,transparent_75%)]" />
      {/* WebGL Gaussian Splat Canvas Container */}
      <div
        ref={mountRef}
        className="relative z-[1] h-full w-full touch-none"
        aria-label="3D Gaussian Splatting Viewport"
      />

      {/* Single-tier scene, camera, and utility navigation */}
      <div
        className="pointer-events-none absolute inset-x-4 z-40"
        style={{ top: 'max(16px, env(safe-area-inset-top, 0px))' }}
      >
        <div className="relative flex h-11 items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setSceneInspectorOpen(true)}
            title="Open scene inspector and sample gallery"
            aria-label="Open scene inspector and sample gallery"
            className="header-scene-pill glass-surface pointer-events-auto flex h-11 min-w-fit max-w-[280px] items-center gap-3 rounded-full px-3 text-left shadow-md"
          >
            <Box className="h-4 w-4 shrink-0 text-zinc-100" strokeWidth={1.5} />
            <span className="flex min-w-0 flex-col justify-center gap-0.5">
              <span className="header-meta text-[10px] font-medium uppercase leading-none tracking-wider text-zinc-400">WALKTHROUGH STUDIO</span>
              <span className="flex items-baseline gap-1 whitespace-nowrap">
                <span className="text-sm font-semibold text-zinc-100">{activeScene.title.replace(/\s*\(Demo 3DGS\)$/, '')}</span>
                <span className="header-count tabular-nums text-xs text-zinc-400">· {isLoaded ? `${(splatCount / 1000).toFixed(1)}k splats` : `${loadProgress}%`}</span>
              </span>
            </span>
          </button>

          <div className="pointer-events-auto absolute left-1/2 top-0 hidden h-11 -translate-x-1/2 items-center gap-1 rounded-full border border-white/[0.08] bg-[#141416]/85 p-1 lg:flex">
            {CAMERA_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleCameraPreset(preset)}
                aria-pressed={cameraPreset === preset.id}
                title={`Camera: ${preset.label}`}
                className={`rounded-full px-3 py-1.5 text-xs font-medium transition-all duration-150 ${cameraPreset === preset.id ? 'bg-[#27272A] text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'}`}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="pointer-events-auto relative ml-auto flex h-11 items-center gap-1 rounded-full border border-white/[0.08] bg-[#141416]/85 p-1">
            <button
              type="button"
              onClick={onOpenCaptureForSplat}
              aria-label="Add scene"
              title="Add Scene"
              className="header-add flex h-9 items-center justify-center gap-1.5 rounded-full border border-white/[0.08] bg-[#1E1E22] px-2.5 text-xs font-medium text-zinc-100 transition hover:bg-[#27272A]"
            >
              <Plus className="h-4 w-4" strokeWidth={1.5} />
              <span className="hidden sm:inline">Add Scene</span>
            </button>
            <button
              type="button"
              onClick={() => { setExportMessage(null); setExportOpen(true); }}
              aria-label="Download or export scene"
              title="Export scene"
              className="flex h-9 items-center justify-center gap-1 rounded-full px-2.5 text-xs font-medium text-zinc-100 transition hover:bg-[#27272A]"
            >
              <Download className="h-4 w-4" strokeWidth={1.5} />
              <span className="hidden sm:inline">Export</span>
            </button>
            <button
              type="button"
              onClick={() => setSettingsOpen((open) => !open)}
              aria-label="Open viewer settings"
              aria-expanded={settingsOpen}
              title="Viewer settings"
              className="glass-control flex h-9 w-9 items-center justify-center rounded-full text-zinc-300"
            >
              <Settings className="h-4 w-4" strokeWidth={1.5} />
            </button>
            <button
              type="button"
              onClick={handleResetView}
              aria-label="Reset camera view"
              title="Reset camera view"
              className="header-reset glass-control hidden h-9 w-9 items-center justify-center rounded-full text-zinc-300 sm:flex"
            >
              <RotateCcw className="h-4 w-4" strokeWidth={1.5} />
            </button>

            {settingsOpen && (
              <div className="absolute right-0 top-full z-50 mt-2 w-52 rounded-xl border border-white/[0.08] bg-[#141416] p-2 shadow-[0_6px_16px_rgba(0,0,0,0.5)]">
                <p className="px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-zinc-500">Quality</p>
                <button type="button" onClick={() => setLowBudgetMode((mode) => !mode)} className="glass-control flex w-full items-center justify-between rounded-lg px-2 py-2 text-xs text-zinc-100">
                  <span className="flex items-center gap-2"><Cpu className="h-4 w-4" strokeWidth={1.5} />{lowBudgetMode ? 'Eco' : 'High'}</span>
                  <span className="text-zinc-500">Switch</span>
                </button>
                <p className="px-2 pb-1 pt-3 text-[10px] font-medium uppercase tracking-wide text-zinc-500">Camera View</p>
                {CAMERA_PRESETS.map((preset) => (
                  <button key={preset.id} type="button" onClick={() => handleCameraPreset(preset)} className={`w-full rounded-lg px-2 py-2 text-left text-xs ${cameraPreset === preset.id ? 'bg-[#27272A] text-zinc-100' : 'text-zinc-400 hover:bg-[#1E1E22]'}`}>{preset.label}</button>
                ))}
                <button type="button" onClick={() => { setDesktopStickVisible((visible) => !visible); setSettingsOpen(false); }} aria-pressed={desktopStickVisible} className="glass-control mt-1 flex w-full items-center gap-2 rounded-lg px-2 py-2 text-xs text-zinc-300"><Gamepad2 className="h-4 w-4" strokeWidth={1.5} />{desktopStickVisible ? 'Hide movement controls' : 'Show movement controls'}</button>
                <button type="button" onClick={() => { void handleToggleGyro(); setSettingsOpen(false); }} className="glass-control mt-1 flex w-full items-center gap-2 rounded-lg px-2 py-2 text-xs text-zinc-300"><Compass className="h-4 w-4" strokeWidth={1.5} />{gyroEnabled ? 'Disable gyroscope' : 'Enable gyroscope'}</button>
                <button type="button" onClick={() => { handleResetView(); setSettingsOpen(false); }} className="glass-control mt-1 flex w-full items-center gap-2 rounded-lg px-2 py-2 text-xs text-zinc-300"><RotateCcw className="h-4 w-4" strokeWidth={1.5} />Reset camera</button>
                <button type="button" onClick={() => { setSettingsOpen(false); onOpenCaptureForSplat(); }} className="header-menu-add glass-control mt-1 flex w-full items-center gap-2 rounded-lg px-2 py-2 text-xs text-zinc-300"><Plus className="h-4 w-4" strokeWidth={1.5} />Add Scene</button>
              </div>
            )}
          </div>
        </div>

        {activeJob && (
          processingMinimized ? (
            <button
              type="button"
              onClick={() => setProcessingMinimized(false)}
              className="glass-surface pointer-events-auto mt-2 flex max-w-full items-center gap-2 rounded-full px-3 py-2 text-[11px] text-zinc-100"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span className="whitespace-nowrap">Reconstructing · {activeJob.progress}% · ~{activeJob.estimated_seconds_remaining ?? 45}s left</span>
            </button>
          ) : (
            <div className="glass-surface pointer-events-auto mt-2 rounded-xl p-3">
              <div className="flex items-center justify-between gap-2 text-xs text-zinc-200">
                <span className="capitalize">{isSimulatedJob ? 'Offline preview' : `${activeJob.backend} · Server`} · {activeJob.progress}%</span>
                <button type="button" onClick={() => setProcessingMinimized(true)} className="rounded-md px-2 py-1 text-[10px] text-zinc-400 hover:bg-white/5 hover:text-zinc-200">Minimize</button>
              </div>
              <div className="mt-2 h-1 overflow-hidden rounded-full bg-[#2A2A2F]">
                <div className="h-full bg-zinc-300 transition-all" style={{ width: `${activeJob.progress}%` }} />
              </div>
              <p className="mt-2 text-[11px] font-medium text-zinc-200">
                {activeJob.progress < 25
                  ? 'Filtering blurry frames'
                  : activeJob.progress < 50
                    ? 'Aligning cameras'
                    : activeJob.progress < 92
                      ? 'Training 3D splats'
                      : 'Compressing .spz'}
              </p>
              <p className="mt-1 text-[10px] text-zinc-400">
                {activeJob.message}
                {activeJob.estimated_seconds_remaining ? ` · ~${activeJob.estimated_seconds_remaining}s left` : ''}
              </p>
            </div>
          )
        )}
      </div>

      {/* Loading / Error State */}
      {!isLoaded && !errorMsg && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
          <div className="glass-surface w-56 rounded-2xl px-5 py-4">
            <div className="flex items-center justify-center gap-2 text-xs font-semibold text-slate-200">
              <Loader2 className="h-4 w-4 animate-spin text-zinc-300" strokeWidth={1.5} />
              Preparing scene
            </div>
            <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10">
              <div
                className={`h-full rounded-full bg-zinc-300 transition-[width] duration-300 ${loadProgress === 0 ? 'w-1/3 animate-pulse' : ''}`}
                style={loadProgress > 0 ? { width: `${loadProgress}%` } : undefined}
              />
            </div>
            <p className="mt-2 text-center text-[10px] text-slate-400">{loadProgress}%</p>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="absolute inset-0 z-10 flex items-center justify-center overflow-hidden bg-[#09090b] p-6">
          <div className="pointer-events-none absolute inset-0 opacity-10 [background-image:radial-gradient(rgba(255,255,255,0.6)_1px,transparent_1px)] [background-size:28px_28px]" />
          <div role="alert" className="glass-surface relative max-w-xs rounded-xl p-4 text-center">
            <p className="text-xs font-semibold text-rose-200">Scene unavailable</p>
            <p className="mt-1 text-[11px] leading-relaxed text-slate-300">{errorMsg}</p>
            <button
              type="button"
              onClick={() => {
                setErrorMsg(null);
                if (localAsset) setLocalAsset(null);
                else setRetryAttempt((attempt) => attempt + 1);
              }}
              className="glass-control mt-3 rounded-xl px-3 py-1.5 text-xs font-semibold text-white active:scale-95"
            >
              {localAsset ? 'Return to demo' : 'Retry demo'}
            </button>
          </div>
        </div>
      )}

      {exportOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/70 p-3 backdrop-blur-sm sm:items-center" role="presentation" onClick={() => setExportOpen(false)}>
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-title"
            className="glass-surface w-full max-w-md animate-[fadeIn_.18s_ease-out] rounded-2xl p-5 shadow-2xl safe-bottom"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-5 flex items-start justify-between">
              <div>
                <p className="text-[10px] font-bold uppercase text-zinc-400">Scene tools</p>
                <h2 id="export-title" className="mt-1 text-lg font-semibold text-white">Download / Export</h2>
                <p className="mt-1 max-w-[290px] truncate text-xs text-slate-400">{activeScene.title}</p>
              </div>
              <button type="button" onClick={() => setExportOpen(false)} aria-label="Close export dialog" title="Close export dialog" className="glass-control rounded-lg p-2 text-slate-300 hover:text-white active:scale-95">
                <X className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>
            <div className="space-y-2">
              <button type="button" disabled={exportBusy} onClick={() => void handleDownloadAsset()} className="glass-control flex w-full items-center gap-3 rounded-xl p-3.5 text-left active:scale-[0.99] disabled:opacity-50">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-700/40 text-zinc-200"><Download className="h-5 w-5" strokeWidth={1.5} /></span>
                <span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-white">Download 3D splat file</span><span className="mt-0.5 block text-[11px] text-slate-400">Save the current .splat, .ply, .ksplat or .spz asset</span></span>
              </button>
              <button type="button" disabled={exportBusy} onClick={() => void handleExportWebsite()} className="glass-control flex w-full items-center gap-3 rounded-xl p-3.5 text-left active:scale-[0.99] disabled:opacity-50">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-700/40 text-zinc-200"><FileCode2 className="h-5 w-5" strokeWidth={1.5} /></span>
                <span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-white">Export website viewer</span><span className="mt-0.5 block text-[11px] text-slate-400">Create walkthrough-3d.html with this scene embedded</span></span>
              </button>
              <button type="button" onClick={() => void handleCopyEmbed()} title="Copy iframe embed code" className="glass-control flex w-full items-center justify-center gap-2 rounded-xl px-3 py-2.5 text-xs font-semibold text-slate-200 active:scale-[0.99]">
                {embedCopied ? <Check className="h-4 w-4 text-emerald-300" strokeWidth={1.75} /> : <Copy className="h-4 w-4" strokeWidth={1.75} />}
                {embedCopied ? 'Embed code copied' : 'Copy <iframe> Embed Code'}
              </button>
            </div>
            <div className="glass-surface mt-3 flex items-center gap-3 rounded-xl p-3">
              <img src="/favicon.svg" alt="Walkthrough Studio app icon" className="h-12 w-12 shrink-0 rounded-xl" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-white">App Icon</p>
                <p className="text-[10px] text-slate-300">Glossy spatial cube master</p>
              </div>
              <div className="flex gap-1.5">
                <a href="/favicon.svg" download="walkthrough-icon.svg" title="Download SVG app icon" className="glass-control rounded-lg px-2.5 py-1.5 text-[10px] font-semibold text-slate-100">SVG</a>
                <a href="/app-icon.png" download="walkthrough-icon.png" title="Download PNG app icon" className="glass-control rounded-lg px-2.5 py-1.5 text-[10px] font-semibold text-slate-100">PNG</a>
              </div>
            </div>
            {exportBusy && <p className="mt-3 flex items-center justify-center gap-2 text-xs text-zinc-300"><Loader2 className="h-3.5 w-3.5 animate-spin" />Preparing export…</p>}
            {exportMessage && <p role="status" className="mt-3 rounded-lg bg-slate-950/70 px-3 py-2 text-xs text-slate-200">{exportMessage}</p>}
            <p className="mt-3 text-center text-[10px] text-slate-400">Hosted HTML loads the Gaussian Splat viewer module from esm.sh.</p>
          </section>
        </div>
      )}

      {sceneInspectorOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={() => setSceneInspectorOpen(false)}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="scene-inspector-title"
            className="glass-surface w-full max-w-sm rounded-2xl p-5"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-4 flex items-start justify-between">
              <div>
                <p className="text-[10px] font-medium uppercase text-zinc-500">Scene Inspector</p>
                <h2 id="scene-inspector-title" className="mt-1 text-base font-semibold text-zinc-100">{activeScene.title}</h2>
                <p className="mt-1 text-xs text-zinc-400">{activeScene.subtitle}</p>
              </div>
              <button
                type="button"
                onClick={() => setSceneInspectorOpen(false)}
                aria-label="Close scene inspector"
                title="Close scene inspector"
                className="glass-control rounded-lg p-2 text-zinc-300"
              >
                <X className="h-4 w-4" strokeWidth={1.5} />
              </button>
            </div>
            <div className="mb-4 rounded-lg border border-white/[0.08] bg-[#18181b] p-3 text-xs text-zinc-400">
              <p className="tabular-nums text-zinc-200">{isLoaded ? splatCount.toLocaleString() : '—'} splats</p>
              <p className="mt-1">{activeScene.gps ? `${activeScene.gps.lat}, ${activeScene.gps.lng}` : 'Local scene'}</p>
            </div>
            <p className="mb-2 text-xs font-medium text-zinc-300">Bundled Sample</p>
            <button
              type="button"
              onClick={() => {
                onLoadDemoScene();
                setSceneInspectorOpen(false);
              }}
              className="glass-control flex w-full items-center justify-between rounded-lg px-3 py-3 text-left"
            >
              <span>
                <span className="block text-sm font-medium text-zinc-100">Courtyard Pavilion</span>
                <span className="mt-0.5 block text-[11px] text-zinc-500">Offline sample · 7.3k splats</span>
              </span>
              <RotateCcw className="h-4 w-4 text-zinc-400" strokeWidth={1.5} />
            </button>
            <button
              type="button"
              onClick={() => {
                setSceneInspectorOpen(false);
                onOpenCaptureForSplat();
              }}
              className="app-primary mt-3 flex h-10 w-full items-center justify-center gap-2 rounded-lg text-sm font-semibold"
            >
              <Plus className="h-4 w-4" strokeWidth={1.5} />
              Add Scene
            </button>
          </section>
        </div>
      )}

      {/* Virtual On-Screen Thumbstick (Bottom-Left) + Gesture Hint / Upload CTA */}
      <div className="pointer-events-none fixed inset-x-0 bottom-24 z-30 safe-x safe-bottom">
        <div className="flex items-end justify-start">
          {(isTouchDevice || desktopStickVisible) && (
          <div className="pointer-events-auto flex flex-col items-center">
            <div
              ref={stickRef}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                void triggerHaptic('light');
                updateStickFromPointer(e.clientX, e.clientY);
              }}
              onPointerMove={(e) => {
                if (e.buttons > 0 || e.pointerType === 'touch') {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    updateStickFromPointer(e.clientX, e.clientY);
                  }
                }
              }}
              onPointerUp={releaseStick}
              onPointerCancel={releaseStick}
              aria-label="Virtual movement thumbstick"
              className="relative flex h-24 w-24 touch-none items-center justify-center rounded-full border border-white/15 bg-[#111113]/55 backdrop-blur-md"
            >
              <div className="pointer-events-none absolute inset-3 rounded-full border border-dashed border-white/15" />
              <div
                style={{
                  transform: `translate3d(${stickOffset.x}px, ${stickOffset.y}px, 0)`,
                }}
                className="h-10 w-10 rounded-full border border-white/35 bg-zinc-300/70 shadow-[0_2px_8px_rgba(0,0,0,0.24)] ring-1 ring-white/20 transition-transform duration-75"
              />
            </div>
            <span className="mt-1 text-[10px] font-medium text-slate-400">
              Walk / Strafe
            </span>
          </div>
          )}
          <span aria-hidden={!showHint} className={`ml-3 rounded-lg bg-[#111113]/90 px-2 py-1 text-[10px] text-zinc-400 transition-opacity duration-500 ${showHint ? 'opacity-100' : 'opacity-0'}`}>
            Drag to look · Pinch to zoom
          </span>
        </div>
      </div>
      <input ref={fileInputRef} type="file" accept=".splat,.ply,.ksplat,.spz" onChange={handleLocalFile} className="hidden" aria-label="Load local 3D splat file" />
    </div>
  );
};
