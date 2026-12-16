import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pause, Play, RotateCcw, X } from 'lucide-react';
import * as THREE from 'three';
import {
  requestCameraCapturePermission,
  requestMotionPermission,
  triggerHaptic,
  type CapturedMedia,
} from '../services/nativeBridge';
import type { GeoCoordinates } from '../types/walkthrough';

type CaptureMode = 'splat' | 'panorama';

interface GuidedCaptureProps {
  isOpen: boolean;
  onClose: () => void;
  onUseFallback: () => void;
  onCaptureComplete: (media: CapturedMedia, mode: CaptureMode) => void;
  initialMode?: CaptureMode;
  gps?: GeoCoordinates;
}

interface RelativeOrientationSensorLike extends EventTarget {
  quaternion: number[] | null;
  onreading: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  start(): void;
  stop(): void;
}

type RelativeOrientationSensorConstructor = new (options?: {
  frequency?: number;
}) => RelativeOrientationSensorLike;

interface KeyframeMetadata {
  file: File;
  ring: number;
  slice: number;
  yaw: number;
  pitch: number;
}

class OneEuroScalarFilter {
  private initialized = false;
  private previousRaw = 0;
  private filteredValue = 0;
  private filteredDerivative = 0;

  constructor(
    private readonly minCutoff = 1,
    private readonly beta = 0.007,
    private readonly derivativeCutoff = 1
  ) {}

  private alpha(cutoff: number, dt: number): number {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  filter(value: number, dt: number): number {
    if (!this.initialized) {
      this.initialized = true;
      this.previousRaw = value;
      this.filteredValue = value;
      return value;
    }

    const derivative = (value - this.previousRaw) / dt;
    this.previousRaw = value;
    const derivativeAlpha = this.alpha(this.derivativeCutoff, dt);
    this.filteredDerivative += derivativeAlpha * (derivative - this.filteredDerivative);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.filteredDerivative);
    this.filteredValue += this.alpha(cutoff, dt) * (value - this.filteredValue);
    return this.filteredValue;
  }
}

class OneEuroQuaternionFilter {
  private readonly angularFilters = [
    new OneEuroScalarFilter(1, 0.007),
    new OneEuroScalarFilter(1, 0.007),
    new OneEuroScalarFilter(1, 0.007),
  ];
  private readonly previousRaw = new THREE.Quaternion();
  private readonly filtered = new THREE.Quaternion();
  private readonly delta = new THREE.Quaternion();
  private readonly integratedDelta = new THREE.Quaternion();
  private initialized = false;

  update(input: THREE.Quaternion, dt: number): THREE.Quaternion {
    if (!this.initialized) {
      this.initialized = true;
      this.previousRaw.copy(input);
      this.filtered.copy(input);
      return this.filtered;
    }

    this.delta.copy(this.previousRaw).invert().multiply(input).normalize();
    if (this.delta.w < 0) {
      this.delta.set(-this.delta.x, -this.delta.y, -this.delta.z, -this.delta.w);
    }
    this.previousRaw.copy(input);

    const vectorLength = Math.hypot(this.delta.x, this.delta.y, this.delta.z);
    if (vectorLength < 1e-8) return this.filtered;

    const angle = 2 * Math.atan2(vectorLength, Math.max(-1, Math.min(1, this.delta.w)));
    const rates = [
      (this.delta.x / vectorLength) * angle / dt,
      (this.delta.y / vectorLength) * angle / dt,
      (this.delta.z / vectorLength) * angle / dt,
    ];
    const filteredRates = rates.map((rate, index) => this.angularFilters[index].filter(rate, dt));
    const speed = Math.hypot(...filteredRates);
    if (speed > 1e-8) {
      this.integratedDelta.setFromAxisAngle(
        new THREE.Vector3(
          filteredRates[0] / speed,
          filteredRates[1] / speed,
          filteredRates[2] / speed
        ),
        speed * dt
      );
      this.filtered.multiply(this.integratedDelta).normalize();
    }
    return this.filtered;
  }

  reset(quaternion: THREE.Quaternion): void {
    this.initialized = true;
    this.previousRaw.copy(quaternion);
    this.filtered.copy(quaternion);
  }
}

const DEG_TO_RAD = Math.PI / 180;
const MAX_STABLE_ANGULAR_VELOCITY = 20 * DEG_TO_RAD;
const FRAME_INTERVAL_MS = 700;
const MAX_SPLAT_FRAMES = 60;
const MIN_SPLAT_FRAMES = 30;
const PANORAMA_RING_COUNT = 3;
const PANORAMA_SLICES = 16;
const MIN_PANORAMA_FRAMES = 16;
const MAX_PANORAMA_PITCH_ERROR = 12 * DEG_TO_RAD;
const WORLD_DOWN = new THREE.Vector3(0, -1, 0);

const CAMERA_SECURE_CONTEXT_ERROR =
  'Camera requires HTTPS or localhost. Open via HTTPS or run inside the native Capacitor app.';

