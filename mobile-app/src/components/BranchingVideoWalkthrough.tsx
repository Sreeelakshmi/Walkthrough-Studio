import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Compass,
  Map as MapIcon,
  Minimize2,
  Maximize2,
  Pause,
  Play,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  BranchGraphNodeMap,
  CustomVideoClip,
} from './branchingHelpers';
import branchingData from '../data/branchingGraph.json';
import type {
  BranchingGraph,
  BranchNode,
  BranchOption,
  IntersectionPoint,
  Point2D,
  TurnDirection,
} from '../types/walkthrough';
import {
  cacheAssetOffline,
  requestGyroscopePermission,
  triggerHaptic,
} from '../services/nativeBridge';

const GRAPH = branchingData as BranchingGraph;

interface BranchingVideoWalkthroughProps {
  customClip?: CustomVideoClip | null;
}

function interpolateSvgPoint(path: Point2D[], progress: number): Point2D {
  if (path.length === 0) return { x: 110, y: 90 };
  if (path.length === 1) return path[0];
  const clamped = Math.max(0, Math.min(1, progress));
  const scaled = clamped * (path.length - 1);
  const idx = Math.min(path.length - 2, Math.floor(scaled));
  const localT = scaled - idx;
  const a = path[idx];
  const b = path[idx + 1];
  return {
    x: a.x + (b.x - a.x) * localT,
    y: a.y + (b.y - a.y) * localT,
  };
}

function directionIcon(dir: TurnDirection) {
  switch (dir) {
    case 'left':
      return <ArrowLeft className="h-4 w-4 shrink-0" />;
    case 'right':
      return <ArrowRight className="h-4 w-4 shrink-0" />;
    case 'back':
      return <ArrowDown className="h-4 w-4 shrink-0" />;
    default:
      return <ArrowUp className="h-4 w-4 shrink-0" />;
  }
}

