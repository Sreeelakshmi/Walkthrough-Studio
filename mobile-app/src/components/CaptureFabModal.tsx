import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Camera as CameraIcon,
  CheckCircle2,
  ChevronDown,
  HardDriveDownload,
  Server,
  Upload,
  X,
} from 'lucide-react';
import type {
  GeoCoordinates,
  ReconstructionBackend,
  ReconstructionQuality,
  WalkthroughTab,
} from '../types/walkthrough';
import { GuidedCapture } from './GuidedCapture';
import {
  cacheAssetOffline,
  getCurrentGpsTag,
  isNativePlatform,
  recordVideoNative,
  triggerHaptic,
  type CapturedMedia,
} from '../services/nativeBridge';
import {
  getApiBaseUrl,
  setApiBaseUrl,
  testBackendConnection,
} from '../services/reconstructionApi';

interface CaptureFabModalProps {
  isOpen: boolean;
  activeTab: WalkthroughTab;
  onClose: () => void;
  onStartReconstruction: (media: CapturedMedia, backend: ReconstructionBackend, quality: ReconstructionQuality) => void;
  onLoadBranchingClip: (media: CapturedMedia) => void;
  onLoad360Clip: (media: CapturedMedia) => void;
  onStitchPanorama: (media: CapturedMedia) => Promise<void>;
}