function errorName(error: unknown): string {
  return error && typeof error === 'object' && 'name' in error
    ? String(error.name)
    : '';
}

function exactError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (error && typeof error === 'object' && 'message' in error) {
    const name = 'name' in error ? String(error.name) : 'Error';
    return `${name}: ${String(error.message)}`;
  }
  return `Error: ${String(error)}`;
}

function cameraErrorMessage(error: unknown): string {
  switch (errorName(error)) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return 'Camera permission was denied. Allow camera access in browser or app settings, then retry.';
    case 'NotReadableError':
      return 'The camera is already in use by another app. Close it and retry.';
    case 'NotFoundError':
      return 'No camera was found. Connect a camera or use the upload fallback.';
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return 'No available camera supports the requested settings. Retry or use the upload fallback.';
    case 'SecurityError':
      return CAMERA_SECURE_CONTEXT_ERROR;
    default:
      return error instanceof Error ? error.message : 'Could not start the camera. Retry or upload a video.';
  }
}

async function openCameraStream(): Promise<MediaStream> {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    throw new Error(CAMERA_SECURE_CONTEXT_ERROR);
  }

  const attempts: MediaStreamConstraints[] = [
    {
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: false,
    },
    { video: { facingMode: 'environment' }, audio: false },
    { video: true, audio: false },
  ];

  let lastError: unknown;
  for (let index = 0; index < attempts.length; index += 1) {
    try {
      return await navigator.mediaDevices.getUserMedia(attempts[index]);
    } catch (error) {
      lastError = error;
      const canRelaxConstraints =
        errorName(error) === 'OverconstrainedError' ||
        errorName(error) === 'ConstraintNotSatisfiedError' ||
        errorName(error) === 'NotFoundError';
      if (!canRelaxConstraints || index === attempts.length - 1) throw error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Could not start the camera.');
}

async function waitForVideoMetadata(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= HTMLMediaElement.HAVE_METADATA) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error('Camera connected but did not provide video metadata. Retry the camera.'));
    }, 5000);
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Camera stream could not be decoded. Retry the camera.'));
    };
    const cleanup = () => {
      window.clearTimeout(timeout);
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('loadedmetadata', onLoaded, { once: true });
    video.addEventListener('error', onError, { once: true });
  });
}

async function waitForVideoPlayback(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.paused) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error('Camera preview did not start rendering frames. Check camera permissions and retry.'));
    }, 5000);
    const onPlaying = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Camera stream could not be rendered. Retry the camera.'));
    };
    const cleanup = () => {
      window.clearTimeout(timeout);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('playing', onPlaying, { once: true });
    video.addEventListener('error', onError, { once: true });
  });
}

function wrapAngle(angle: number): number {
  while (angle > Math.PI) angle -= Math.PI * 2;
  while (angle < -Math.PI) angle += Math.PI * 2;
  return angle;
}

