import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, Pause, Play, RotateCcw, X } from 'lucide-react';
import * as THREE from 'three';
import {
  requestCameraCapturePermission,
  requestMotionPermission,
  triggerHaptic,
  type CapturedMedia,
} from '../services/nativeBridge';
import type { BranchCaptureMarker, GeoCoordinates } from '../types/walkthrough';

interface GuidedCaptureProps {
  isOpen: boolean;
  onClose: () => void;
  onUseFallback: () => void;
  onCaptureComplete: (media: CapturedMedia, mode: 'splat' | 'branching') => void;
  gps?: GeoCoordinates;
}

interface TargetPoint {
  id: string;
  direction: THREE.Vector3;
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

    const vectorLength = Math.sqrt(
      this.delta.x * this.delta.x +
      this.delta.y * this.delta.y +
      this.delta.z * this.delta.z
    );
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
      const axis = new THREE.Vector3(
        filteredRates[0] / speed,
        filteredRates[1] / speed,
        filteredRates[2] / speed
      );
      this.integratedDelta.setFromAxisAngle(axis, speed * dt);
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
const SNAP_ANGLE = 6 * DEG_TO_RAD;
const STABILITY_DURATION_MS = 350;
const MAX_STABLE_ANGULAR_VELOCITY = 18 * DEG_TO_RAD;
const FORWARD = new THREE.Vector3(0, 0, -1);
const WORLD_UP = new THREE.Vector3(0, 1, 0);
const SCREEN_AXIS = new THREE.Vector3(0, 0, 1);
const MAX_SPLAT_TARGETS = 20;
const MIN_SPLAT_FRAMES = 12;
const MIN_BRANCH_SECONDS = 5;

function createSplatTargets(): TargetPoint[] {
  const targets: TargetPoint[] = [];
  const addRing = (prefix: string, count: number, pitch: number, yawOffset = 0) => {
    for (let index = 0; index < count; index += 1) {
      const yaw = (index * 360) / count + yawOffset;
      const pitchRadians = pitch * DEG_TO_RAD;
      const yawRadians = yaw * DEG_TO_RAD;
      const horizontalRadius = Math.cos(pitchRadians);
      targets.push({
        id: `${prefix}-${index}`,
        direction: new THREE.Vector3(
          Math.sin(yawRadians) * horizontalRadius,
          Math.sin(pitchRadians),
          -Math.cos(yawRadians) * horizontalRadius
        ).normalize(),
      });
    }
  };
  addRing('h', 12, 0);
  addRing('u', 4, 35, 22.5);
  addRing('l', 4, -35, 22.5);
  return targets;
}

function getRecordingMimeType(): string {
  const preferred = ['video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
  return preferred.find((mimeType) => MediaRecorder.isTypeSupported(mimeType)) ?? '';
}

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

export const GuidedCapture: React.FC<GuidedCaptureProps> = ({
  isOpen,
  onClose,
  onUseFallback,
  onCaptureComplete,
  gps,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const isMountedRef = useRef(false);
  const isOpenRef = useRef(isOpen);
  const cameraRequestIdRef = useRef(0);
  const sensorRef = useRef<RelativeOrientationSensorLike | null>(null);
  const targetNodesRef = useRef(new Map<string, HTMLDivElement>());
  const arrowRef = useRef<HTMLDivElement | null>(null);
  const reticleRef = useRef<HTMLDivElement | null>(null);
  const coachingRef = useRef<HTMLSpanElement | null>(null);
  const horizonRef = useRef<HTMLDivElement | null>(null);
  const completedRef = useRef(new Set<string>());
  const keyframesRef = useRef<File[]>([]);
  const capturedTargetIdsRef = useRef<string[]>([]);
  const branchMarkersRef = useRef<BranchCaptureMarker[]>([]);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recorderChunksRef = useRef<Blob[]>([]);
  const recorderStartedAtRef = useRef<number | null>(null);
  const pendingProcessRef = useRef(false);
  const originQuatRef = useRef(new THREE.Quaternion());
  const targetQuatRef = useRef(new THREE.Quaternion());
  const smoothedQuatRef = useRef(new THREE.Quaternion());
  const filterRef = useRef(new OneEuroQuaternionFilter());
  const hasOrientationRef = useRef(false);
  const originLockedRef = useRef(false);
  const originPendingRef = useRef(false);
  const primarySensorActiveRef = useRef(false);
  const speedWarningRef = useRef(false);
  const angularVelocityRef = useRef(0);
  const lastFilteredQuatRef = useRef<THREE.Quaternion | null>(null);
  const fallbackDeviceQuatRef = useRef(new THREE.Quaternion());
  const fallbackMotionTimeRef = useRef(0);
  const stabilityTargetRef = useRef<string | null>(null);
  const stabilityStartRef = useRef<number | null>(null);
  const lockRef = useRef(false);
  const startedRef = useRef(false);

  const [mode, setMode] = useState<'splat' | 'branching'>('splat');
  const [isScanning, setIsScanning] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [activeTargetIndex, setActiveTargetIndex] = useState(0);
  const [completed, setCompleted] = useState<Set<string>>(new Set());
  const [branchMarkers, setBranchMarkers] = useState<BranchCaptureMarker[]>([]);
  const [toast, setToast] = useState('');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [recordedMedia, setRecordedMedia] = useState<CapturedMedia | null>(null);
  const [error, setError] = useState('');
  const [speedWarning, setSpeedWarning] = useState(false);
  const [sensorReady, setSensorReady] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [cameraPlaying, setCameraPlaying] = useState(false);
  const [cameraDiagnosticError, setCameraDiagnosticError] = useState('');
  const [cameraDiagnostics, setCameraDiagnostics] = useState({
    videoWidth: 0,
    videoHeight: 0,
    streamActive: false,
  });

  isOpenRef.current = isOpen;

  const targets = useMemo(createSplatTargets, []);
  const activeTargets = useMemo(
    () => mode === 'splat' ? targets.slice(activeTargetIndex, activeTargetIndex + 2) : [],
    [mode, targets, activeTargetIndex]
  );
  const activeTarget = activeTargets[0];
  const canProcess = mode === 'splat'
    ? completed.size >= MIN_SPLAT_FRAMES
    : Boolean(
        (recordedMedia && (recordedMedia.durationSeconds ?? 0) >= MIN_BRANCH_SECONDS) ||
        (isRecording && elapsedSeconds >= MIN_BRANCH_SECONDS)
      );

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    isMountedRef.current = true;
    let previousSampleTime = 0;
    hasOrientationRef.current = false;
    originLockedRef.current = false;
    originPendingRef.current = false;
    primarySensorActiveRef.current = false;
    speedWarningRef.current = false;
    angularVelocityRef.current = 0;
    lastFilteredQuatRef.current = null;
    fallbackMotionTimeRef.current = 0;
    fallbackDeviceQuatRef.current.identity();
    targetQuatRef.current.identity();
    smoothedQuatRef.current.identity();
    originQuatRef.current.identity();
    filterRef.current = new OneEuroQuaternionFilter();
    completedRef.current = new Set();
    keyframesRef.current = [];
    capturedTargetIdsRef.current = [];
    branchMarkersRef.current = [];
    startedRef.current = false;
    lockRef.current = false;
    setSensorReady(false);
    setSpeedWarning(false);
    setIsScanning(false);
    setIsRecording(false);
    setIsPaused(false);
    setActiveTargetIndex(0);
    setCompleted(new Set());
    setBranchMarkers([]);
    setElapsedSeconds(0);
    setRecordedMedia(null);
    setCameraStarting(false);
    setCameraPlaying(false);
    setCameraDiagnosticError('');
    setError('');

    const updateOrientation = (quaternion: THREE.Quaternion) => {
      const now = performance.now();
      const dt = previousSampleTime ? Math.max(0.001, Math.min(0.1, (now - previousSampleTime) / 1000)) : 1 / 60;
      previousSampleTime = now;
      targetQuatRef.current.copy(quaternion).normalize();
      const filtered = filterRef.current.update(targetQuatRef.current, dt);
      smoothedQuatRef.current.copy(filtered);
      const firstOrientation = !hasOrientationRef.current;
      hasOrientationRef.current = true;
      if (firstOrientation) setSensorReady(true);

      if (originPendingRef.current) {
        originQuatRef.current.copy(filtered);
        originPendingRef.current = false;
      }

      const previous = lastFilteredQuatRef.current;
      if (previous) {
        angularVelocityRef.current = previous.angleTo(filtered) / dt;
        const warning = angularVelocityRef.current > 55 * DEG_TO_RAD;
        if (speedWarningRef.current !== warning) {
          speedWarningRef.current = warning;
          setSpeedWarning(warning);
        }
      }
      lastFilteredQuatRef.current = filtered.clone();
    };

    const cameraOffset = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(1, 0, 0),
      -Math.PI / 2
    );
    const screenQuaternion = new THREE.Quaternion();
    const sensorQuaternion = new THREE.Quaternion();
    const deltaQuaternion = new THREE.Quaternion();
    const tiltCorrection = new THREE.Quaternion();
    const gravityWorld = new THREE.Vector3();
    const incrementEuler = new THREE.Euler();

    const getScreenAngle = () => {
      const legacyOrientation = (window as Window & { orientation?: number }).orientation;
      return (window.screen.orientation?.angle ?? legacyOrientation ?? 0) * DEG_TO_RAD;
    };

    const handleMotion = (event: DeviceMotionEvent) => {
      if (cancelled || primarySensorActiveRef.current) return;
      const now = event.timeStamp || performance.now();
      const dt = fallbackMotionTimeRef.current
        ? Math.max(0.001, Math.min(0.1, (now - fallbackMotionTimeRef.current) / 1000))
        : 1 / 60;
      fallbackMotionTimeRef.current = now;

      const rate = event.rotationRate;
      if (rate?.alpha != null && rate.beta != null && rate.gamma != null) {
        incrementEuler.set(
          rate.beta * DEG_TO_RAD * dt,
          rate.gamma * DEG_TO_RAD * dt,
          rate.alpha * DEG_TO_RAD * dt,
          'XYZ'
        );
        deltaQuaternion.setFromEuler(incrementEuler);
        fallbackDeviceQuatRef.current.multiply(deltaQuaternion).normalize();
      }

      const acceleration = event.accelerationIncludingGravity;
      if (
        acceleration?.x != null &&
        acceleration.y != null &&
        acceleration.z != null
      ) {
        gravityWorld
          .set(acceleration.x, acceleration.y, acceleration.z)
          .applyQuaternion(fallbackDeviceQuatRef.current);
        if (gravityWorld.lengthSq() > 0.01) {
          gravityWorld.normalize();
          if (gravityWorld.dot(WORLD_UP) < 0) gravityWorld.negate();
          tiltCorrection.setFromUnitVectors(gravityWorld, WORLD_UP);
          fallbackDeviceQuatRef.current.premultiply(tiltCorrection).normalize();
        }
      }

      sensorQuaternion.copy(fallbackDeviceQuatRef.current).multiply(cameraOffset);
      screenQuaternion.setFromAxisAngle(SCREEN_AXIS, -getScreenAngle());
      sensorQuaternion.multiply(screenQuaternion).normalize();
      updateOrientation(sensorQuaternion);
    };

    window.addEventListener('devicemotion', handleMotion);

    const SensorConstructor = (
      window as Window & {
        RelativeOrientationSensor?: RelativeOrientationSensorConstructor;
      }
    ).RelativeOrientationSensor;

    if (SensorConstructor) {
      try {
        const sensor = new SensorConstructor({ frequency: 60 });
        sensor.onreading = () => {
          const reading = sensor.quaternion;
          if (!reading || reading.length < 4 || cancelled) return;
          primarySensorActiveRef.current = true;
          sensorQuaternion.set(reading[0], reading[1], reading[2], reading[3]);
          sensorQuaternion.multiply(cameraOffset);
          screenQuaternion.setFromAxisAngle(SCREEN_AXIS, -getScreenAngle());
          sensorQuaternion.multiply(screenQuaternion).normalize();
          updateOrientation(sensorQuaternion);
        };
        sensor.onerror = () => {
          primarySensorActiveRef.current = false;
          sensor.stop();
        };
        sensorRef.current = sensor;
        sensor.start();
      } catch {
        primarySensorActiveRef.current = false;
      }
    }

    return () => {
      cancelled = true;
      isMountedRef.current = false;
      cameraRequestIdRef.current += 1;
      window.removeEventListener('devicemotion', handleMotion);
      sensorRef.current?.stop();
      sensorRef.current = null;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
      if (recorderRef.current?.state !== 'inactive') recorderRef.current?.stop();
      recorderRef.current = null;
      startedRef.current = false;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const updateDiagnostics = () => {
      const video = videoRef.current;
      setCameraDiagnostics({
        videoWidth: video?.videoWidth ?? 0,
        videoHeight: video?.videoHeight ?? 0,
        streamActive: streamRef.current?.active ?? false,
      });
      setCameraPlaying(Boolean(
        video &&
        !video.paused &&
        video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        video.videoWidth > 0
      ));
    };
    updateDiagnostics();
    const interval = window.setInterval(updateDiagnostics, 500);
    return () => window.clearInterval(interval);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !isScanning) return;
    let animationFrame = 0;
    const inverseCameraQuat = new THREE.Quaternion();
    const worldDirection = new THREE.Vector3();
    const localDirection = new THREE.Vector3();
    const cameraUp = new THREE.Vector3();
    const projectedDirection = new THREE.Vector3();
    const tick = () => {
      animationFrame = window.requestAnimationFrame(tick);
      if (!hasOrientationRef.current) return;

      inverseCameraQuat.copy(smoothedQuatRef.current).invert();
      if (mode !== 'splat' || !activeTarget) {
        if (horizonRef.current) {
          cameraUp.set(0, 1, 0).applyQuaternion(inverseCameraQuat);
          horizonRef.current.style.transform = `rotate(${Math.atan2(cameraUp.x, cameraUp.y)}rad)`;
        }
        if (coachingRef.current) {
          coachingRef.current.textContent = speedWarningRef.current
            ? 'Slow down'
            : mode === 'branching' && isRecording
              ? 'Walk steadily'
              : 'Ready to record';
        }
        return;
      }
      if (!originLockedRef.current || isPaused) return;

      const focalLength = (window.innerHeight / 2) / Math.tan(30 * DEG_TO_RAD);
      const centerX = window.innerWidth / 2;
      const centerY = window.innerHeight / 2;

      activeTargets.forEach((target, index) => {
        const node = targetNodesRef.current.get(target.id);
        if (!node) return;
        worldDirection.copy(target.direction).applyQuaternion(originQuatRef.current);
        localDirection.copy(worldDirection).applyQuaternion(inverseCameraQuat);
        const inFront = localDirection.z < -0.2;
        const x = centerX + (localDirection.x * focalLength) / -localDirection.z;
        const y = centerY - (localDirection.y * focalLength) / -localDirection.z;
        const visible =
          inFront &&
          x >= -24 &&
          x <= window.innerWidth + 24 &&
          y >= -24 &&
          y <= window.innerHeight + 24;
        node.style.visibility = visible ? 'visible' : 'hidden';
        node.style.opacity = index === 0 ? '1' : '0.32';
        if (visible) {
          node.style.transform =
            `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%) scale(${index === 0 ? 1 : 0.8})`;
        }

        if (index === 0) {
          projectedDirection.copy(localDirection);
          const angle = localDirection.angleTo(FORWARD);
          const stable = angle <= SNAP_ANGLE &&
            angularVelocityRef.current <= MAX_STABLE_ANGULAR_VELOCITY &&
            !speedWarningRef.current;

          if (reticleRef.current) {
            if (stable && stabilityTargetRef.current === target.id && stabilityStartRef.current !== null) {
              const progress = Math.min(
                100,
                ((performance.now() - stabilityStartRef.current) / STABILITY_DURATION_MS) * 100
              );
              reticleRef.current.style.background =
                `conic-gradient(#f4f4f5 ${progress}%, rgba(255,255,255,.12) ${progress}% 100%)`;
            } else {
              reticleRef.current.style.background = 'transparent';
            }
          }

          if (stable) {
            if (stabilityTargetRef.current !== target.id) {
              stabilityTargetRef.current = target.id;
              stabilityStartRef.current = performance.now();
            } else if (
              stabilityStartRef.current !== null &&
              performance.now() - stabilityStartRef.current >= STABILITY_DURATION_MS
            ) {
              stabilityTargetRef.current = null;
              stabilityStartRef.current = null;
              lockRef.current = true;
              void captureSplatFrame(target.id);
            }
          } else {
            stabilityTargetRef.current = null;
            stabilityStartRef.current = null;
          }
        }
      });

      const arrow = arrowRef.current;
      if (arrow) {
        const arrowDirection = Math.atan2(-projectedDirection.y, projectedDirection.x);
        const targetAngle = projectedDirection.angleTo(FORWARD);
        arrow.style.visibility = targetAngle <= SNAP_ANGLE ? 'hidden' : 'visible';
        arrow.style.transform =
          `translate3d(${centerX + Math.cos(arrowDirection) * 70}px, ${centerY + Math.sin(arrowDirection) * 70}px, 0) translate(-50%, -50%) rotate(${arrowDirection}rad)`;
      }

      const horizon = horizonRef.current;
      if (horizon) {
        cameraUp.set(0, 1, 0).applyQuaternion(inverseCameraQuat);
        horizon.style.transform = `rotate(${Math.atan2(cameraUp.x, cameraUp.y)}rad)`;
      }

      if (coachingRef.current) {
        coachingRef.current.textContent = speedWarningRef.current
          ? 'Slow down'
          : projectedDirection.angleTo(FORWARD) <= SNAP_ANGLE
            ? 'Hold steady...'
            : 'Follow the chevron';
      }
    };

    animationFrame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(animationFrame);
  }, [isOpen, isScanning, mode, activeTarget, activeTargets, isPaused, isRecording]);

