import React, { useEffect, useRef, useState } from 'react';
import { createRealtimeClient, type MaterializedLiveQuerySubscription, type SealedLiveQuery } from '@neon/realtime/client';
import { BottomNav } from './components/BottomNav';
import { BranchingVideoWalkthrough } from './components/BranchingVideoWalkthrough';
import { CaptureFabModal } from './components/CaptureFabModal';
import { SplatViewer } from './components/SplatViewer';
import { Video360Viewer } from './components/Video360Viewer';
import type { CustomVideoClip } from './components/branchingHelpers';
import { triggerHaptic, type CapturedMedia } from './services/nativeBridge';
import { authClient, getNeonAccessToken, neonAuthConfigured } from './services/neonAuth';
import { listNeonAiModels } from './services/neonServices';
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

type LiveJobRow = {
  job_id: string;
  status: ReconstructionJob['status'];
  stage: string | null;
  progress: number;
  message: string;
  splat_url: string | null;
  frames_extracted: number | null;
  splat_count: number | null;
  estimated_seconds_remaining: number | null;
  gps: ReconstructionJob['gps'];
  created_at: string;
  updated_at: string;
};

const realtimeUrl = (import.meta.env.VITE_NEON_REALTIME_URL as string | undefined)?.trim();
const functionUrl = (import.meta.env.VITE_NEON_FUNCTION_URL as string | undefined)?.replace(/\/+$/, '');
const realtimeClient = realtimeUrl ? createRealtimeClient({ url: realtimeUrl }) : null;

