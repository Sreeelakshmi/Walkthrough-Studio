import { Capacitor } from '@capacitor/core';
import { Camera, MediaTypeSelection } from '@capacitor/camera';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Geolocation } from '@capacitor/geolocation';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import type { BranchCaptureMarker, GeoCoordinates } from '../types/walkthrough';

export interface CapturedMedia {
  name: string;
  url: string;
  file?: File;
  mimeType: string;
  gps?: GeoCoordinates;
  cachedPath?: string;
  nativeUri?: string;
  keyframes?: File[];
  keyframeAngles?: Array<{ ring: number; slice: number; yaw: number; pitch: number }>;
  branchMarkers?: BranchCaptureMarker[];
  durationSeconds?: number;
}

const MAX_BASE64_CACHE_BYTES = 10 * 1024 * 1024; // 10 MB

export function isNativePlatform(): boolean {
  return Capacitor.isNativePlatform();
}

export async function requestCameraCapturePermission(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  const permissions = await Camera.requestPermissions({ permissions: ['camera'] });
  if (permissions.camera === 'denied') {
    throw new Error('Camera permission denied. Enable camera access in the app settings, then retry.');
  }
}

function normalizeFileUri(uri: string): string {
  if (uri.startsWith('/')) {
    return `file://${uri}`;
  }
  return uri;
}

function toPlayableUrl(uri?: string, webPath?: string): string {
  if (webPath) return webPath;
  if (uri) return Capacitor.convertFileSrc(normalizeFileUri(uri));
  return '';
}

export async function triggerHaptic(
  kind: 'light' | 'medium' | 'heavy' | 'selection' | 'success' = 'medium'
): Promise<void> {
  try {
    if (Capacitor.isNativePlatform()) {
      if (kind === 'selection') {
        await Haptics.selectionChanged();
      } else if (kind === 'success') {
        await Haptics.notification({ type: NotificationType.Success });
      } else {
        const styleMap: Record<'light' | 'medium' | 'heavy', ImpactStyle> = {
          light: ImpactStyle.Light,
          medium: ImpactStyle.Medium,
          heavy: ImpactStyle.Heavy,
        };
        await Haptics.impact({ style: styleMap[kind] });
      }
      return;
    }
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      navigator.vibrate(kind === 'heavy' ? 24 : kind === 'light' ? 8 : 14);
    }
  } catch {
    // Ignore haptic failures on unsupported hardware
  }
}

export async function getCurrentGpsTag(): Promise<GeoCoordinates | undefined> {
  try {
    if (Capacitor.isNativePlatform()) {
      const perm = await Geolocation.checkPermissions();
      if (perm.location !== 'granted' && perm.coarseLocation !== 'granted') {
        await Geolocation.requestPermissions();
      }
      const pos = await Geolocation.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: 6000,
      });
      return {
        lat: Number(pos.coords.latitude.toFixed(6)),
        lng: Number(pos.coords.longitude.toFixed(6)),
        accuracy: Math.round(pos.coords.accuracy),
        timestamp: pos.timestamp,
      };
    }

    if (typeof navigator !== 'undefined' && 'geolocation' in navigator) {
      const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: 5000,
          maximumAge: 15000,
        });
      });
      return {
        lat: Number(pos.coords.latitude.toFixed(6)),
        lng: Number(pos.coords.longitude.toFixed(6)),
        accuracy: Math.round(pos.coords.accuracy),
        timestamp: pos.timestamp,
      };
    }
  } catch {
    // Return undefined when location permission is denied or unavailable
  }
  return undefined;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      resolve(base64);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * Caches remote or local media into Capacitor Filesystem Cache directory
 * for offline playback without loading large videos through base64 JS bridge.
 */