  useEffect(() => {
    if (!isRecording) return;
    const interval = window.setInterval(() => {
      if (recorderStartedAtRef.current !== null) {
        setElapsedSeconds((performance.now() - recorderStartedAtRef.current) / 1000);
      }
    }, 200);
    return () => window.clearInterval(interval);
  }, [isRecording]);

  const captureSplatFrame = async (targetId: string) => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !lockRef.current) {
      lockRef.current = false;
      return;
    }
    canvas.width = 1920;
    canvas.height = 1080;
    const context = canvas.getContext('2d');
    if (!context || video.readyState < 2) {
      lockRef.current = false;
      return;
    }
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.94));
    if (!blob) {
      lockRef.current = false;
      return;
    }

    keyframesRef.current.push(
      new File([blob], `splat_keyframe_${keyframesRef.current.length + 1}.jpg`, { type: 'image/jpeg' })
    );
    capturedTargetIdsRef.current.push(targetId);
    completedRef.current = new Set(completedRef.current).add(targetId);
    setCompleted(new Set(completedRef.current));
    setActiveTargetIndex((index) => Math.min(targets.length, index + 1));
    void triggerHaptic('light');
    window.setTimeout(() => { lockRef.current = false; }, 250);
  };

  const startSession = async () => {
    if (startedRef.current) return;
    startedRef.current = true;
    const requestId = cameraRequestIdRef.current + 1;
    cameraRequestIdRef.current = requestId;
    setError('');
    setCameraDiagnosticError('');
    setCameraStarting(true);
    setCameraPlaying(false);
    const requestWasCancelled = () =>
      !isMountedRef.current ||
      !isOpenRef.current ||
      cameraRequestIdRef.current !== requestId;

    if (hasOrientationRef.current) {
      originQuatRef.current.copy(smoothedQuatRef.current);
    } else {
      originPendingRef.current = true;
    }
    originLockedRef.current = true;

    try {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        throw new Error(CAMERA_SECURE_CONTEXT_ERROR);
      }

      await requestCameraCapturePermission();
      if (requestWasCancelled()) return;
      await requestMotionPermission();
      if (requestWasCancelled()) return;

      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      const stream = await openCameraStream();
      if (requestWasCancelled()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) {
        throw new Error('Camera preview is unavailable. Close and reopen Guided Capture.');
      }
      video.autoplay = true;
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      try {
        await video.play();
        await waitForVideoMetadata(video);
      } catch (playError) {
        throw playError;
      }
      if (requestWasCancelled()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      setIsScanning(true);
      setCameraPlaying(true);
      if (mode === 'branching') {
        if (!('MediaRecorder' in window)) {
          throw new Error('Continuous recording is not supported on this device.');
        }
        const mimeType = getRecordingMimeType();
        const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
        recorderChunksRef.current = [];
        recorderStartedAtRef.current = performance.now();
        recorder.ondataavailable = (event) => {
          if (event.data.size) recorderChunksRef.current.push(event.data);
        };
        recorder.onerror = () => setError('Video recording stopped unexpectedly.');
        recorder.onstop = () => {
          const durationSeconds = recorderStartedAtRef.current === null
            ? elapsedSeconds
            : (performance.now() - recorderStartedAtRef.current) / 1000;
          const blob = new Blob(recorderChunksRef.current, {
            type: recorder.mimeType || mimeType || 'video/webm',
          });
          if (blob.size > 0) {
            const extension = blob.type.includes('mp4') ? 'mp4' : 'webm';
            const file = new File([blob], `branch_path_${Date.now()}.${extension}`, { type: blob.type });
            const media: CapturedMedia = {
              name: file.name,
              url: URL.createObjectURL(blob),
              file,
              mimeType: blob.type,
              gps,
              branchMarkers: [...branchMarkersRef.current],
              durationSeconds,
            };
            setRecordedMedia(media);
            if (pendingProcessRef.current) {
              pendingProcessRef.current = false;
              onCaptureComplete(media, 'branching');
            }
          } else if (pendingProcessRef.current) {
            pendingProcessRef.current = false;
            setError('The recording did not contain any video data.');
          }
          setElapsedSeconds(durationSeconds);
          setIsRecording(false);
          recorderRef.current = null;
        };
        recorderRef.current = recorder;
        recorder.start(250);
        setIsRecording(true);
      }
    } catch (err) {
      if (requestWasCancelled()) return;
      startedRef.current = false;
      originLockedRef.current = false;
      originPendingRef.current = false;
      setIsScanning(false);
      setCameraPlaying(false);
      setCameraDiagnosticError(exactError(err));
      setError(cameraErrorMessage(err));
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
    } finally {
      if (!requestWasCancelled()) setCameraStarting(false);
    }
  };

  const toggleShutter = async () => {
    if (!isScanning) {
      await startSession();
      return;
    }
    if (mode === 'splat') {
      setIsPaused((paused) => !paused);
      return;
    }
    if (isRecording) {
      if (recorderRef.current?.state !== 'inactive') recorderRef.current?.stop();
      return;
    }
    if (!recordedMedia) setError('Recording has not started.');
  };

  const markIntersection = (direction: BranchCaptureMarker['direction']) => {
    if (!isRecording || recorderStartedAtRef.current === null) return;
    const time = (performance.now() - recorderStartedAtRef.current) / 1000;
    const label = direction === 'left'
      ? 'Branch Left'
      : direction === 'right'
        ? 'Branch Right'
        : 'Continue Straight';
    const marker: BranchCaptureMarker = {
      id: `intersection-${Date.now()}-${branchMarkersRef.current.length}`,
      time,
      direction,
      label,
    };
    branchMarkersRef.current = [...branchMarkersRef.current, marker];
    setBranchMarkers([...branchMarkersRef.current]);
    setToast(`Intersection marked at ${time.toFixed(1)}s`);
    window.setTimeout(() => setToast(''), 1800);
    void triggerHaptic('light');
  };

  const undoOrRecenter = () => {
    if (mode === 'branching') {
      if (!branchMarkersRef.current.length) return;
      branchMarkersRef.current = branchMarkersRef.current.slice(0, -1);
      setBranchMarkers([...branchMarkersRef.current]);
      setRecordedMedia((media) => media
        ? { ...media, branchMarkers: [...branchMarkersRef.current] }
        : media);
      void triggerHaptic('selection');
      return;
    }

    const targetId = capturedTargetIdsRef.current.pop();
    keyframesRef.current.pop();
    if (targetId) {
      completedRef.current.delete(targetId);
      setCompleted(new Set(completedRef.current));
      setActiveTargetIndex(Math.max(0, targets.findIndex((target) => target.id === targetId)));
    } else if (hasOrientationRef.current) {
      originQuatRef.current.copy(smoothedQuatRef.current);
      originLockedRef.current = true;
    }
    void triggerHaptic('selection');
  };

  const recenterScan = () => {
    if (!hasOrientationRef.current) return;
    originQuatRef.current.copy(smoothedQuatRef.current);
    originLockedRef.current = true;
    keyframesRef.current = [];
    capturedTargetIdsRef.current = [];
    completedRef.current = new Set();
    setCompleted(new Set());
    setActiveTargetIndex(0);
    stabilityTargetRef.current = null;
    stabilityStartRef.current = null;
    void triggerHaptic('selection');
  };

  const processCapture = () => {
    if (!canProcess) return;
    if (mode === 'branching') {
      if (isRecording) {
        pendingProcessRef.current = true;
        if (recorderRef.current?.state !== 'inactive') recorderRef.current?.stop();
      } else if (recordedMedia) {
        onCaptureComplete(recordedMedia, 'branching');
      }
      return;
    }
    const frames = keyframesRef.current;
    if (!frames.length) return;
    onCaptureComplete({
      name: `guided_splat_${Date.now()}.jpgset`,
      url: URL.createObjectURL(frames[0]),
      mimeType: 'application/x-walkthrough-keyframes',
      gps,
      keyframes: frames,
    }, 'splat');
  };

  const closeCapture = () => {
    pendingProcessRef.current = false;
    if (recorderRef.current) {
      recorderRef.current.onstop = null;
    }
    if (recorderRef.current?.state !== 'inactive') recorderRef.current?.stop();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    startedRef.current = false;
    originLockedRef.current = false;
    onClose();
  };

  if (!isOpen) return null;

  const durationForTimeline = Math.max(elapsedSeconds, 1);
  const canTag = mode === 'branching' && isRecording;
  const shutterLabel = !isScanning
    ? cameraStarting ? 'Starting Camera' : 'Start Scan'
    : mode === 'splat'
      ? isPaused ? 'Resume Scan' : 'Pause Scan'
      : isRecording ? 'Stop Recording' : 'Recording Saved';
  return (
    <div className="fixed inset-0 z-[80] overflow-hidden bg-transparent text-white">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        onPlaying={() => setCameraPlaying(true)}
        onPause={() => setCameraPlaying(false)}
        onError={() => {
          const videoError = videoRef.current?.error;
          if (videoError) {
            const detail = `MediaError ${videoError.code}: ${videoError.message || 'Video playback failed.'}`;
            setCameraDiagnosticError(detail);
            setError(detail);
          }
        }}
        className="fixed inset-0 z-0 h-full w-full bg-transparent object-cover"
      />
      <canvas ref={canvasRef} className="hidden" />
      <div className="pointer-events-none absolute inset-0 z-[1] bg-[linear-gradient(rgba(255,255,255,.025)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,.025)_1px,transparent_1px)] bg-[size:32px_32px]" />

      <div className="absolute left-0 right-0 top-0 z-30 flex items-center justify-between px-4" style={{ paddingTop: 'max(1rem, env(safe-area-inset-top))' }}>
        <div className="rounded-full border border-white/10 bg-black/55 px-3 py-2 text-xs font-semibold tabular-nums backdrop-blur-md">
          {mode === 'branching'
            ? <span className="flex items-center gap-1.5"><span className={`h-1.5 w-1.5 rounded-full ${isRecording ? 'animate-pulse bg-red-500' : 'bg-white/35'}`} />{isRecording ? 'REC' : 'PATH'} {formatTime(elapsedSeconds)}</span>
            : `${completed.size} / ${MAX_SPLAT_TARGETS}`}
        </div>
        <button type="button" onClick={closeCapture} aria-label="Close guided capture" className="flex h-10 w-10 items-center justify-center rounded-full border border-white/10 bg-black/55 backdrop-blur-md">
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="absolute left-1/2 z-30 mt-3 flex -translate-x-1/2 overflow-hidden rounded-full border border-white/10 bg-black/55 p-1 backdrop-blur-md" style={{ top: 'calc(max(1rem, env(safe-area-inset-top)) + 52px)' }}>
        <button
          type="button"
          disabled={isScanning}
          onClick={() => setMode('splat')}
          className={`rounded-full px-4 py-1.5 text-[11px] transition disabled:opacity-70 ${mode === 'splat' ? 'bg-[#F4F4F5] text-[#09090B]' : 'text-white/65'}`}
        >
          3D Splat
        </button>
        <button
          type="button"
          disabled={isScanning}
          onClick={() => setMode('branching')}
          className={`rounded-full px-4 py-1.5 text-[11px] transition disabled:opacity-70 ${mode === 'branching' ? 'bg-[#F4F4F5] text-[#09090B]' : 'text-white/65'}`}
        >
          Branching Path
        </button>
      </div>

      {!isScanning && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center">
          <div className="pointer-events-auto rounded-2xl border border-white/10 bg-black/45 px-5 py-4 text-center backdrop-blur-md">
            <p className="text-sm font-semibold">{mode === 'splat' ? 'Ready for spatial scan' : 'Ready to record a path'}</p>
            <p className="mt-1 text-xs text-white/60">
              {cameraPlaying
                ? sensorReady ? 'Camera ready — point forward and start.' : 'Camera ready — initializing motion sensors…'
                : 'Tap below to enable the camera preview.'}
            </p>
            <button
              type="button"
              onClick={() => void startSession()}
              disabled={cameraStarting}
              className="mt-3 rounded-full bg-[#F4F4F5] px-5 py-2.5 text-xs font-semibold text-[#09090B] disabled:opacity-50"
            >
              {cameraStarting ? 'Enabling Camera…' : 'Enable Camera'}
            </button>
          </div>
        </div>
      )}

      {mode === 'splat' && activeTargets.map((target, index) => (
        <div
          key={target.id}
          ref={(element) => {
            if (element) targetNodesRef.current.set(target.id, element);
            else targetNodesRef.current.delete(target.id);
          }}
          className={`absolute left-0 top-0 z-10 flex h-9 w-9 items-center justify-center rounded-full border shadow-[0_0_16px_rgba(255,255,255,.22)] ${index ? 'border-white/45 bg-black/25' : 'border-white/90 bg-black/45'}`}
          style={{ visibility: 'hidden' }}
          aria-label={index ? 'Next scan target' : 'Active scan target'}
        >
          {index ? <span className="h-2 w-2 rounded-full bg-white/70" /> : <span className="h-2.5 w-2.5 rounded-full bg-white" />}
        </div>
      ))}

      <div ref={horizonRef} className="pointer-events-none absolute left-[12%] right-[12%] top-1/2 z-[5] h-px origin-center bg-white/45" />

      <div
        ref={reticleRef}
        className="pointer-events-none absolute left-1/2 top-1/2 z-[9] h-24 w-24 -translate-x-1/2 -translate-y-1/2 rounded-full"
        style={{
          mask: 'radial-gradient(transparent 62%, #000 65%)',
          WebkitMask: 'radial-gradient(transparent 62%, #000 65%)',
        }}
      />
      <div className="pointer-events-none absolute left-1/2 top-1/2 z-10 flex h-24 w-24 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-white/90 shadow-[0_0_0_1px_rgba(0,0,0,.25),0_0_24px_rgba(255,255,255,.12)]">
        <div className="absolute left-1/2 top-[-14px] h-28 w-px bg-white/35" />
        <div className="absolute left-[-14px] top-1/2 h-px w-28 bg-white/35" />
        <div className="absolute -left-3 top-1/2 h-px w-2 bg-white" />
        <div className="absolute -right-3 top-1/2 h-px w-2 bg-white" />
      </div>

      <div ref={arrowRef} className="pointer-events-none absolute left-0 top-0 z-20 flex h-9 w-9 items-center justify-center rounded-full border border-white/20 bg-black/55 text-white shadow-lg backdrop-blur-md" style={{ visibility: 'hidden' }}>
        <ChevronRight className="h-5 w-5" />
      </div>

      {mode === 'branching' && (
        <>
          <div className="absolute bottom-36 left-1/2 z-20 flex -translate-x-1/2 gap-2 whitespace-nowrap">
            {([
              ['left', '←', 'Branch Left'],
              ['straight', '↑', 'Straight'],
              ['right', '→', 'Branch Right'],
            ] as const).map(([direction, icon, label]) => (
              <button
                key={direction}
                type="button"
                disabled={!canTag}
                onClick={() => markIntersection(direction)}
                className="rounded-full border border-white/10 bg-black/60 px-3 py-2 text-xs font-medium text-white backdrop-blur-md disabled:opacity-35"
              >
                + {label} <span className="ml-1 text-white/65">{icon}</span>
              </button>
            ))}
          </div>

          {toast && (
            <div className="absolute bottom-48 left-1/2 z-30 -translate-x-1/2 rounded-full border border-white/10 bg-black/75 px-4 py-2 text-xs backdrop-blur-md">
              {toast}
            </div>
          )}

          <div className="absolute bottom-[6.4rem] left-6 right-6 z-20 h-3">
            <div className="relative h-full overflow-hidden rounded-full border border-white/10 bg-black/45">
              {branchMarkers.map((marker) => (
                <span
                  key={marker.id}
                  className="absolute top-0 h-3 w-[2px] -translate-x-1/2 rounded-full bg-white"
                  style={{ left: `${Math.min(100, (marker.time / durationForTimeline) * 100)}%` }}
                />
              ))}
            </div>
          </div>
          <div className="absolute bottom-[5.1rem] left-6 right-6 z-20 flex justify-between text-[9px] tabular-nums text-white/55">
            <span>{formatTime(elapsedSeconds)}</span>
            <span>PACE · {speedWarning ? 'SLOW DOWN' : 'STEADY'}</span>
          </div>
        </>
      )}

      {error && (
        <div role="alert" className="absolute bottom-40 left-4 right-4 z-40 rounded-xl border border-white/10 bg-[#141416]/95 px-4 py-4 text-center text-xs text-zinc-100 shadow-xl backdrop-blur-md">
          <p>{error}</p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              onClick={() => void startSession()}
              disabled={cameraStarting}
              className="flex-1 rounded-full bg-[#F4F4F5] px-4 py-2.5 text-xs font-semibold text-[#09090B] disabled:opacity-50"
            >
              {cameraStarting ? 'Retrying…' : 'Retry Camera'}
            </button>
            <button
              type="button"
              onClick={onUseFallback}
              className="flex-1 rounded-full border border-white/15 bg-[#1E1E22] px-4 py-2.5 text-xs font-medium text-zinc-200"
            >
              Use Demo Camera / Upload Video
            </button>
          </div>
        </div>
      )}

      {!cameraPlaying && (
        <div role="status" aria-live="polite" className="absolute bottom-[6.5rem] left-4 right-4 z-40 max-h-36 overflow-auto rounded-xl border border-white/15 bg-[#141416]/95 px-3 py-2.5 font-mono text-[10px] leading-relaxed text-zinc-100 shadow-xl backdrop-blur-md">
          <p>Protocol: {window.location.protocol} · isSecureContext: {String(window.isSecureContext)}</p>
          <p>mediaDevices: {String(Boolean(navigator.mediaDevices))}</p>
          <p>videoRef mounted: {String(Boolean(videoRef.current))}</p>
          <p>stream active: {String(cameraDiagnostics.streamActive)} · {cameraDiagnostics.videoWidth} × {cameraDiagnostics.videoHeight}</p>
          <p className="break-all">Exact Error: {cameraDiagnosticError || (error ? error : 'None')}</p>
        </div>
      )}

      <div className="safe-bottom absolute bottom-0 left-0 right-0 z-30 flex items-end justify-between px-4 pb-5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={undoOrRecenter}
            className="flex h-12 w-12 items-center justify-center rounded-full border border-white/10 bg-black/55 backdrop-blur-md"
            aria-label={mode === 'splat' ? 'Undo last point or recenter' : 'Undo last intersection'}
            title={mode === 'splat' ? 'Undo last point / Recenter' : 'Undo last intersection'}
          >
            <RotateCcw className="h-5 w-5" />
          </button>
          {mode === 'splat' && isScanning && (
            <button type="button" onClick={recenterScan} className="rounded-full border border-white/10 bg-black/55 px-3 py-2 text-[10px] text-white/75 backdrop-blur-md">
              Recenter
            </button>
          )}
        </div>

        <div className="flex flex-col items-center">
          <span ref={coachingRef} className={`mb-2 whitespace-nowrap rounded-full border border-white/10 px-3 py-1.5 text-[11px] backdrop-blur-md ${speedWarning ? 'bg-red-950/65 text-red-100' : 'bg-black/45 text-white/75'}`}>
            {mode === 'branching' ? (isRecording ? 'Walk steadily' : 'Ready to record') : 'Align with the active target'}
          </span>
          <button
            type="button"
            onClick={() => void toggleShutter()}
            disabled={cameraStarting || (mode === 'branching' && Boolean(recordedMedia))}
            aria-label={shutterLabel}
            className={`relative flex h-[68px] w-[68px] items-center justify-center rounded-full border-4 transition active:scale-95 disabled:opacity-60 ${mode === 'branching' && isRecording ? 'border-red-500 bg-red-500/20' : 'border-white/80 bg-black/55'}`}
          >
            {mode === 'splat' && isScanning && (
              <svg viewBox="0 0 64 64" className="absolute inset-0 h-full w-full -rotate-90">
                <circle cx="32" cy="32" r="28" fill="none" stroke="rgba(255,255,255,.18)" strokeWidth="3" />
                <circle cx="32" cy="32" r="28" fill="none" stroke="white" strokeWidth="3" strokeDasharray={`${completed.size / MAX_SPLAT_TARGETS * 175.93} 175.93`} />
              </svg>
            )}
            {mode === 'branching' && isRecording
              ? <span className="h-5 w-5 rounded bg-red-500" />
              : mode === 'splat' && isScanning
                ? isPaused ? <Play className="h-5 w-5" /> : <Pause className="h-5 w-5" />
                : mode === 'branching' && recordedMedia
                  ? <Check className="h-5 w-5" />
                : <span className="h-12 w-12 rounded-full bg-white" />}
          </button>
          {mode === 'splat' && isScanning && (
            <span className="mt-1 text-[9px] tabular-nums text-white/65">
              {completed.size} / {MAX_SPLAT_TARGETS} keyframes
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={processCapture}
          disabled={!canProcess}
          className={`flex h-12 min-w-[92px] items-center justify-center rounded-full border px-4 text-sm font-semibold transition ${canProcess ? 'border-white/10 bg-[#F4F4F5] text-[#09090B]' : 'border-white/[0.04] bg-[#1E1E22] text-zinc-500'}`}
        >
          {mode === 'splat'
            ? canProcess ? `Process (${completed.size})` : `${MIN_SPLAT_FRAMES - completed.size} frames`
            : canProcess ? 'Done' : `${Math.max(0, MIN_BRANCH_SECONDS - Math.floor(elapsedSeconds))}s`}
        </button>
      </div>

      {mode === 'branching' && canTag && (
        <div className="absolute bottom-40 left-1/2 z-10 -translate-x-1/2 text-[10px] text-white/60">
          {branchMarkers.length} intersection{branchMarkers.length === 1 ? '' : 's'} tagged
        </div>
      )}
    </div>
  );
};

function formatTime(seconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(safeSeconds / 60);
  const remainder = safeSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}