export const CaptureFabModal: React.FC<CaptureFabModalProps> = ({
  isOpen,
  activeTab,
  onClose,
  onStartReconstruction,
  onLoadBranchingClip,
  onLoad360Clip,
  onStitchPanorama,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recordInputRef = useRef<HTMLInputElement | null>(null);

  const [targetTab, setTargetTab] = useState<WalkthroughTab>(activeTab);
  const [backend, setBackend] = useState<ReconstructionBackend>('nerfstudio');
  const [quality, setQuality] = useState<ReconstructionQuality>('fast');
  const [gps, setGps] = useState<GeoCoordinates | undefined>();
  const [captured, setCaptured] = useState<CapturedMedia | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [busy, setBusy] = useState(false);

  const [apiUrl, setApiUrl] = useState<string>(() => getApiBaseUrl());
  const [backendOnline, setBackendOnline] = useState<boolean | null>(null);
  const [connectionDetails, setConnectionDetails] = useState('');
  const [testingConnection, setTestingConnection] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isDragActive, setIsDragActive] = useState(false);
  const [guidedOpen, setGuidedOpen] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setTargetTab(activeTab);
    setSettingsOpen(false);
    setTestingConnection(true);
    void testBackendConnection(getApiBaseUrl()).then((result) => {
      setBackendOnline(result.ok);
      setConnectionDetails(
        result.ok
          ? `Connected · ${result.latencyMs} ms · GPU ${result.cudaAvailable ? 'available' : 'unavailable'}${result.cudaError ? ` (${result.cudaError})` : ''}`
          : `Connection failed · ${result.latencyMs} ms · ${result.error}`
      );
    }).finally(() => setTestingConnection(false));
  }, [isOpen, activeTab]);

  if (!isOpen) return null;

  const handleSaveApiUrl = (nextUrl: string) => {
    setApiUrl(nextUrl);
    setApiBaseUrl(nextUrl);
    setBackendOnline(null);
    setConnectionDetails('');
  };

  const handleTestConnection = async () => {
    setTestingConnection(true);
    setConnectionDetails('');
    setApiBaseUrl(apiUrl);
    const result = await testBackendConnection(apiUrl.trim().replace(/\/$/, ''));
    setBackendOnline(result.ok);
    setConnectionDetails(
      result.ok
        ? `Connected · ${result.latencyMs} ms · GPU ${result.cudaAvailable ? 'available' : 'unavailable'}${result.cudaError ? ` (${result.cudaError})` : ''}`
        : `Connection failed · ${result.latencyMs} ms · ${result.error}`
    );
    setTestingConnection(false);
  };

  const handleTagGps = async () => {
    void triggerHaptic('light');
    setBusy(true);
    setErrorMsg('');
    setStatusMessage('Acquiring GPS lock...');
    const coords = await getCurrentGpsTag();
    setBusy(false);
    if (coords) {
      setGps(coords);
      setStatusMessage(`Tagged at ${coords.lat}, ${coords.lng}`);
      void triggerHaptic('success');
    } else {
      setStatusMessage('GPS unavailable on this device.');
    }
  };

  const handleCapturedMedia = async (media: CapturedMedia) => {
    setBusy(true);
    setErrorMsg('');
    setStatusMessage('Preparing local media cache...');
    try {
      const taggedGps = media.gps ?? gps;
      if (taggedGps) setGps(taggedGps);
      const cached = await cacheAssetOffline(
        media.url,
        media.name,
        media.file,
        media.nativeUri
      );
      const finalMedia: CapturedMedia = {
        ...media,
        url: cached.playableUrl,
        cachedPath: cached.cachedPath,
        gps: taggedGps,
      };
      setCaptured(finalMedia);
      const sizeMb = finalMedia.file
        ? ` (${(finalMedia.file.size / (1024 * 1024)).toFixed(1)} MB)`
        : '';
      setStatusMessage(`Ready: ${finalMedia.name}${sizeMb}`);
      void triggerHaptic('success');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to prepare media.');
    } finally {
      setBusy(false);
    }
  };

  const handleRecordClick = async () => {
    void triggerHaptic('medium');
    setErrorMsg('');
    if (targetTab === 'splat' || targetTab === '360') {
      setGuidedOpen(true);
      return;
    }
    if (isNativePlatform()) {
      try {
        setBusy(true);
        const media = await recordVideoNative();
        if (media) await handleCapturedMedia(media);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Camera capture cancelled.');
      } finally {
        setBusy(false);
      }
      return;
    }
    recordInputRef.current?.click();
  };

  const handleBrowseFilesClick = () => {
    void triggerHaptic('medium');
    setErrorMsg('');
    fileInputRef.current?.click();
  };

  const handleMediaFile = async (file: File) => {
    const extension = file.name.toLowerCase().split('.').pop();
    const isSplat = ['splat', 'ply', 'ksplat', 'spz'].includes(extension ?? '');
    if (!file.type.startsWith('video/') && !isSplat) {
      setErrorMsg('Choose a video or supported 3D scene file.');
      return;
    }
    if (isSplat && targetTab !== 'splat') {
      setErrorMsg('3D scene files can only be imported in 3D Splat mode.');
      return;
    }
    const url = URL.createObjectURL(file);
    await handleCapturedMedia({
      name: file.name,
      url,
      file,
      mimeType: file.type || 'application/octet-stream',
      gps,
    });
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragActive(false);
    const file = event.dataTransfer.files[0];
    if (file) void handleMediaFile(file);
  };

  const handleGpsToggle = () => {
    if (gps) {
      setGps(undefined);
      setCaptured((media) => media ? { ...media, gps: undefined } : media);
      setStatusMessage('GPS tag removed.');
      return;
    }
    void handleTagGps();
  };

  const handleWebFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await handleMediaFile(file);
  };

  const handleApply = () => {
    if (!captured) return;
    void triggerHaptic('heavy');
    if (targetTab === 'splat') {
      onStartReconstruction(captured, backend, quality);
    } else if (targetTab === 'branching') {
      onLoadBranchingClip(captured);
    } else {
      onLoad360Clip(captured);
    }
    onClose();
  };

  return (
    <>
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-sm sm:items-center sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="capture-title"
        className="max-h-[92dvh] w-full max-w-[440px] animate-[fadeIn_.18s_ease-out] overflow-y-auto rounded-t-2xl border border-white/[0.08] bg-[#111113] p-6 shadow-[0_24px_70px_rgba(0,0,0,0.42)] safe-bottom sm:rounded-2xl"
      >
        <div className="mb-5 flex items-center justify-between">
          <h2 id="capture-title" className="text-base font-semibold text-zinc-50">Import Media</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close capture sheet"
            title="Close capture sheet"
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/[0.08] bg-[#18181b] text-zinc-300 transition hover:bg-[#27272a] active:scale-95"
          >
            <X className="h-4 w-4" strokeWidth={1.5} />
          </button>
        </div>

        <div className="space-y-5">
          <div role="tablist" aria-label="Import mode" className="grid grid-cols-3 gap-1 rounded-xl border border-white/[0.06] bg-[#18181b] p-1">
            {(
              [
                ['splat', '3D Splat'],
                ['branching', 'Branching'],
                ['360', '360° Video'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={targetTab === id}
                onClick={() => {
                  void triggerHaptic('selection');
                  setTargetTab(id);
                }}
                className={`rounded-lg px-2 py-2.5 text-xs font-medium transition-colors active:scale-[0.98] ${
                  targetTab === id
                    ? 'bg-[#27272a] text-zinc-50 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {targetTab === 'splat' && (
            <div>
              <button
                type="button"
                aria-expanded={settingsOpen}
                onClick={() => setSettingsOpen((open) => !open)}
                className="flex w-full items-center justify-between rounded-lg px-1 py-1 text-left transition hover:bg-white/[0.03]"
              >
                <span className="flex min-w-0 items-center gap-2 text-xs text-zinc-300">
                  <Server className="h-4 w-4 shrink-0 text-zinc-400" strokeWidth={1.5} />
                  <span className="truncate">Engine: {backend} ·</span>
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${backendOnline === true ? 'bg-emerald-400' : backendOnline === false ? 'bg-amber-400' : 'bg-zinc-500'}`} />
                  <span className="shrink-0">{backendOnline === true ? 'Server Online' : backendOnline === false ? 'Server Offline' : 'Checking Server'}</span>
                </span>
                <ChevronDown className={`h-4 w-4 shrink-0 text-zinc-500 transition-transform ${settingsOpen ? 'rotate-180' : ''}`} strokeWidth={1.5} />
              </button>
              {settingsOpen && (
                <div className="mt-3 space-y-3 rounded-xl border border-white/[0.08] bg-[#18181b] p-3">
                  {(backend === 'nerfstudio' || backend === 'colab') && backendOnline === false && (
                    <p className="rounded-lg border border-amber-500/20 bg-amber-500/[0.06] px-2.5 py-2 text-[11px] leading-relaxed text-amber-200">
                      {backend === 'colab'
                        ? 'Colab needs an active GPU runtime and its current HTTPS tunnel URL in Backend URL. Offline mode only loads the bundled preview.'
                        : 'Nerfstudio needs a reachable GPU backend. From a phone, use your computer’s LAN IP or a hosted server URL. Offline mode only loads the bundled preview.'}
                    </p>
                  )}
                  <div>
                    <p className="mb-2 text-xs font-medium text-zinc-300">Engine &amp; Server Settings</p>
                    <div className="grid grid-cols-3 gap-1">
                     {(['nerfstudio', 'colab', 'mock'] as const).map((worker) => (
                        <button
                          key={worker}
                          type="button"
                          onClick={() => setBackend(worker)}
                          className={`rounded-md px-2 py-1.5 text-[11px] font-medium capitalize transition ${backend === worker ? 'bg-[#3f3f46] text-zinc-50' : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'}`}
                        >
                          {worker}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <p className="mb-2 text-xs font-medium text-zinc-300">Processing preset</p>
                    <div className="grid grid-cols-3 gap-1">
                      {(['fast', 'balanced', 'high'] as const).map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setQuality(preset)}
                          className={`rounded-md px-2 py-1.5 text-[11px] font-medium capitalize transition ${quality === preset ? 'bg-[#3f3f46] text-zinc-50' : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'}`}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="flex items-end gap-2">
                    <label className="block min-w-0 flex-1 text-xs text-zinc-400">
                      Backend URL
                      <span className="mt-1.5 flex items-center gap-2 rounded-lg border border-white/[0.08] bg-[#111113] px-2.5">
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${backendOnline === true ? 'bg-emerald-400' : backendOnline === false ? 'bg-amber-400' : 'bg-zinc-500'}`} />
                        <input
                          type="url"
                          value={apiUrl}
                          onChange={(event) => handleSaveApiUrl(event.target.value)}
                          placeholder={isNativePlatform() ? 'http://192.168.1.100:8001' : 'Blank = Vite proxy'}
                          className="min-w-0 flex-1 bg-transparent py-2 font-mono text-xs text-zinc-200 outline-none placeholder:text-zinc-600"
                        />
                      </span>
                    </label>
                    <button
                      type="button"
                      onClick={() => void handleTestConnection()}
                      disabled={testingConnection}
                      className="shrink-0 rounded-lg bg-zinc-700 px-3 py-2 text-xs font-medium text-zinc-100 transition hover:bg-zinc-600 disabled:cursor-wait disabled:opacity-60"
                    >
                      {testingConnection ? 'Testing…' : 'Test Connection'}
                    </button>
                  </div>
                  {connectionDetails && (
                    <p role="status" aria-live="polite" className={`break-words text-[11px] leading-relaxed ${backendOnline ? 'text-emerald-300' : 'text-amber-200'}`}>
                      {connectionDetails}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          <div
            onDragOver={(event) => { event.preventDefault(); setIsDragActive(true); }}
            onDragLeave={() => setIsDragActive(false)}
            onDrop={handleDrop}
            className={`flex min-h-36 flex-col items-center justify-center rounded-xl border border-dashed px-4 py-6 text-center transition-colors ${isDragActive ? 'border-white/30 bg-[#202023]' : 'border-white/[0.12] bg-[#18181b]'}`}
          >
            <Upload className="mb-3 h-5 w-5 text-zinc-400" strokeWidth={1.5} />
            <p className="text-sm font-medium text-zinc-100">Drop video or .splat file here</p>
            <p className="mt-1 text-xs text-zinc-500">Video, .splat, .ply, .ksplat</p>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={handleBrowseFilesClick}
              title="Browse files"
              className="flex h-10 items-center justify-center gap-2 rounded-lg border border-white/[0.08] bg-[#18181b] text-sm font-medium text-zinc-200 transition hover:bg-[#27272a] active:scale-[0.98] disabled:opacity-50"
            >
              <Upload className="h-4 w-4" strokeWidth={1.5} />
              Browse Files
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRecordClick()}
              title="Record video"
              className="flex h-10 items-center justify-center gap-2 rounded-lg border border-white/[0.08] bg-[#18181b] text-sm font-medium text-zinc-200 transition hover:bg-[#27272a] active:scale-[0.98] disabled:opacity-50"
            >
              <CameraIcon className="h-4 w-4" strokeWidth={1.5} />
              Record
            </button>
          </div>

          <input
            ref={recordInputRef}
            type="file"
            accept="video/*"
            capture="environment"
            className="hidden"
            onChange={(event) => void handleWebFileChange(event)}
          />
          <input
            ref={fileInputRef}
            type="file"
            accept="video/*,.splat,.ply,.ksplat,.spz"
            className="hidden"
            onChange={(event) => void handleWebFileChange(event)}
          />

          <div className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.08] bg-[#111113] px-3.5 py-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-zinc-200">Tag GPS location</p>
              <p className="mt-0.5 truncate text-xs text-zinc-500">
                {gps ? `${gps.lat}, ${gps.lng}` : 'Attach a location to this media'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(gps)}
              aria-label="Tag GPS location"
              disabled={busy}
              onClick={handleGpsToggle}
              className={`relative h-6 w-11 shrink-0 rounded-full border transition-colors disabled:opacity-50 ${gps ? 'border-zinc-300 bg-zinc-200' : 'border-white/[0.1] bg-[#27272a]'}`}
            >
              <span className={`absolute top-0.5 h-4 w-4 rounded-full transition-all ${gps ? 'left-[22px] bg-zinc-900' : 'left-0.5 bg-zinc-400'}`} />
            </button>
          </div>

        {errorMsg && (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-red-400/20 bg-red-400/[0.06] px-3 py-2.5 text-xs text-red-200">
            <AlertCircle className="h-4 w-4 shrink-0" strokeWidth={1.5} />
            <span className="flex-1">{errorMsg}</span>
          </div>
        )}

        {(statusMessage || captured) && (
          <div className="flex items-center gap-2.5 rounded-lg border border-white/[0.08] bg-[#18181b] px-3.5 py-2.5 text-xs text-zinc-300">
            {captured ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-zinc-200" strokeWidth={1.5} />
            ) : (
              <HardDriveDownload className="h-4 w-4 shrink-0 text-zinc-400" strokeWidth={1.5} />
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-white">
                {captured ? captured.name : statusMessage}
              </p>
              {gps && (
                <p className="text-[11px] text-zinc-400">
                  GPS: {gps.lat}, {gps.lng}
                  {gps.accuracy ? ` (±${gps.accuracy}m)` : ''}
                </p>
              )}
              {captured && statusMessage && (
                <p className="truncate text-[10px] text-slate-400">{statusMessage}</p>
              )}
            </div>
          </div>
        )}

          {targetTab !== 'splat' && (
            <div className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-[#18181b] px-3 py-2.5 text-xs text-zinc-400">
              <HardDriveDownload className="h-4 w-4 shrink-0" strokeWidth={1.5} />
              {captured ? captured.name : 'Select media to continue'}
            </div>
          )}

          <button
            type="button"
            disabled={!captured || busy}
            onClick={handleApply}
            className="flex h-11 w-full items-center justify-center rounded-lg bg-[#fafafa] px-4 text-sm font-semibold text-[#09090b] transition hover:bg-white active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-[#3f3f46] disabled:text-zinc-500"
          >
            {targetTab === 'splat'
              ? 'Start Reconstruction'
              : targetTab === 'branching'
                ? 'Import to Branching'
                : 'Import to 360° Video'}
          </button>
        </div>
      </div>
    </div>
    <GuidedCapture
      isOpen={guidedOpen}
      gps={gps}
      initialMode={targetTab === '360' ? 'panorama' : 'splat'}
      onClose={() => setGuidedOpen(false)}
      onUseFallback={() => {
        setGuidedOpen(false);
        fileInputRef.current?.click();
      }}
      onCaptureComplete={(media, captureMode) => {
        setGuidedOpen(false);
        if (captureMode === 'splat') {
          onStartReconstruction(media, backend, quality);
          onClose();
        } else {
          setBusy(true);
          setErrorMsg('');
          setStatusMessage('Stitching guided panorama…');
          void onStitchPanorama(media)
            .then(onClose)
            .catch((cause: unknown) => {
              setErrorMsg(cause instanceof Error ? cause.message : 'Panorama stitching failed.');
              setStatusMessage('');
            })
            .finally(() => setBusy(false));
        }
      }}
    />
    </>
  );
};
