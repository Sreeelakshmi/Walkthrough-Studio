import React, { useEffect, useRef, useState } from 'react';
import { BottomNav } from './components/BottomNav';
import { BranchingVideoWalkthrough } from './components/BranchingVideoWalkthrough';
import { CaptureFabModal } from './components/CaptureFabModal';
import { SplatViewer } from './components/SplatViewer';
import { Video360Viewer } from './components/Video360Viewer';
import type { CustomVideoClip } from './components/branchingHelpers';
import { triggerHaptic, type CapturedMedia } from './services/nativeBridge';
import {
  pollReconstructionJob,
  stitchPanoramaKeyframes,
  submitReconstructionJob,
} from './services/reconstructionApi';
import type {
  ReconstructionBackend,
  ReconstructionQuality,
  ReconstructionJob,
  SplatSceneItem,
  WalkthroughTab,
} from './types/walkthrough';

const DEFAULT_SPLAT_SCENE: SplatSceneItem = {
  id: 'demo-courtyard',
  title: 'Courtyard Pavilion (Demo 3DGS)',
  subtitle: 'Preloaded Gaussian Splat',
  url: '/demo/courtyard.splat',
  initialCameraPosition: [0, 1.6, 4.2],
  initialCameraLookAt: [0, 1.5, 0],
};

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<WalkthroughTab>('splat');
  const [captureOpen, setCaptureOpen] = useState<boolean>(false);

  const [splatScene, setSplatScene] = useState<SplatSceneItem>(DEFAULT_SPLAT_SCENE);
  const [activeJob, setActiveJob] = useState<ReconstructionJob | null>(null);
  const [isSimulatedJob, setIsSimulatedJob] = useState<boolean>(false);
  const simulatedTickRef = useRef<{ jobId: string; tick: number } | null>(null);

  const [customBranchingClip, setCustomBranchingClip] = useState<CustomVideoClip | null>(
    null
  );
  const [custom360Clip, setCustom360Clip] = useState<CustomVideoClip | null>(null);

  // Poll reconstruction job until ready or failed
  useEffect(() => {
    if (!activeJob) return;
    if (activeJob.status === 'ready' || activeJob.status === 'failed') {
      return;
    }

    if (isSimulatedJob && simulatedTickRef.current?.jobId !== activeJob.job_id) {
      simulatedTickRef.current = { jobId: activeJob.job_id, tick: 0 };
    }

    let inFlight = false;
    const interval = window.setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const tick = isSimulatedJob
          ? simulatedTickRef.current?.jobId === activeJob.job_id
            ? simulatedTickRef.current.tick
            : 0
          : 0;
        const updated = await pollReconstructionJob(
          activeJob.job_id,
          isSimulatedJob,
          tick,
          activeJob.backend
        );
        if (isSimulatedJob && simulatedTickRef.current?.jobId === activeJob.job_id) {
          simulatedTickRef.current.tick = tick + 1;
        }
        setActiveJob(updated);

        if (updated.status === 'ready' && updated.splat_url) {
          void triggerHaptic('success');
          setSplatScene({
            id: updated.job_id,
            title: isSimulatedJob ? 'Offline preview' : `Reconstructed (${updated.backend})`,
            subtitle: isSimulatedJob
              ? 'Bundled demo scene; no new splat was generated.'
              : 'Generated 3D Gaussian Splat',
            url: updated.splat_url,
            initialCameraPosition: [0, 1.6, 4.2],
            initialCameraLookAt: [0, 1.5, 0],
            gps: updated.gps
              ? {
                  lat: updated.gps.lat,
                  lng: updated.gps.lng,
                  timestamp: Date.now(),
                }
              : undefined,
          });
          window.clearInterval(interval);
        } else if (updated.status === 'failed') {
          window.clearInterval(interval);
        }
      } catch {
        // Keep polling on transient network hiccup
      } finally {
        inFlight = false;
      }
    }, 1100);

    return () => window.clearInterval(interval);
  }, [activeJob?.job_id, activeJob?.status, activeJob?.backend, isSimulatedJob]);

  const handleStartReconstruction = async (
    media: CapturedMedia,
    backend: ReconstructionBackend,
    quality: ReconstructionQuality = 'fast'
  ) => {
    setActiveTab('splat');

    const extension = media.name.split('.').pop()?.toLowerCase();
    if (extension && ['splat', 'ksplat', 'ply', 'spz'].includes(extension)) {
      setActiveJob(null);
      setSplatScene({
        id: `local-splat-${Date.now()}`,
        title: media.name,
        subtitle: 'Imported 3D Splat',
        url: media.url,
        initialCameraPosition: [0, 2.3, 5.6],
        initialCameraLookAt: [0, 1.0, 0],
        gps: media.gps,
      });
      return;
    }

    let file = media.file;
    if (!file && media.url && !media.keyframes?.length) {
      try {
        const res = await fetch(media.url);
        const blob = await res.blob();
        file = new File([blob], media.name, {
          type: blob.type || media.mimeType || 'video/mp4',
        });
      } catch {
        // Fallback handled below
      }
    }

    if (!file && !media.keyframes?.length) {
      setActiveJob({
        job_id: `err-${Date.now().toString(36)}`,
        status: 'failed',
        progress: 0,
        backend,
        message: 'Could not read video bytes from device URI. Try "Files" picker.',
        created_at: new Date().toISOString(),
      });
      return;
    }

    const { job, simulated } = await submitReconstructionJob({
      file: media.keyframes?.length ? undefined : file,
      backend,
      gps: media.gps,
      fps: 2,
      quality,
      keyframes: media.keyframes,
    });
    setIsSimulatedJob(simulated);
    setActiveJob(job);
  };

  const handleLoadBranchingClip = (media: CapturedMedia) => {
    setCustomBranchingClip({
      id: `${Date.now()}`,
      title: media.name.replace(/\.[^/.]+$/, ''),
      url: media.url,
      gps: media.gps,
      branchMarkers: media.branchMarkers,
      durationSeconds: media.durationSeconds,
    });
    setActiveTab('branching');
  };

  const handleLoad360Clip = (media: CapturedMedia) => {
    setCustom360Clip({
      id: `${Date.now()}`,
      title: media.name.replace(/\.[^/.]+$/, ''),
      url: media.url,
      kind: 'video',
      gps: media.gps,
    });
    setActiveTab('360');
  };

  const handleStitchPanorama = async (media: CapturedMedia) => {
    const keyframes = media.keyframes ?? [];
    const result = await stitchPanoramaKeyframes(keyframes, media.keyframeAngles);
    setCustom360Clip({
      id: result.scene_id,
      title: 'Guided 360° Panorama',
      url: result.panorama_url,
      kind: 'panorama',
      gps: media.gps,
    });
    setActiveTab('360');
  };

  return (
    <main className="relative h-dvh w-screen overflow-hidden bg-[#09090b] text-zinc-100">
      {activeTab === 'splat' && (
        <SplatViewer
          scene={splatScene}
          activeJob={activeJob}
          isSimulatedJob={isSimulatedJob}
          onOpenCaptureForSplat={() => setCaptureOpen(true)}
          onLoadDemoScene={() => {
            setActiveJob(null);
            setSplatScene(DEFAULT_SPLAT_SCENE);
          }}
        />
      )}

      {activeTab === 'branching' && (
        <BranchingVideoWalkthrough customClip={customBranchingClip} />
      )}

      {activeTab === '360' && <Video360Viewer customClip={custom360Clip} />}

      <BottomNav
        activeTab={activeTab}
        onSelectTab={setActiveTab}
      />

      <CaptureFabModal
        isOpen={captureOpen}
        activeTab={activeTab}
        onClose={() => setCaptureOpen(false)}
        onStartReconstruction={(m, b, q) => void handleStartReconstruction(m, b, q)}
        onLoadBranchingClip={handleLoadBranchingClip}
        onLoad360Clip={handleLoad360Clip}
        onStitchPanorama={handleStitchPanorama}
      />
    </main>
  );
};

export default App;