export const App: React.FC = () => {
  const [authReady, setAuthReady] = useState(false);
  const [authUser, setAuthUser] = useState<{ name: string; email: string } | null>(null);
  const [authMode, setAuthMode] = useState<'sign-in' | 'sign-up'>('sign-in');
  const [authName, setAuthName] = useState('');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [aiModelCount, setAiModelCount] = useState<number | null>(null);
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

  useEffect(() => {
    if (!authClient) {
      setAuthReady(true);
      return;
    }
    void authClient.getSession().then(({ data, error }) => {
      if (error) setAuthError(error.message || 'Could not check your sign-in session.');
      const user = data?.user;
      if (user) setAuthUser({ name: user.name || user.email, email: user.email });
      setAuthReady(true);
    }).catch((error: unknown) => {
      setAuthError(error instanceof Error ? error.message : 'Could not check your sign-in session.');
      setAuthReady(true);
    });
  }, []);

  useEffect(() => {
    if (!authUser) {
      setAiModelCount(null);
      return;
    }
    let active = true;
    void listNeonAiModels()
      .then((models) => { if (active) setAiModelCount(models.filter((model) => model.enabled === true).length); })
      .catch(() => { if (active) setAiModelCount(0); });
    return () => { active = false; };
  }, [authUser]);

  const handleAuthSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!authClient) return;
    setAuthBusy(true);
    setAuthError('');
    try {
      const result = authMode === 'sign-up'
        ? await authClient.signUp.email({ name: authName.trim() || authEmail, email: authEmail.trim(), password: authPassword })
        : await authClient.signIn.email({ email: authEmail.trim(), password: authPassword });
      if (result.error) throw new Error(result.error.message || 'Sign-in failed.');
      const { data, error } = await authClient.getSession();
      if (error) throw new Error(error.message || 'Could not load the signed-in session.');
      const user = data?.user;
      if (!user) throw new Error('Authentication completed but no session was returned.');
      setAuthUser({ name: user.name || user.email, email: user.email });
      setAuthPassword('');
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Sign-in failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    if (authClient) await authClient.signOut();
    setAuthUser(null);
    setActiveJob(null);
  };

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

  useEffect(() => {
    if (!authUser || !realtimeClient || !functionUrl || !activeJob || isSimulatedJob) return;
    if (activeJob.status === 'ready' || activeJob.status === 'failed') return;

    const jobId = activeJob.job_id;
    let closed = false;
    let renewalTimer: number | undefined;
    let unsubscribe: (() => void) | undefined;
    let subscription: MaterializedLiveQuerySubscription<LiveJobRow> | undefined;

    const sealJobQuery = async (): Promise<SealedLiveQuery<LiveJobRow>> => {
      const token = await getNeonAccessToken();
      if (!token) throw new Error('Sign in to subscribe to live job updates.');
      const response = await fetch(`${functionUrl}/realtime/jobs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ job_id: jobId }),
      });
      if (!response.ok) throw new Error(`Could not prepare live job updates (HTTP ${response.status}).`);
      return (await response.json()) as SealedLiveQuery<LiveJobRow>;
    };

    const renewBeforeExpiry = (sealed: SealedLiveQuery<LiveJobRow>) => {
      window.clearTimeout(renewalTimer);
      renewalTimer = window.setTimeout(async () => {
        try {
          const next = await sealJobQuery();
          if (!closed) {
            await subscription?.renew(next);
            renewBeforeExpiry(next);
          }
        } catch {
          // Existing polling continues if the live subscription cannot renew.
        }
      }, Math.max(1000, sealed.expiresAt - Date.now() - 10000));
    };

    void (async () => {
      try {
        const sealed = await sealJobQuery();
        if (closed) return;
        subscription = realtimeClient.subscribe(sealed);
        unsubscribe = subscription.onChange((snapshot) => {
          const row = snapshot.data?.[0];
          if (!row) return;
          if (row.status === 'ready') {
            void pollReconstructionJob(jobId, false, 0, activeJob.backend).then(setActiveJob).catch(() => undefined);
            return;
          }
          setActiveJob((current) => current?.job_id === jobId
            ? {
                ...current,
                status: row.status,
                stage: row.stage ?? row.status,
                progress: row.progress,
                message: row.message,
                frames_extracted: row.frames_extracted ?? undefined,
                splat_count: row.splat_count,
                estimated_seconds_remaining: row.estimated_seconds_remaining ?? undefined,
                gps: row.gps,
                updated_at: row.updated_at,
              }
            : current);
        });
        renewBeforeExpiry(sealed);
      } catch {
        // Keep the existing authenticated polling path as a fallback.
      }
    })();

    return () => {
      closed = true;
      window.clearTimeout(renewalTimer);
      unsubscribe?.();
    };
  }, [authUser, activeJob?.job_id, activeJob?.backend, isSimulatedJob]);

  useEffect(() => {
    if (activeJob?.status !== 'ready' || !activeJob.splat_url) return;
    setSplatScene({
      id: activeJob.job_id,
      title: isSimulatedJob ? 'Offline preview' : `Reconstructed (${activeJob.backend})`,
      subtitle: isSimulatedJob ? 'Bundled demo scene; no new splat was generated.' : 'Generated 3D Gaussian Splat',
      url: activeJob.splat_url,
      initialCameraPosition: [0, 1.6, 4.2],
      initialCameraLookAt: [0, 1.5, 0],
      gps: activeJob.gps
        ? { lat: activeJob.gps.lat, lng: activeJob.gps.lng, timestamp: Date.now() }
        : undefined,
    });
  }, [activeJob?.status, activeJob?.splat_url, activeJob?.job_id, isSimulatedJob]);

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

    try {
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
    } catch (error) {
      setIsSimulatedJob(false);
      setActiveJob({
        job_id: `err-${Date.now().toString(36)}`,
        status: 'failed',
        progress: 0,
        backend,
        quality,
        message: error instanceof Error ? error.message : 'Could not submit reconstruction job.',
        created_at: new Date().toISOString(),
      });
    }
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

  if (!authReady) {
    return <main className="grid h-dvh place-items-center bg-[#09090b] text-zinc-200">Checking sign-in…</main>;
  }

  if (!authUser) {
    return (
      <main className="grid min-h-dvh place-items-center bg-[#09090b] px-5 text-zinc-100">
        <form onSubmit={(event) => void handleAuthSubmit(event)} className="w-full max-w-sm space-y-4 rounded-2xl border border-white/10 bg-zinc-900 p-6 shadow-2xl">
          <div>
            <p className="text-xs uppercase tracking-[0.2em] text-cyan-300">Walkthrough Studio</p>
            <h1 className="mt-2 text-2xl font-semibold">{authMode === 'sign-in' ? 'Sign in' : 'Create account'}</h1>
            <p className="mt-2 text-sm text-zinc-400">Your scenes and reconstruction jobs are saved to your account.</p>
          </div>
          {!neonAuthConfigured && <p role="alert" className="rounded-lg bg-amber-950/60 p-3 text-sm text-amber-200">Neon Auth URL is missing. Set VITE_NEON_AUTH_URL in the mobile app environment.</p>}
          {authMode === 'sign-up' && (
            <label className="block text-sm text-zinc-300">Name
              <input autoComplete="name" value={authName} onChange={(event) => setAuthName(event.target.value)} className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-white" />
            </label>
          )}
          <label className="block text-sm text-zinc-300">Email
            <input required type="email" autoComplete="email" value={authEmail} onChange={(event) => setAuthEmail(event.target.value)} className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-white" />
          </label>
          <label className="block text-sm text-zinc-300">Password
            <input required minLength={8} type="password" autoComplete={authMode === 'sign-in' ? 'current-password' : 'new-password'} value={authPassword} onChange={(event) => setAuthPassword(event.target.value)} className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-white" />
          </label>
          {authError && <p role="alert" className="text-sm text-rose-300">{authError}</p>}
          <button disabled={!neonAuthConfigured || authBusy} className="w-full rounded-lg bg-cyan-300 px-4 py-2.5 font-semibold text-zinc-950 disabled:opacity-50">
            {authBusy ? 'Working…' : authMode === 'sign-in' ? 'Sign in' : 'Create account'}
          </button>
          <button type="button" onClick={() => { setAuthMode(authMode === 'sign-in' ? 'sign-up' : 'sign-in'); setAuthError(''); }} className="w-full py-2 text-sm text-zinc-400">
            {authMode === 'sign-in' ? 'New here? Create an account' : 'Already have an account? Sign in'}
          </button>
        </form>
      </main>
    );
  }

  return (
    <main className="relative h-dvh w-screen overflow-hidden bg-[#09090b] text-zinc-100">
      <button onClick={() => void handleSignOut()} title={aiModelCount === 0 ? 'Neon AI Gateway has no enabled models on this branch yet.' : 'Sign out'} className="absolute right-3 top-3 z-50 rounded-full border border-white/15 bg-black/60 px-3 py-2 text-xs text-zinc-200 backdrop-blur">{authUser.name} · AI {aiModelCount === null ? '…' : aiModelCount} · Sign out</button>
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