export async function cacheAssetOffline(
  sourceUrl: string,
  cacheKey: string,
  file?: File,
  nativeUri?: string
): Promise<{ playableUrl: string; cachedPath: string }> {
  const safeName = cacheKey.replace(/[^a-zA-Z0-9._-]/g, '_');

  if (Capacitor.isNativePlatform()) {
    const path = `walkthrough-cache/${safeName}`;

    // If the file already lives on native disk (from Camera/Gallery), copy natively without base64
    if (nativeUri) {
      try {
        await Filesystem.mkdir({
          path: 'walkthrough-cache',
          directory: Directory.Cache,
          recursive: true,
        }).catch(() => undefined);

        const copied = await Filesystem.copy({
          from: normalizeFileUri(nativeUri),
          to: path,
          toDirectory: Directory.Cache,
        });
        return {
          playableUrl: Capacitor.convertFileSrc(copied.uri),
          cachedPath: path,
        };
      } catch {
        // Already local and playable via webPath
        return {
          playableUrl: sourceUrl,
          cachedPath: nativeUri,
        };
      }
    }

    try {
      const stat = await Filesystem.stat({ path, directory: Directory.Cache });
      if (stat.uri) {
        return {
          playableUrl: Capacitor.convertFileSrc(stat.uri),
          cachedPath: path,
        };
      }
    } catch {
      // Not cached yet; proceed
    }

    // Avoid base64 bridge OOM for large user-selected videos
    if (file && file.size > MAX_BASE64_CACHE_BYTES) {
      return {
        playableUrl: sourceUrl,
        cachedPath: `local-stream://${safeName}`,
      };
    }

    try {
      const blob: Blob = file ?? (await (await fetch(sourceUrl)).blob());
      if (blob.size > MAX_BASE64_CACHE_BYTES) {
        return {
          playableUrl: sourceUrl,
          cachedPath: `local-stream://${safeName}`,
        };
      }
      const base64Data = await blobToBase64(blob);
      const written = await Filesystem.writeFile({
        path,
        data: base64Data,
        directory: Directory.Cache,
        recursive: true,
      });
      return {
        playableUrl: Capacitor.convertFileSrc(written.uri),
        cachedPath: path,
      };
    } catch {
      return {
        playableUrl: sourceUrl,
        cachedPath: `direct://${safeName}`,
      };
    }
  }

  // Web fallback: store small static demo assets in Cache API
  if (typeof caches !== 'undefined' && !sourceUrl.startsWith('blob:')) {
    try {
      const cache = await caches.open('walkthrough-offline-v1');
      await cache.add(sourceUrl);
    } catch {
      // Ignore cache quota errors in browser preview
    }
  }
  return {
    playableUrl: sourceUrl,
    cachedPath: `web-cache://${safeName}`,
  };
}

async function buildFileFromPlayableUrl(
  playableUrl: string,
  filename: string
): Promise<File | undefined> {
  try {
    const response = await fetch(playableUrl);
    if (!response.ok) return undefined;
    const blob = await response.blob();
    return new File([blob], filename, { type: blob.type || 'video/mp4' });
  } catch {
    return undefined;
  }
}

export async function recordVideoNative(): Promise<CapturedMedia | null> {
  if (!Capacitor.isNativePlatform()) {
    return null;
  }
  await requestCameraCapturePermission();
  const result = await Camera.recordVideo({
    saveToGallery: false,
    isPersistent: true,
    includeMetadata: true,
  });

  const playableUrl = toPlayableUrl(result.uri, result.webPath);
  if (!playableUrl) return null;

  const filename = `capture_${Date.now()}.mp4`;
  const file = await buildFileFromPlayableUrl(playableUrl, filename);
  const gps = await getCurrentGpsTag();

  return {
    name: filename,
    url: playableUrl,
    file,
    mimeType: file?.type || 'video/mp4',
    gps,
    nativeUri: result.uri,
  };
}

export async function pickMediaFromGalleryNative(): Promise<CapturedMedia | null> {
  if (!Capacitor.isNativePlatform()) {
    return null;
  }
  const results = await Camera.chooseFromGallery({
    mediaType: MediaTypeSelection.Video,
    allowMultipleSelection: false,
    includeMetadata: true,
  });
  const first = results.results?.[0];
  if (!first) return null;

  const playableUrl = toPlayableUrl(first.uri, first.webPath);
  if (!playableUrl) return null;

  const ext = first.uri?.split('.').pop()?.toLowerCase() || 'mp4';
  const filename = `gallery_${Date.now()}.${ext}`;
  const file = await buildFileFromPlayableUrl(playableUrl, filename);
  const gps = await getCurrentGpsTag();

  return {
    name: filename,
    url: playableUrl,
    file,
    mimeType: file?.type || 'video/mp4',
    gps,
    nativeUri: first.uri,
  };
}

/**
 * Requests DeviceOrientation permission cleanly on iOS 13+ Safari / WKWebView.
 */
export async function requestGyroscopePermission(): Promise<boolean> {
  if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) {
    return false;
  }
  const DeviceOrientationWithPermission = window.DeviceOrientationEvent as unknown as {
    requestPermission?: () => Promise<'granted' | 'denied'>;
  };
  if (typeof DeviceOrientationWithPermission.requestPermission === 'function') {
    try {
      const state = await DeviceOrientationWithPermission.requestPermission();
      return state === 'granted';
    } catch {
      return false;
    }
  }
  return true;
}

export async function requestMotionPermission(): Promise<boolean> {
  if (typeof window === 'undefined' || !('DeviceMotionEvent' in window)) {
    return false;
  }
  const MotionEventWithPermission = window.DeviceMotionEvent as typeof DeviceMotionEvent & {
    requestPermission?: () => Promise<'granted' | 'denied'>;
  };
  if (typeof MotionEventWithPermission.requestPermission === 'function') {
    try {
      return (await MotionEventWithPermission.requestPermission()) === 'granted';
    } catch {
      return false;
    }
  }
  return true;
}
