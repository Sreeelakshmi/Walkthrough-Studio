import { Capacitor } from '@capacitor/core';
import { getNeonAuthHeaders } from './neonAuth';
import type { GeoCoordinates, ReconstructionBackend, ReconstructionJob, ReconstructionQuality } from '../types/walkthrough';

const STORAGE_KEY = 'walkthrough_api_base_url';
const ENV_API_BASE =
  (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, '') || '';

export function getApiBaseUrl(): string {
  if (typeof window !== 'undefined') {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved !== null) {
      return saved.replace(/\/$/, '');
    }
  }
  return ENV_API_BASE;
}

export function setApiBaseUrl(url: string): void {
  if (typeof window !== 'undefined') {
    const cleaned = url.trim().replace(/\/$/, '');
    if (cleaned) {
      window.localStorage.setItem(STORAGE_KEY, cleaned);
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  }
}

export type BackendConnectionResult =
  | { ok: true; latencyMs: number; cudaAvailable: boolean; cudaError: string | null }
  | { ok: false; latencyMs: number; error: string };

export async function testBackendConnection(
  baseUrl = getApiBaseUrl()
): Promise<BackendConnectionResult> {
  const startedAt = Date.now();
  const cleanedBaseUrl = baseUrl.trim().replace(/\/+$/, '');
  const failed = (error: string, cause?: unknown): BackendConnectionResult => {
    console.error('[Backend connection test] failed', { error, cause });
    return { ok: false, latencyMs: Date.now() - startedAt, error };
  };

  if (cleanedBaseUrl) {
    let target: URL;
    try {
      target = new URL(cleanedBaseUrl);
    } catch (error) {
      return failed('Invalid Backend URL. Include http:// or https://, or leave it blank to use the current origin.', error);
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return failed(`Unsupported Backend URL scheme: ${target.protocol}`);
    }
    if (
      window.location.protocol === 'https:' &&
      !Capacitor.isNativePlatform() &&
      target.protocol === 'http:'
    ) {
      return failed('Mixed Content blocked: an HTTPS browser page cannot call an HTTP backend. Leave the URL blank to use the Vite proxy, or enter an HTTPS tunnel URL.');
    }
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 10000);
  try {
    const res = await fetch(`${cleanedBaseUrl}/api/health`, { signal: controller.signal });
    if (!res.ok) {
      return failed(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
    }

    let health: { cuda_available?: unknown; cuda_error?: unknown };
    try {
      health = (await res.json()) as typeof health;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failed(`Invalid health response: ${message}`, error);
    }
    if (typeof health.cuda_available !== 'boolean') {
      return failed('Health response is missing cuda_available.');
    }

    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      cudaAvailable: health.cuda_available,
      cudaError: typeof health.cuda_error === 'string' ? health.cuda_error : null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (timedOut || (error instanceof Error && error.name === 'AbortError')) {
      return failed('Timeout: no health response within 10 seconds.', error);
    }
    if (error instanceof TypeError) {
      return failed(`Network/CORS failure: ${message}. The browser may hide whether the cause is a refused connection, firewall, or CORS policy.`, error);
    }
    return failed(message, error);
  } finally {
    window.clearTimeout(timer);
  }
}

export interface SubmitReconstructionParams {
  file?: File;
  backend: ReconstructionBackend;
  gps?: GeoCoordinates;
  fps?: number;
  quality?: ReconstructionQuality;
  keyframes?: File[];
}

export interface PanoramaStitchResult {
  scene_id: string;
  panorama_url: string;
  frame_count: number;
}

export async function stitchPanoramaKeyframes(
  keyframes: File[],
  keyframeAngles?: Array<{ ring: number; slice: number; yaw: number; pitch: number }>
): Promise<PanoramaStitchResult> {
  if (keyframes.length < 16 || keyframes.length > 48) {
    throw new Error('A guided panorama requires between 16 and 48 captured keyframes.');
  }

  const formData = new FormData();
  keyframes.forEach((frame, index) => {
    formData.append('keyframes', frame, `panorama_${String(index).padStart(3, '0')}.jpg`);
  });
  if (keyframeAngles?.length) {
    formData.append('keyframe_angles', JSON.stringify(keyframeAngles));
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 600000);
  try {
    const apiBase = getApiBaseUrl();
    const response = await fetch(`${apiBase}/api/panorama/stitch`, {
      method: 'POST',
      body: formData,
      headers: await getNeonAuthHeaders(),
      signal: controller.signal,
    });
    const responseText = await response.text();
    let result: PanoramaStitchResult & { detail?: string };
    try {
      result = JSON.parse(responseText) as PanoramaStitchResult & { detail?: string };
    } catch {
      throw new Error(
        response.ok
          ? 'Panorama service returned an invalid response.'
          : `Panorama stitching failed (HTTP ${response.status}).`
      );
    }
    if (!response.ok) {
      throw new Error(result.detail || `Panorama stitching failed (HTTP ${response.status}).`);
    }
    if (!result.scene_id || !result.panorama_url) {
      throw new Error('Panorama service returned an incomplete result.');
    }
    if (result.panorama_url.startsWith('/') && apiBase) {
      result.panorama_url = `${apiBase}${result.panorama_url}`;
    }
    return result;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function submitReconstructionJob(
  params: SubmitReconstructionParams
): Promise<{ job: ReconstructionJob; simulated: boolean }> {
  const apiBase = getApiBaseUrl();
  const formData = new FormData();
  if (params.keyframes?.length) {
    params.keyframes.forEach((frame, index) => {
      formData.append('keyframes', frame, `frame_${String(index).padStart(5, '0')}.jpg`);
    });
  } else {
    if (params.file) {
      formData.append('video', params.file);
    }
  }
  formData.append('backend', params.backend);
  formData.append('fps', String(params.fps ?? 2));
  formData.append('quality', params.quality ?? 'fast');
  if (params.gps) {
    formData.append('lat', String(params.gps.lat));
    formData.append('lng', String(params.gps.lng));
  }

  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 600000);
    let res: Response;
    try {
      const headers = await getNeonAuthHeaders();
      if (!headers.Authorization) throw new Error('Sign in before starting a reconstruction.');
      res = await fetch(`${apiBase}/api/reconstruct`, {
        method: 'POST',
        body: formData,
        headers,
        signal: controller.signal,
      });
    } finally {
      window.clearTimeout(timer);
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}${res.status === 401 ? ' — sign in again to continue' : ''}`);
    }
    const job = (await res.json()) as ReconstructionJob;
    return { job, simulated: false };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Backend unreachable';
    if (reason.startsWith('HTTP 401') || reason.startsWith('HTTP 403') || reason.startsWith('Sign in')) {
      throw err;
    }
    // Graceful local demo fallback when FastAPI backend is unreachable
    const job: ReconstructionJob = {
      job_id: `local-${Date.now().toString(36)}`,
      status: 'queued',
      progress: 8,
      backend: params.backend,
      quality: params.quality ?? 'fast',
      message: `Backend unreachable (${reason}) — running local preview simulation`,
      gps: params.gps ? { lat: params.gps.lat, lng: params.gps.lng } : null,
      created_at: new Date().toISOString(),
    };
    return { job, simulated: true };
  }
}

export async function pollReconstructionJob(
  jobId: string,
  simulated: boolean,
  tick: number,
  backend: ReconstructionBackend
): Promise<ReconstructionJob> {
  const apiBase = getApiBaseUrl();

  if (!simulated) {
    const res = await fetch(`${apiBase}/api/jobs/${encodeURIComponent(jobId)}`, {
      headers: await getNeonAuthHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch job ${jobId} (HTTP ${res.status})`);
    }
    const job = (await res.json()) as ReconstructionJob;
    if (job.splat_url && job.splat_url.startsWith('/') && apiBase) {
      job.splat_url = `${apiBase}${job.splat_url}`;
    }
    return job;
  }

  const stages: Array<Pick<ReconstructionJob, 'status' | 'progress' | 'message' | 'frames_extracted' | 'splat_url'>> = [
    {
      status: 'filtering_frames',
      progress: 28,
      message: 'Offline preview only — no reconstruction backend is connected.',
      frames_extracted: 18,
    },
    {
      status: 'aligning_cameras',
      progress: 62,
      message: 'Offline preview only — loading the bundled demo scene.',
      frames_extracted: 24,
    },
    {
      status: 'training_splats',
      progress: 88,
      message: 'Offline preview only — no 3D splat is being trained.',
      frames_extracted: 24,
    },
    {
      status: 'compressing',
      progress: 96,
      message: 'Offline preview only — preparing the bundled demo scene.',
      frames_extracted: 24,
    },
    {
      status: 'ready',
      progress: 100,
      message: 'Preview complete. The bundled courtyard scene was loaded; no new splat was generated.',
      frames_extracted: 24,
      splat_url: '/demo/courtyard.splat',
    },
  ];
  const stage = stages[Math.min(tick, stages.length - 1)];
  return {
    job_id: jobId,
    backend,
    quality: 'fast',
    estimated_seconds_remaining: Math.max(5, Math.round((100 - stage.progress) * 0.45)),
    created_at: new Date().toISOString(),
    ...stage,
  };
}