export const BranchingVideoWalkthrough: React.FC<BranchingVideoWalkthroughProps> = ({
  customClip,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const reverseRafRef = useRef<number | null>(null);
  const lastHapticIntersectionRef = useRef<string | null>(null);
  const pendingSeekRef = useRef<number>(0);

  // Touch drag-to-look & pinch-to-zoom state
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStartDistRef = useRef<number | null>(null);
  const pinchStartZoomRef = useRef<number>(1);
  const dragLastRef = useRef<{ x: number; y: number } | null>(null);

  const [nodesMap, setNodesMap] = useState<BranchGraphNodeMap>(() => ({ ...GRAPH.nodes }));
  const [currentNodeId, setCurrentNodeId] = useState<string>(GRAPH.initialNodeId);
  const [resolvedVideoSrc, setResolvedVideoSrc] = useState<string>(
    GRAPH.nodes[GRAPH.initialNodeId].videoUrl
  );
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(GRAPH.nodes[GRAPH.initialNodeId].duration);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [walkDirection, setWalkDirection] = useState<'idle' | 'forward' | 'back'>('idle');
  const [muted, setMuted] = useState<boolean>(true);
  const [minimapCollapsed, setMinimapCollapsed] = useState<boolean>(true);
  const [minimapMode, setMinimapMode] = useState<'floorplan' | 'gps'>('floorplan');

  // Pan/zoom & gyroscope look state
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [gyroEnabled, setGyroEnabled] = useState<boolean>(false);

  const currentNode: BranchNode = nodesMap[currentNodeId] ?? GRAPH.nodes[GRAPH.initialNodeId];

  // If user imports a custom clip via the FAB, register it as a custom node connected to entrance
  useEffect(() => {
    if (!customClip) return;
    const customId = `custom-${customClip.id}`;
    const customNode: BranchNode = {
      id: customId,
      title: customClip.title,
      subtitle: 'Imported Phone Clip',
      videoUrl: customClip.url,
      duration: customClip.durationSeconds ?? 8,
      svgPath: [
        { x: 110, y: 162 },
        { x: 65, y: 145 },
        { x: 35, y: 120 },
      ],
      gpsTrack: customClip.gps
        ? [
            { lat: customClip.gps.lat, lng: customClip.gps.lng, t: 0 },
            { lat: customClip.gps.lat + 0.00008, lng: customClip.gps.lng + 0.00006, t: 8 },
          ]
        : GRAPH.nodes.entrance.gpsTrack,
      intersections: [
        ...(customClip.branchMarkers?.map((marker) => ({
          id: marker.id,
          timestamp: marker.time,
          windowSeconds: 2.4,
          title: marker.label,
          options: [{
            id: `${marker.id}-route`,
            label: marker.label,
            direction: marker.direction,
            targetNodeId: marker.direction === 'left'
              ? 'studio'
              : marker.direction === 'right'
                ? 'rooftop'
                : 'courtyard',
          }],
        })) ?? [{
          id: `${customId}-int`,
          timestamp: 3.0,
          windowSeconds: 3.0,
          title: 'Imported Clip Junction',
          options: [{
            id: `${customId}-to-entrance`,
            label: 'Connect: Entrance Corridor',
            direction: 'straight' as const,
            targetNodeId: 'entrance',
          }],
        }]),
      ],
    };
    setNodesMap((prev) => ({ ...prev, [customId]: customNode }));
    pendingSeekRef.current = 0;
    setCurrentNodeId(customId);
  }, [customClip]);

  // Cache clip offline & attach playable URL whenever node changes
  useEffect(() => {
    let cancelled = false;
    lastHapticIntersectionRef.current = null;

    const prepareClip = async () => {
      const { playableUrl } = await cacheAssetOffline(
        currentNode.videoUrl,
        `branching_${currentNode.id}.mp4`
      );
      if (!cancelled) {
        setResolvedVideoSrc(playableUrl);
      }
    };
    void prepareClip();

    return () => {
      cancelled = true;
    };
  }, [currentNode.id, currentNode.videoUrl]);

  // Active intersection based on current video timestamp
  const activeIntersection: IntersectionPoint | null = useMemo(() => {
    for (const inter of currentNode.intersections) {
      if (
        currentTime >= inter.timestamp - 0.6 &&
        currentTime <= inter.timestamp + inter.windowSeconds
      ) {
        return inter;
      }
    }
    return null;
  }, [currentNode.intersections, currentTime]);

  // Fire subtle haptic once when entering an intersection window
  useEffect(() => {
    if (activeIntersection && lastHapticIntersectionRef.current !== activeIntersection.id) {
      lastHapticIntersectionRef.current = activeIntersection.id;
      void triggerHaptic('medium');
    } else if (!activeIntersection) {
      lastHapticIntersectionRef.current = null;
    }
  }, [activeIntersection]);

  // Gyroscope subtle look-around tilt
  useEffect(() => {
    if (!gyroEnabled) return;
    let baseBeta: number | null = null;
    let baseGamma: number | null = null;

    const handleOrientation = (ev: DeviceOrientationEvent) => {
      if (ev.beta === null || ev.gamma === null) return;
      if (baseBeta === null || baseGamma === null) {
        baseBeta = ev.beta;
        baseGamma = ev.gamma;
        return;
      }
      const dx = Math.max(-45, Math.min(45, (ev.gamma - baseGamma) * -1.4));
      const dy = Math.max(-35, Math.min(35, (ev.beta - baseBeta) * -1.2));
      setPan({ x: dx, y: dy });
    };

    window.addEventListener('deviceorientation', handleOrientation);
    return () => window.removeEventListener('deviceorientation', handleOrientation);
  }, [gyroEnabled]);

  const stopReverseLoop = () => {
    if (reverseRafRef.current !== null) {
      window.cancelAnimationFrame(reverseRafRef.current);
      reverseRafRef.current = null;
    }
  };

  useEffect(() => () => stopReverseLoop(), []);

  const startWalkForward = () => {
    stopReverseLoop();
    const video = videoRef.current;
    if (!video) return;
    void triggerHaptic('light');
    setWalkDirection('forward');
    video.playbackRate = 1.25;
    void video.play().catch(() => undefined);
  };

  const startStepBack = () => {
    stopReverseLoop();
    const video = videoRef.current;
    if (!video) return;
    void triggerHaptic('light');
    video.pause();
    setWalkDirection('back');

    let lastTs = performance.now();
    const tick = (now: number) => {
      const dt = (now - lastTs) / 1000;
      lastTs = now;
      if (videoRef.current) {
        const nextTime = Math.max(0, videoRef.current.currentTime - dt * 1.4);
        videoRef.current.currentTime = nextTime;
        setCurrentTime(nextTime);
      }
      reverseRafRef.current = window.requestAnimationFrame(tick);
    };
    reverseRafRef.current = window.requestAnimationFrame(tick);
  };

  const stopWalking = () => {
    stopReverseLoop();
    if (walkDirection === 'forward') {
      videoRef.current?.pause();
    }
    setWalkDirection('idle');
  };

  const togglePlayPause = () => {
    const video = videoRef.current;
    if (!video) return;
    void triggerHaptic('light');
    if (video.paused) {
      video.playbackRate = 1.0;
      void video.play().catch(() => undefined);
    } else {
      video.pause();
    }
  };

  const handleSelectBranch = (option: BranchOption) => {
    void triggerHaptic('heavy');
    stopReverseLoop();
    setWalkDirection('idle');
    pendingSeekRef.current = option.startAtSeconds ?? 0;
    setCurrentNodeId(option.targetNodeId);
    setIsPlaying(true);
  };

  // Touch drag-to-look & pinch-to-zoom handlers
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 1) {
      dragLastRef.current = { x: e.clientX, y: e.clientY };
    } else if (pointersRef.current.size === 2) {
      const pts = Array.from(pointersRef.current.values());
      pinchStartDistRef.current = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchStartZoomRef.current = zoom;
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 2 && pinchStartDistRef.current) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const nextZoom = Math.max(1, Math.min(2.5, pinchStartZoomRef.current * (dist / pinchStartDistRef.current)));
      setZoom(nextZoom);
      return;
    }

    if (pointersRef.current.size === 1 && dragLastRef.current) {
      const dx = e.clientX - dragLastRef.current.x;
      const dy = e.clientY - dragLastRef.current.y;
      dragLastRef.current = { x: e.clientX, y: e.clientY };
      const maxPan = 40 + (zoom - 1) * 140;
      setPan((prev) => ({
        x: Math.max(-maxPan, Math.min(maxPan, prev.x + dx * 0.7)),
        y: Math.max(-maxPan, Math.min(maxPan, prev.y + dy * 0.7)),
      }));
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) {
      pinchStartDistRef.current = null;
    }
    if (pointersRef.current.size === 0) {
      dragLastRef.current = null;
    }
  };

  const progressRatio = duration > 0 ? currentTime / duration : 0;
  const activeDot = interpolateSvgPoint(currentNode.svgPath, progressRatio);

  // Compute normalized GPS path points into the 220x180 SVG box when GPS mode is selected
  const gpsBounds = useMemo(() => {
    const allPts = Object.values(nodesMap).flatMap((n) => n.gpsTrack);
    const lats = allPts.map((p) => p.lat);
    const lngs = allPts.map((p) => p.lng);
    const minLat = Math.min(...lats);
    const maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs);
    const maxLng = Math.max(...lngs);
    return {
      minLat,
      spanLat: Math.max(0.0001, maxLat - minLat),
      minLng,
      spanLng: Math.max(0.0001, maxLng - minLng),
    };
  }, [nodesMap]);

  const toGpsSvg = (lat: number, lng: number): Point2D => ({
    x: 24 + ((lng - gpsBounds.minLng) / gpsBounds.spanLng) * 172,
    y: 156 - ((lat - gpsBounds.minLat) / gpsBounds.spanLat) * 132,
  });

  const activeGpsPath = currentNode.gpsTrack.map((p) => toGpsSvg(p.lat, p.lng));
  const activeGpsDot = interpolateSvgPoint(activeGpsPath, progressRatio);
  const displayedDot = minimapMode === 'floorplan' ? activeDot : activeGpsDot;

  const renderMap = (expanded: boolean) => (
    <svg
      viewBox={`0 0 ${GRAPH.floorplanSize.width} ${GRAPH.floorplanSize.height}`}
      className={expanded ? 'h-40 w-52' : 'h-full w-full'}
      aria-label={`${minimapMode === 'floorplan' ? 'Floorplan' : 'GPS'} route radar`}
    >
      {!expanded && (
        <defs>
          <clipPath id="route-radar-clip"><circle cx="110" cy="90" r="87" /></clipPath>
        </defs>
      )}
      <g clipPath={expanded ? undefined : 'url(#route-radar-clip)'}>
        {Object.values(nodesMap).map((node) => {
          const points = minimapMode === 'floorplan'
            ? node.svgPath
            : node.gpsTrack.map((point) => toGpsSvg(point.lat, point.lng));
          const path = points.map((point) => `${point.x},${point.y}`).join(' ');
          const isActive = node.id === currentNode.id;
          return (
            <g key={node.id}>
              <polyline
                points={path}
                fill="none"
                stroke={isActive ? '#2dd4bf' : '#52525b'}
                strokeWidth={isActive ? 5 : 3}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              {points[0] && (
                <circle
                  cx={points[0].x}
                  cy={points[0].y}
                  r={isActive ? 5 : 3.5}
                  fill={isActive ? '#e4e4e7' : '#71717a'}
                  onClick={() => {
                    void triggerHaptic('light');
                    pendingSeekRef.current = 0;
                    setCurrentNodeId(node.id);
                  }}
                />
              )}
            </g>
          );
        })}
        <circle cx={displayedDot.x} cy={displayedDot.y} r={9} fill="rgba(45,212,191,0.2)" />
        <circle cx={displayedDot.x} cy={displayedDot.y} r={4.5} fill="#2dd4bf" stroke="#F4F4F5" strokeWidth={1.5} />
      </g>
    </svg>
  );

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#09090b]">
      {/* Interactive Touch Pan/Pinch Video Surface */}
      <div
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className="relative flex h-full w-full touch-none items-center justify-center overflow-hidden"
      >
        <video
          ref={videoRef}
          src={resolvedVideoSrc}
          playsInline
          muted={muted}
          preload="auto"
          loop={false}
          onLoadedMetadata={(e) => {
            const vid = e.currentTarget;
            setDuration(vid.duration || currentNode.duration);
            if (pendingSeekRef.current > 0) {
              vid.currentTime = pendingSeekRef.current;
              pendingSeekRef.current = 0;
            } else if (vid.currentTime === 0) {
              // Seek slightly past 0 so Android WebView paints the first decoded video frame
              vid.currentTime = 0.05;
            }
            if (isPlaying) {
              void vid.play().catch(() => undefined);
            }
          }}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          }}
          className="h-full w-full object-cover transition-transform duration-75 will-change-transform"
        />
      </div>

      {/* Compact status and utility row */}
      <div className="pointer-events-none fixed inset-x-0 top-0 z-20 safe-top safe-x">
        <div className="flex items-start justify-between gap-2 pt-2">
          <div className="glass-surface pointer-events-auto flex min-w-0 items-center gap-2 rounded-full px-3.5 py-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[#2dd4bf]" />
            <h1 className="truncate text-xs font-semibold text-[#F4F4F5]">
              {currentNode.title} · {currentNode.subtitle.split('•').pop()?.trim()}
            </h1>
          </div>

          <div className="pointer-events-auto flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void triggerHaptic('light');
                  setMuted((m) => !m);
                }}
                aria-label={muted ? 'Unmute video' : 'Mute video'}
                title={muted ? 'Unmute video' : 'Mute video'}
                className="glass-control flex h-10 w-10 items-center justify-center rounded-full text-[#F4F4F5] active:scale-95"
              >
                {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
              </button>

              <button
                type="button"
                onClick={async () => {
                  void triggerHaptic('selection');
                  if (gyroEnabled) {
                    setGyroEnabled(false);
                    return;
                  }
                  const ok = await requestGyroscopePermission();
                  if (ok) setGyroEnabled(true);
                }}
                aria-label="Toggle gyroscope look"
                title="Toggle gyroscope look"
                className={`glass-control flex h-10 w-10 items-center justify-center rounded-full active:scale-95 ${
                  gyroEnabled
                    ? 'glass-primary text-[#F4F4F5]'
                    : 'text-[#8E8E93]'
                }`}
              >
                <Compass className="h-3.5 w-3.5" />
              </button>

          </div>
        </div>
      </div>

      {activeIntersection && (
        <div
          className="pointer-events-none fixed left-1/2 z-40 -translate-x-1/2 safe-x"
          style={{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 176px)' }}
        >
          <div className="rounded-full border border-white/[0.07] bg-[#141416] px-2.5 py-1 text-[10px] text-[#8E8E93] shadow-[0_6px_16px_rgba(0,0,0,0.5)]">
            {activeIntersection.title}
          </div>
        </div>
      )}

      {/* Circular walkthrough dial with inline intersection choices */}
      <div
        className="pointer-events-none fixed left-1/2 z-40 -translate-x-1/2"
        style={{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 60px)' }}
      >
        <div className={`pointer-events-auto relative h-28 w-28 rounded-full border border-white/[0.07] bg-[#141416] shadow-[0_6px_16px_rgba(0,0,0,0.5)] ${walkDirection !== 'idle' ? 'border-[#2dd4bf]/40' : ''}`}>
          {activeIntersection ? activeIntersection.options.map((option) => {
            const position = option.direction === 'left'
              ? 'left-0 top-1/2 -translate-x-1/2 -translate-y-1/2'
              : option.direction === 'right'
                ? 'right-0 top-1/2 translate-x-1/2 -translate-y-1/2'
                : option.direction === 'back'
                  ? 'bottom-0 left-1/2 -translate-x-1/2 translate-y-1/2'
                  : 'left-1/2 top-0 -translate-x-1/2 -translate-y-1/2';
            return (
              <button
                key={option.id}
                type="button"
                onClick={() => handleSelectBranch(option)}
                aria-label={option.label}
                title={option.label}
                className={`glass-control absolute z-10 flex h-9 w-9 items-center justify-center rounded-full border border-[#2dd4bf]/40 bg-[#1e1e22] text-[#2dd4bf] active:bg-[#2a2a2f] ${position}`}
              >
                {directionIcon(option.direction)}
              </button>
            );
          }) : (
            <>
              <button
                type="button"
                onPointerDown={startWalkForward}
                onPointerUp={stopWalking}
                onPointerLeave={stopWalking}
                onPointerCancel={stopWalking}
                aria-label="Hold to walk forward"
                title="Hold to walk forward"
                className={`glass-control absolute left-1/2 top-1 flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full text-[#F4F4F5] ${walkDirection === 'forward' ? 'bg-[#2a2a2f] text-[#2dd4bf]' : ''}`}
              >
                <ArrowUp className="h-4 w-4" strokeWidth={1.5} />
              </button>
              <button
                type="button"
                onPointerDown={startStepBack}
                onPointerUp={stopWalking}
                onPointerLeave={stopWalking}
                onPointerCancel={stopWalking}
                aria-label="Hold to step back"
                title="Hold to step back"
                className={`glass-control absolute bottom-1 left-1/2 flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full text-[#8E8E93] ${walkDirection === 'back' ? 'bg-[#2a2a2f] text-[#2dd4bf]' : ''}`}
              >
                <ArrowDown className="h-4 w-4" strokeWidth={1.5} />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={togglePlayPause}
            aria-label={isPlaying ? 'Pause walkthrough' : 'Play walkthrough'}
            title={isPlaying ? 'Pause walkthrough' : 'Play walkthrough'}
            className="glass-control absolute left-1/2 top-1/2 z-20 flex h-11 w-11 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-white/[0.07] bg-[#1e1e22] text-[#F4F4F5] active:bg-[#2a2a2f]"
          >
            {isPlaying ? <Pause className="h-5 w-5" strokeWidth={1.5} /> : <Play className="h-5 w-5" strokeWidth={1.5} />}
          </button>
        </div>
      </div>

      {/* Circular floorplan radar, expandable for inspection */}
      <div
        className="pointer-events-none fixed right-4 z-40"
        style={{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 60px)' }}
      >
        {minimapCollapsed ? (
          <button
            type="button"
            onClick={() => setMinimapCollapsed(false)}
            aria-label="Expand floorplan radar"
            title="Expand floorplan radar"
            className="pointer-events-auto relative h-24 w-24 overflow-hidden rounded-full border border-white/[0.07] bg-[#141416] p-1 shadow-[0_6px_16px_rgba(0,0,0,0.5)]"
          >
            {renderMap(false)}
            <span className="absolute right-2 top-2 rounded-full bg-[#141416] p-1 text-[#8E8E93]"><Maximize2 className="h-3 w-3" strokeWidth={1.5} /></span>
          </button>
        ) : (
          <div className="pointer-events-auto rounded-xl border border-white/[0.07] bg-[#141416] p-2 shadow-[0_6px_16px_rgba(0,0,0,0.5)]">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setMinimapMode((mode) => mode === 'floorplan' ? 'gps' : 'floorplan')}
                title={`Switch radar to ${minimapMode === 'floorplan' ? 'GPS route' : 'floorplan'}`}
                className="glass-control flex items-center gap-1.5 rounded-md px-2 py-1 text-[10px] text-[#F4F4F5]"
              >
                <MapIcon className="h-3.5 w-3.5" strokeWidth={1.5} />
                {minimapMode === 'floorplan' ? 'Floorplan' : 'GPS Route'}
              </button>
              <button type="button" onClick={() => setMinimapCollapsed(true)} aria-label="Collapse floorplan radar" title="Collapse floorplan radar" className="glass-control rounded-md p-1 text-[#8E8E93]">
                <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              </button>
            </div>
            {renderMap(true)}
          </div>
        )}
      </div>

      {/* Thin timeline at the safe-area edge */}
      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-30 safe-x safe-bottom">
        <div className="pointer-events-auto mx-auto max-w-md px-16 pb-2">
          <div className="flex items-center gap-2">
            <span className="tabular-nums w-7 shrink-0 text-[10px] font-mono text-[#8E8E93]">{currentTime.toFixed(1)}s</span>
            <input
              type="range"
              min={0}
              max={duration || 1}
              step={0.05}
              value={Math.min(currentTime, duration || 1)}
              onChange={(event) => {
                const time = Number(event.target.value);
                if (videoRef.current) videoRef.current.currentTime = time;
                setCurrentTime(time);
              }}
              aria-label="Walkthrough timeline scrubber"
              className="walkthrough-range h-4 min-w-0 flex-1"
            />
            <span className="tabular-nums w-7 shrink-0 text-right text-[10px] font-mono text-[#8E8E93]">{duration.toFixed(1)}s</span>
          </div>
        </div>
      </div>
    </div>
  );
};