export const GuidedCapture: React.FC<GuidedCaptureProps> = ({
  isOpen,
  onClose,
  onUseFallback,
  onCaptureComplete,
  initialMode = 'splat',
  gps,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sensorRef = useRef<RelativeOrientationSensorLike | null>(null);
  const mountedRef = useRef(false);
  const cameraRequestIdRef = useRef(0);
  const originQuatRef = useRef(new THREE.Quaternion());
  const filteredQuatRef = useRef(new THREE.Quaternion());
  const rawQuatRef = useRef(new THREE.Quaternion());
  const filterRef = useRef(new OneEuroQuaternionFilter());
  const fallbackQuatRef = useRef(new THREE.Quaternion());
  const hasOrientationRef = useRef(false);
  const originLockedRef = useRef(false);
  const angularVelocityRef = useRef(0);
  const sensorReadyRef = useRef(false);
  const speedWarningUiRef = useRef(false);
  const previousOrientationTimeRef = useRef(0);
  const lastFilteredQuatRef = useRef<THREE.Quaternion | null>(null);
  const lastMotionTimeRef = useRef(0);
  const previousYawRef = useRef<number | null>(null);
  const continuousYawRef = useRef(0);
  const ringStartYawRef = useRef(0);
  const ringDirectionRef = useRef<number | null>(null);
  const ringSegmentsRef = useRef(
    Array.from({ length: PANORAMA_RING_COUNT }, () => new Set<number>())
  );
  const frameMetadataRef = useRef<KeyframeMetadata[]>([]);
  const captureModeRef = useRef<CaptureMode>(initialMode);
  const capturingRef = useRef(false);
  const lastCaptureAtRef = useRef(0);
  const captureInProgressRef = useRef(false);
  const originPendingRef = useRef(false);

  const [mode, setMode] = useState<CaptureMode>(initialMode);
  const [isCapturing, setIsCapturing] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [cameraPlaying, setCameraPlaying] = useState(false);
  const [cameraError, setCameraError] = useState('');
  const [diagnosticError, setDiagnosticError] = useState('');
  const [cameraDiagnostics, setCameraDiagnostics] = useState({
    videoWidth: 0,
    videoHeight: 0,
    streamActive: false,
  });
  const [sensorReady, setSensorReady] = useState(false);
  const [speedWarning, setSpeedWarning] = useState(false);
  const [frameCount, setFrameCount] = useState(0);
  const [ringIndex, setRingIndex] = useState(0);
  const [ringSegments, setRingSegments] = useState<boolean[][]>(
    () => Array.from({ length: PANORAMA_RING_COUNT }, () => Array(PANORAMA_SLICES).fill(false))
  );
  const [flash, setFlash] = useState(false);
  const [toast, setToast] = useState('');

  captureModeRef.current = mode;
  capturingRef.current = isCapturing;

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.srcObject = null;
    }
    if (mountedRef.current) {
      setCameraPlaying(false);
      setCameraDiagnostics({ videoWidth: 0, videoHeight: 0, streamActive: false });
    }
  }, []);

  const resetTrackingOrigin = useCallback(() => {
    if (hasOrientationRef.current) {
      originQuatRef.current.copy(filteredQuatRef.current);
      originLockedRef.current = true;
      originPendingRef.current = false;
    } else {
      originLockedRef.current = false;
      originPendingRef.current = true;
    }
    previousYawRef.current = null;
    continuousYawRef.current = 0;
    ringStartYawRef.current = 0;
    ringDirectionRef.current = null;
  }, []);

  useEffect(() => {
    if (!isOpen) {
      stopCamera();
      return;
    }
    mountedRef.current = true;
    setMode(initialMode);
    setIsCapturing(false);
    setIsPaused(false);
    setCameraError('');
    setDiagnosticError('');
    setCameraPlaying(false);
    setSensorReady(false);
    sensorReadyRef.current = false;
    setSpeedWarning(false);
    speedWarningUiRef.current = false;
    setFrameCount(0);
    setRingIndex(0);
    setRingSegments(
      Array.from({ length: PANORAMA_RING_COUNT }, () => Array(PANORAMA_SLICES).fill(false))
    );
    setFlash(false);
    frameMetadataRef.current = [];
    ringSegmentsRef.current = Array.from({ length: PANORAMA_RING_COUNT }, () => new Set<number>());
    originQuatRef.current.identity();
    filteredQuatRef.current.identity();
    rawQuatRef.current.identity();
    fallbackQuatRef.current.identity();
    filterRef.current = new OneEuroQuaternionFilter();
    hasOrientationRef.current = false;
    originLockedRef.current = false;
    originPendingRef.current = false;
    angularVelocityRef.current = 0;
    previousOrientationTimeRef.current = 0;
    lastFilteredQuatRef.current = null;
    previousYawRef.current = null;
    continuousYawRef.current = 0;
    ringStartYawRef.current = 0;
    ringDirectionRef.current = null;
    return () => {
      mountedRef.current = false;
      cameraRequestIdRef.current += 1;
      sensorRef.current?.stop();
      sensorRef.current = null;
      stopCamera();
    };
  }, [initialMode, isOpen, stopCamera]);

  const acceptOrientation = useCallback((quaternion: THREE.Quaternion, timestamp: number) => {
    rawQuatRef.current.copy(quaternion).normalize();
    const dt = previousOrientationTimeRef.current
      ? Math.max(0.001, Math.min(0.1, (timestamp - previousOrientationTimeRef.current) / 1000))
      : 1 / 60;
    previousOrientationTimeRef.current = timestamp;

    const previous = lastFilteredQuatRef.current;
    const filtered = filterRef.current.update(rawQuatRef.current, dt);
    filteredQuatRef.current.copy(filtered);
    if (previous) {
      angularVelocityRef.current = previous.angleTo(filtered) / dt;
    }
    lastFilteredQuatRef.current = filtered.clone();
    hasOrientationRef.current = true;
    if (originPendingRef.current && !originLockedRef.current) {
      originQuatRef.current.copy(filtered);
      originLockedRef.current = true;
      originPendingRef.current = false;
    }
    if (!sensorReadyRef.current) {
      sensorReadyRef.current = true;
      setSensorReady(true);
    }
  }, []);

  const startMotionSensors = useCallback(async (
    permissionRequest: Promise<boolean>,
    isRequestCurrent: () => boolean
  ) => {
    await permissionRequest;
    if (typeof window === 'undefined' || !isRequestCurrent()) return;

    const SensorConstructor = (
      window as Window & { RelativeOrientationSensor?: RelativeOrientationSensorConstructor }
    ).RelativeOrientationSensor;

    if (SensorConstructor) {
      try {
        const sensor = new SensorConstructor({ frequency: 60 });
        sensor.onreading = () => {
          if (!sensor.quaternion) return;
          const [x, y, z, w] = sensor.quaternion;
          acceptOrientation(new THREE.Quaternion(x, y, z, w), performance.now());
        };
        sensor.onerror = () => {
          sensorRef.current?.stop();
          sensorRef.current = null;
        };
        sensor.start();
        sensorRef.current = sensor;
      } catch {
        sensorRef.current = null;
      }
    }
  }, [acceptOrientation]);

  useEffect(() => {
    if (!isOpen) return;
    const onDeviceMotion = (event: DeviceMotionEvent) => {
      if (sensorRef.current) return;
      const timestamp = performance.now();
      const dt = lastMotionTimeRef.current
        ? Math.max(0.001, Math.min(0.1, (timestamp - lastMotionTimeRef.current) / 1000))
        : 1 / 60;
      lastMotionTimeRef.current = timestamp;

      const rate = event.rotationRate;
      if (rate && Number.isFinite(rate.alpha) && Number.isFinite(rate.beta) && Number.isFinite(rate.gamma)) {
        const rotation = new THREE.Euler(
          (rate.beta ?? 0) * DEG_TO_RAD * dt,
          (rate.gamma ?? 0) * DEG_TO_RAD * dt,
          (rate.alpha ?? 0) * DEG_TO_RAD * dt,
          'XYZ'
        );
        fallbackQuatRef.current.multiply(
          new THREE.Quaternion().setFromEuler(rotation)
        ).normalize();
      }

      const gravity = event.accelerationIncludingGravity;
      if (gravity && gravity.x !== null && gravity.y !== null && gravity.z !== null) {
        const measuredDown = new THREE.Vector3(gravity.x, gravity.y, gravity.z);
        if (measuredDown.lengthSq() > 0.01) {
          measuredDown.normalize();
          const predictedDown = WORLD_DOWN.clone().applyQuaternion(
            fallbackQuatRef.current.clone().invert()
          );
          const correction = new THREE.Quaternion().setFromUnitVectors(measuredDown, predictedDown);
          const corrected = fallbackQuatRef.current.clone().multiply(correction).normalize();
          fallbackQuatRef.current.slerp(corrected, 0.025).normalize();
        }
      }
      acceptOrientation(fallbackQuatRef.current, timestamp);
    };

    window.addEventListener('devicemotion', onDeviceMotion);
    return () => window.removeEventListener('devicemotion', onDeviceMotion);
  }, [acceptOrientation, isOpen]);

  const startCapture = useCallback(async () => {
    if (cameraStarting || isCapturing) return;
    const requestId = cameraRequestIdRef.current + 1;
    cameraRequestIdRef.current = requestId;
    const isRequestCurrent = () =>
      mountedRef.current && cameraRequestIdRef.current === requestId;
    setCameraStarting(true);
    setCameraError('');
    setDiagnosticError('');
    stopCamera();

    let stream: MediaStream | null = null;
    try {
      const motionPermissionRequest = requestMotionPermission();
      await requestCameraCapturePermission();
      stream = await openCameraStream();
      if (!isRequestCurrent()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      await startMotionSensors(motionPermissionRequest, isRequestCurrent);
      if (!isRequestCurrent()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) {
        stream.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        throw new Error('Camera preview is not mounted. Close and reopen capture.');
      }

      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await waitForVideoMetadata(video);
      await video.play();
      await waitForVideoPlayback(video);
      if (!isRequestCurrent()) {
        stream.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        return;
      }

      setCameraPlaying(true);
      setCameraDiagnostics({
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        streamActive: stream.active,
      });
      resetTrackingOrigin();
      lastCaptureAtRef.current = performance.now() - FRAME_INTERVAL_MS;
      setIsPaused(false);
      setIsCapturing(true);
    } catch (cause) {
      stream?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (isRequestCurrent()) {
        setCameraPlaying(false);
        setDiagnosticError(exactError(cause));
        setCameraError(cameraErrorMessage(cause));
      }
    } finally {
      if (isRequestCurrent()) setCameraStarting(false);
    }
  }, [
    cameraStarting,
    isCapturing,
    resetTrackingOrigin,
    startMotionSensors,
    stopCamera,
  ]);

  const captureFrame = useCallback(async (
    ring: number,
    slice: number,
    yaw: number,
    pitch: number
  ) => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !streamRef.current?.active || video.videoWidth === 0 || captureInProgressRef.current) {
      return false;
    }

    captureInProgressRef.current = true;
    lastCaptureAtRef.current = performance.now();
    try {
      const width = 1920;
      const height = 1080;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Could not prepare the keyframe canvas.');
      canvas.width = width;
      canvas.height = height;

      const sourceWidth = video.videoWidth;
      const sourceHeight = video.videoHeight;
      const sourceAspect = sourceWidth / sourceHeight;
      const targetAspect = width / height;
      let sx = 0;
      let sy = 0;
      let sw = sourceWidth;
      let sh = sourceHeight;
      if (sourceAspect > targetAspect) {
        sw = sourceHeight * targetAspect;
        sx = (sourceWidth - sw) / 2;
      } else {
        sh = sourceWidth / targetAspect;
        sy = (sourceHeight - sh) / 2;
      }
      context.drawImage(video, sx, sy, sw, sh, 0, 0, width, height);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.9)
      );
      if (!blob) throw new Error('The captured frame could not be encoded.');

      const file = new File(
        [blob],
        `walkthrough-${Date.now()}-${frameMetadataRef.current.length + 1}.jpg`,
        { type: 'image/jpeg' }
      );
      frameMetadataRef.current.push({ file, ring, slice, yaw, pitch });
      setFrameCount(frameMetadataRef.current.length);
      setCameraError('');
      setFlash(true);
      window.setTimeout(() => setFlash(false), 120);
      void triggerHaptic('light');
      return true;
    } catch (cause) {
      setCameraError(cause instanceof Error ? cause.message : 'Could not capture a sharp keyframe.');
      return false;
    } finally {
      captureInProgressRef.current = false;
    }
  }, []);

  const changeMode = useCallback((nextMode: CaptureMode) => {
    if (capturingRef.current) return;
    setMode(nextMode);
    captureModeRef.current = nextMode;
    setCameraError('');
  }, []);

  useEffect(() => {
    if (!isOpen || !isCapturing || isPaused) return;
    let animationFrame = 0;

    const tick = (now: number) => {
      animationFrame = window.requestAnimationFrame(tick);
      const speedWarningNow = angularVelocityRef.current > MAX_STABLE_ANGULAR_VELOCITY;
      if (speedWarningUiRef.current !== speedWarningNow) {
        speedWarningUiRef.current = speedWarningNow;
        setSpeedWarning(speedWarningNow);
      }
      if (!originLockedRef.current || !hasOrientationRef.current || !streamRef.current?.active) return;

      const relative = originQuatRef.current.clone().invert().multiply(filteredQuatRef.current);
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(relative).normalize();
      const yaw = Math.atan2(forward.x, -forward.z);
      const pitch = Math.asin(Math.max(-1, Math.min(1, forward.y)));

      if (previousYawRef.current !== null) {
        const delta = wrapAngle(yaw - previousYawRef.current);
        continuousYawRef.current += delta;
        if (ringDirectionRef.current === null && Math.abs(delta) > 0.006) {
          ringDirectionRef.current = Math.sign(delta);
        }
      }
      previousYawRef.current = yaw;

      if (now - lastCaptureAtRef.current < FRAME_INTERVAL_MS || captureInProgressRef.current) return;
      if (angularVelocityRef.current > MAX_STABLE_ANGULAR_VELOCITY) return;

      if (captureModeRef.current === 'splat') {
        if (frameMetadataRef.current.length >= MAX_SPLAT_FRAMES) return;
        void captureFrame(0, frameMetadataRef.current.length, yaw, pitch);
        return;
      }

      const ring = ringIndex;
      const targetPitch = ring === 1 ? 40 * DEG_TO_RAD : ring === 2 ? -40 * DEG_TO_RAD : 0;
      if (Math.abs(pitch - targetPitch) > MAX_PANORAMA_PITCH_ERROR) return;

      const direction = ringDirectionRef.current ?? 1;
      const progress = Math.max(0, (continuousYawRef.current - ringStartYawRef.current) * direction);
      const sliceAngle = (Math.PI * 2) / PANORAMA_SLICES;
      const slice = Math.round(progress / sliceAngle) - 1;
      if (
        slice < 0 ||
        slice >= PANORAMA_SLICES ||
        Math.abs(progress - (slice + 1) * sliceAngle) > 6 * DEG_TO_RAD ||
        ringSegmentsRef.current[ring].has(slice)
      ) return;

      void captureFrame(ring, slice, yaw, pitch).then((captured) => {
        if (!captured || !mountedRef.current) return;
        const updatedRingSegments = ringSegmentsRef.current[ring];
        updatedRingSegments.add(slice);
        setRingSegments(
          ringSegmentsRef.current.map((segments) =>
            Array.from({ length: PANORAMA_SLICES }, (_, index) => segments.has(index))
          )
        );
        if (updatedRingSegments.size === PANORAMA_SLICES && ring < PANORAMA_RING_COUNT - 1) {
          setRingIndex(ring + 1);
          ringStartYawRef.current = continuousYawRef.current;
          ringDirectionRef.current = null;
          previousYawRef.current = yaw;
          setToast(ring === 0 ? 'Ring 1 complete · tilt up for Ring 2' : 'Ring 2 complete · tilt down for Ring 3');
          window.setTimeout(() => setToast(''), 2600);
        }
      });
    };

    animationFrame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(animationFrame);
  }, [captureFrame, isCapturing, isOpen, isPaused, ringIndex]);

  const removeLastFrame = useCallback(() => {
    const last = frameMetadataRef.current.pop();
    if (!last) {
      resetTrackingOrigin();
      ringSegmentsRef.current = Array.from({ length: PANORAMA_RING_COUNT }, () => new Set<number>());
      setRingSegments(
        Array.from({ length: PANORAMA_RING_COUNT }, () => Array(PANORAMA_SLICES).fill(false))
      );
      setRingIndex(0);
      setToast('Capture origin reset');
      window.setTimeout(() => setToast(''), 1600);
      return;
    }

    if (captureModeRef.current === 'panorama') {
      ringSegmentsRef.current[last.ring].delete(last.slice);
      setRingSegments(
        ringSegmentsRef.current.map((segments) =>
          Array.from({ length: PANORAMA_SLICES }, (_, index) => segments.has(index))
        )
      );
      setRingIndex(last.ring);
      ringStartYawRef.current = continuousYawRef.current;
      ringDirectionRef.current = null;
    }
    setFrameCount(frameMetadataRef.current.length);
    setToast('Last frame removed');
    window.setTimeout(() => setToast(''), 1400);
  }, [resetTrackingOrigin]);

  const togglePause = useCallback(() => {
    if (!isCapturing) return;
    setIsPaused((paused) => !paused);
  }, [isCapturing]);

  const panoramaReady = ringSegments[0].filter(Boolean).length >= PANORAMA_SLICES;
  const canFinish = mode === 'splat'
    ? frameCount >= MIN_SPLAT_FRAMES
    : panoramaReady;

  const finishCapture = useCallback(() => {
    if (!canFinish) return;
    const frames = frameMetadataRef.current.map((entry) => entry.file);
    const media: CapturedMedia = {
      name: mode === 'splat' ? 'Guided 3D Splat Keyframes' : 'Guided 360° Panorama Keyframes',
      mimeType: 'image/jpeg',
      url: '',
      file: frames[0],
      keyframes: frames,
      keyframeAngles: frameMetadataRef.current.map(({ ring, slice, yaw, pitch }) => ({
        ring,
        slice,
        yaw,
        pitch,
      })),
      gps,
    };
    setIsCapturing(false);
    stopCamera();
    onCaptureComplete(media, mode);
  }, [canFinish, gps, mode, onCaptureComplete, stopCamera]);

  const closeCapture = useCallback(() => {
    setIsCapturing(false);
    stopCamera();
    onClose();
  }, [onClose, stopCamera]);

  const coaching = (() => {
    if (cameraError) return cameraError;
    if (isPaused) return 'Capture paused';
    if (speedWarning) return 'Slow down for sharp frames';
    if (!sensorReady) return 'Waiting for motion sensor · move device to begin';
    if (mode === 'splat') {
      if (frameCount <= 15) return 'Walk slowly along the walls, pointing inward';
      if (frameCount <= 35) return 'Curve smoothly around corners';
      if (frameCount <= 55) return 'Optional: angle slightly down for floor detail';
      return 'Perimeter capture is ready';
    }
    const pitch = Math.asin(
      Math.max(-1, Math.min(1, new THREE.Vector3(0, 0, -1).applyQuaternion(
        originQuatRef.current.clone().invert().multiply(filteredQuatRef.current)
      ).y))
    );
    const targetPitch = ringIndex === 1 ? 40 * DEG_TO_RAD : ringIndex === 2 ? -40 * DEG_TO_RAD : 0;
    if (sensorReady && Math.abs(pitch - targetPitch) > MAX_PANORAMA_PITCH_ERROR) {
      return pitch < targetPitch ? 'Tilt slightly up ↑' : 'Tilt slightly down ↓';
    }
    if (ringIndex === 1) return 'Tilt up & sweep 360°';
    if (ringIndex === 2) return 'Tilt down & sweep 360°';
    return 'Pan slowly right →';
  })();

  const currentRingCount = ringSegments[ringIndex]?.filter(Boolean).length ?? 0;
  const progressValue = mode === 'splat'
    ? `${frameCount} / ${MAX_SPLAT_FRAMES}`
    : `${currentRingCount} / ${PANORAMA_SLICES}`;

  if (!isOpen) return null;

  const debugVisible = !cameraPlaying;

  return (
    <div className="fixed inset-0 z-[120] overflow-hidden bg-transparent text-white">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className="fixed inset-0 z-0 h-full w-full object-cover"
        onPlaying={() => setCameraPlaying(true)}
        onError={() => {
          setCameraPlaying(false);
          setDiagnosticError('VideoError: Camera stream could not be rendered.');
          setCameraError('Camera stream could not be rendered. Retry the camera or upload a video.');
        }}
      />
      <canvas ref={canvasRef} className="hidden" />
      <div className="pointer-events-none absolute inset-0 z-[1] bg-gradient-to-b from-black/60 via-transparent to-black/65" />

      {!isCapturing && (
        <div className="absolute left-3 right-3 top-3 z-20 flex items-center justify-between px-1 pt-[max(1rem,env(safe-area-inset-top))]">
          <div className="rounded-full border border-white/10 bg-[#151518]/80 px-3 py-1.5 text-xs font-medium tabular-nums text-white/90 backdrop-blur-xl">
            {mode === 'splat' ? `${frameCount} / ${MAX_SPLAT_FRAMES}` : `${frameCount} / ${PANORAMA_RING_COUNT * PANORAMA_SLICES}`}
          </div>
          <button
            type="button"
            onClick={closeCapture}
            className="flex h-10 w-10 items-center justify-center rounded-full border border-white/10 bg-[#151518]/80 text-white backdrop-blur-xl"
            aria-label="Close guided capture"
          >
            <X size={18} />
          </button>
        </div>
      )}

      <div
        className={`absolute left-0 right-0 top-[calc(max(1rem,env(safe-area-inset-top))+3.75rem)] z-20 flex justify-center transition-opacity duration-300 ${
          isCapturing ? 'pointer-events-none opacity-0' : 'opacity-100'
        }`}
      >
        <div className="flex rounded-full border border-white/10 bg-[#151518]/80 p-1 backdrop-blur-xl">
          <button
            type="button"
            onClick={() => changeMode('splat')}
            className={`rounded-full px-4 py-2 text-xs font-semibold transition-colors ${
              mode === 'splat' ? 'bg-[#F4F4F5] text-[#09090B]' : 'text-white/65'
            }`}
          >
            3D Splat Room
          </button>
          <button
            type="button"
            onClick={() => changeMode('panorama')}
            className={`rounded-full px-4 py-2 text-xs font-semibold transition-colors ${
              mode === 'panorama' ? 'bg-[#F4F4F5] text-[#09090B]' : 'text-white/65'
            }`}
          >
            360° Panorama
          </button>
        </div>
      </div>

      {isCapturing && (
        <div className="absolute left-4 right-4 top-[max(1rem,env(safe-area-inset-top))] z-20 pt-1">
          <div className="flex items-center justify-between gap-4">
            <span className="rounded-full border border-white/10 bg-[#151518]/75 px-3 py-1.5 text-xs font-semibold tabular-nums backdrop-blur-xl">
              {progressValue}
            </span>
            <span className="text-[11px] font-medium uppercase tracking-[0.18em] text-white/65">
              {mode === 'splat' ? 'Perimeter scan' : `Ring ${ringIndex + 1} of 3`}
            </span>
          </div>
          {mode === 'panorama' ? (
            <div className="mt-3 flex gap-1">
              {ringSegments[ringIndex].map((captured, index) => (
                <span
                  key={`${ringIndex}-${index}`}
                  className={`h-1 flex-1 rounded-full transition-colors ${
                    captured ? 'bg-emerald-300' : 'bg-white/20'
                  }`}
                />
              ))}
            </div>
          ) : (
            <div className="mt-3 h-1 overflow-hidden rounded-full bg-white/15">
              <div
                className={`h-full rounded-full transition-[width,background-color] duration-300 ${
                  speedWarning ? 'bg-amber-400' : 'bg-emerald-300'
                }`}
                style={{ width: `${Math.min(100, (frameCount / MAX_SPLAT_FRAMES) * 100)}%` }}
              />
            </div>
          )}
        </div>
      )}

      {!cameraPlaying && !isCapturing && (
        <div className="absolute inset-x-5 top-1/2 z-20 mx-auto max-w-sm -translate-y-1/2 rounded-3xl border border-white/10 bg-[#111113]/75 p-5 text-center shadow-2xl backdrop-blur-xl">
          <div className="text-sm font-semibold text-white">Camera preview</div>
          <p className="mt-2 text-xs leading-5 text-white/60">
            Start capture to enable the camera and lock the scan origin.
          </p>
          {cameraError && (
            <p className="mt-3 rounded-xl bg-red-500/10 px-3 py-2 text-left text-xs leading-5 text-red-200">
              {cameraError}
            </p>
          )}
        </div>
      )}

      {isCapturing && (
        <>
          <div className="absolute left-0 right-0 top-1/2 z-20 -translate-y-1/2 px-5">
            <div className={`mx-auto w-fit rounded-full border px-4 py-2 text-center text-xs font-medium backdrop-blur-xl ${
              speedWarning
                ? 'border-amber-300/30 bg-[#151518]/80 text-amber-100'
                : 'border-white/10 bg-[#151518]/65 text-white/85'
            }`}>
              {coaching}
            </div>
            {speedWarning && (
              <div className="mt-2 text-center text-[10px] font-medium uppercase tracking-widest text-amber-200/75">
                Slow down
              </div>
            )}
          </div>

          {mode === 'panorama' && (
            <div className="pointer-events-none absolute left-1/2 top-[58%] z-10 h-24 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/10">
              <span className="absolute left-1/2 top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/65 bg-white/15" />
            </div>
          )}

          {mode === 'splat' && (
            <div className="absolute bottom-[calc(6.75rem+env(safe-area-inset-bottom))] left-6 right-6 z-20">
              <div className="mb-2 flex items-center justify-between text-[10px] font-medium uppercase tracking-widest text-white/60">
                <span>Walking pace</span>
                <span className={speedWarning ? 'text-amber-200' : 'text-emerald-100'}>
                  {speedWarning ? 'Slow down' : 'Steady'}
                </span>
              </div>
              <div className="h-[2px] overflow-hidden rounded-full bg-white/15">
                <div className={`h-full w-full transition-colors ${
                  speedWarning ? 'bg-amber-300' : 'bg-emerald-200'
                }`} />
              </div>
            </div>
          )}
        </>
      )}

      {toast && (
        <div className="pointer-events-none absolute left-1/2 top-[calc(max(1rem,env(safe-area-inset-top))+7.5rem)] z-30 -translate-x-1/2 rounded-full border border-white/10 bg-[#151518]/85 px-4 py-2 text-xs font-medium text-white shadow-xl backdrop-blur-xl">
          {toast}
        </div>
      )}

      {flash && (
        <div className="pointer-events-none fixed inset-3 z-30 rounded-[28px] border-2 border-white/80 shadow-[0_0_30px_rgba(255,255,255,0.28)] transition-opacity duration-150" />
      )}

      {debugVisible && (
        <div className="absolute bottom-28 left-3 right-3 z-30 mx-auto max-w-lg rounded-xl border border-white/10 bg-[#101012]/85 p-3 font-mono text-[10px] leading-4 text-white/75 backdrop-blur-xl">
          <div>Protocol: {window.location.protocol} · isSecureContext: {String(window.isSecureContext)}</div>
          <div>mediaDevices: {String(!!navigator.mediaDevices)}</div>
          <div>videoRef mounted: {String(!!videoRef.current)}</div>
          <div>
            stream active: {String(cameraDiagnostics.streamActive)} · {cameraDiagnostics.videoWidth} × {cameraDiagnostics.videoHeight}
          </div>
          <div>sensor: {sensorReady ? 'relative orientation active' : 'waiting for motion sensor'}</div>
          <div>Exact Error: {diagnosticError || cameraError || 'none'}</div>
          {cameraError && (
            <div className="mt-2 flex gap-2 font-sans">
              <button
                type="button"
                onClick={() => void startCapture()}
                disabled={cameraStarting}
                className="rounded-full bg-white px-3 py-1.5 font-semibold text-black disabled:opacity-50"
              >
                {cameraStarting ? 'Starting…' : 'Retry Camera'}
              </button>
              <button
                type="button"
                onClick={onUseFallback}
                className="rounded-full border border-white/20 px-3 py-1.5 font-semibold text-white"
              >
                Use Demo Camera / Upload Video
              </button>
            </div>
          )}
        </div>
      )}

      <div className="absolute bottom-0 left-0 right-0 z-20 px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        {!isCapturing ? (
          <button
            type="button"
            onClick={() => void startCapture()}
            disabled={cameraStarting}
            className="mx-auto flex min-h-14 items-center justify-center gap-3 rounded-full bg-[#F4F4F5] px-8 text-sm font-bold text-[#09090B] shadow-[0_8px_32px_rgba(0,0,0,0.32)] transition-transform active:scale-[0.98] disabled:opacity-60"
          >
            <span className="h-3 w-3 rounded-full bg-red-500" />
            {cameraStarting ? 'Starting camera…' : 'Start Capture'}
          </button>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={removeLastFrame}
              className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-white/10 bg-[#151518]/85 text-white backdrop-blur-xl"
              aria-label={frameCount > 0 ? 'Undo last captured frame' : 'Recenter scan'}
            >
              <RotateCcw size={18} />
            </button>

            <button
              type="button"
              onClick={togglePause}
              className="relative flex h-14 w-14 shrink-0 items-center justify-center rounded-full border border-white/25 bg-[#151518]/90 text-white shadow-xl backdrop-blur-xl"
              aria-label={isPaused ? 'Resume capture' : 'Pause capture'}
            >
              <svg className="absolute inset-0 h-full w-full -rotate-90" viewBox="0 0 56 56" aria-hidden="true">
                <circle cx="28" cy="28" r="25" fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="2" />
                <circle
                  cx="28"
                  cy="28"
                  r="25"
                  fill="none"
                  stroke="#F4F4F5"
                  strokeWidth="2"
                  strokeDasharray={`${(mode === 'splat'
                    ? Math.min(1, frameCount / MAX_SPLAT_FRAMES)
                    : Math.min(1, frameCount / (PANORAMA_RING_COUNT * PANORAMA_SLICES))) * 157} 157`}
                  strokeLinecap="round"
                />
              </svg>
              {isPaused ? <Play size={18} fill="currentColor" /> : <Pause size={18} fill="currentColor" />}
            </button>

            <button
              type="button"
              onClick={finishCapture}
              disabled={!canFinish}
              className={`min-h-12 min-w-[6.25rem] shrink-0 rounded-full px-4 text-sm font-bold transition-colors ${
                canFinish
                  ? 'bg-[#F4F4F5] text-[#09090B]'
                  : 'bg-[#1E1E22] text-zinc-500'
              }`}
            >
              {canFinish ? `Done (${frameCount})` : `Done · ${mode === 'splat' ? MIN_SPLAT_FRAMES : MIN_PANORAMA_FRAMES}+`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
