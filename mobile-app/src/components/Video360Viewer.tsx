import React, { useEffect, useRef, useState } from 'react';
import { EquirectangularAdapter, Viewer } from '@photo-sphere-viewer/core';
import { EquirectangularVideoAdapter } from '@photo-sphere-viewer/equirectangular-video-adapter';
import { VideoPlugin } from '@photo-sphere-viewer/video-plugin';
import { GyroscopePlugin } from '@photo-sphere-viewer/gyroscope-plugin';
import { MarkersPlugin, type MarkerConfig } from '@photo-sphere-viewer/markers-plugin';
import {
  Compass,
  Info,
  MapPin,
  Navigation,
  Pause,
  Play,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import scenesData from '../data/scenes360.json';
import type { Hotspot360, Scene360 } from '../types/walkthrough';
import type { CustomVideoClip } from './branchingHelpers';
import {
  cacheAssetOffline,
  requestGyroscopePermission,
  triggerHaptic,
} from '../services/nativeBridge';

const INITIAL_SCENES = scenesData as Scene360[];

interface Video360ViewerProps {
  customClip?: CustomVideoClip | null;
}

export const Video360Viewer: React.FC<Video360ViewerProps> = ({ customClip }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<Viewer | null>(null);
  const videoPluginRef = useRef<VideoPlugin | null>(null);
  const gyroPluginRef = useRef<GyroscopePlugin | null>(null);
  const markersPluginRef = useRef<MarkersPlugin | null>(null);

  const [scenes, setScenes] = useState<Scene360[]>(INITIAL_SCENES);
  const [activeSceneId, setActiveSceneId] = useState<string>(INITIAL_SCENES[0].id);
  const [playing, setPlaying] = useState<boolean>(false);
  const [muted, setMuted] = useState<boolean>(true);
  const [gyroEnabled, setGyroEnabled] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(INITIAL_SCENES[0].duration);
  const [selectedInfo, setSelectedInfo] = useState<Hotspot360 | null>(null);

  const activeScene = scenes.find((s) => s.id === activeSceneId) ?? scenes[0];
  const activeSceneRef = useRef<Scene360>(activeScene);
  activeSceneRef.current = activeScene;

  // Register custom 360 clip from FAB
  useEffect(() => {
    if (!customClip) return;
    const customId = `custom-360-${customClip.id}`;
    const newScene: Scene360 = {
      id: customId,
      title: customClip.title,
      subtitle: customClip.kind === 'panorama' ? 'Stitched guided panorama' : 'Imported 360° Clip',
      videoUrl: customClip.url,
      mediaType: customClip.kind ?? 'video',
      duration: customClip.kind === 'panorama' ? 0 : 8,
      accentColor: '#38bdf8',
      gps: customClip.gps
        ? { lat: customClip.gps.lat, lng: customClip.gps.lng }
        : { lat: 37.775, lng: -122.419 },
      hotspots: [
        {
          id: `${customId}-info`,
          type: 'info',
          label: 'Captured 360° Clip',
          description: 'Dual-lens equirectangular playback imported from device.',
          yaw: '0deg',
          pitch: '0deg',
          startTime: 0,
          endTime: 60,
        },
        {
          id: `${customId}-return`,
          type: 'scene',
          label: 'Jump to Main Lobby',
          targetSceneId: INITIAL_SCENES[0].id,
          yaw: '90deg',
          pitch: '-5deg',
          startTime: 0,
          endTime: 60,
        },
      ],
    };
    setScenes((prev) => [newScene, ...prev]);
    setActiveSceneId(customId);
  }, [customClip]);

  const buildMarkerConfigs = (scene: Scene360): MarkerConfig[] =>
    scene.hotspots.map((hs) => ({
      id: hs.id,
      position: { yaw: hs.yaw, pitch: hs.pitch },
      html: `<div class="psv-hotspot-pill ${
        hs.type === 'scene' ? 'psv-hotspot-scene' : ''
      }"><span class="psv-hotspot-type">${hs.type === 'scene' ? 'Scene' : 'Info'}</span><span>${hs.label}</span></div>`,
      anchor: 'center center',
      data: hs,
      visible: 0 >= hs.startTime && 0 <= hs.endTime,
    }));

  const syncMarkerVisibility = (timeSec: number) => {
    const markersPlugin = markersPluginRef.current;
    if (!markersPlugin) return;
    for (const hs of activeSceneRef.current.hotspots) {
      const shouldShow = timeSec >= hs.startTime && timeSec <= hs.endTime;
      if (shouldShow) {
        markersPlugin.showMarker(hs.id);
      } else {
        markersPlugin.hideMarker(hs.id);
      }
    }
  };

  // Initialize Photo Sphere Viewer once on mount
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    const stillPanorama = activeScene.mediaType === 'panorama';

    const viewer = new Viewer({
      container,
      adapter: stillPanorama
        ? EquirectangularAdapter
        : EquirectangularVideoAdapter.withConfig({
            autoplay: false,
            muted: true,
          }),
      plugins: [
        ...(!stillPanorama
          ? [VideoPlugin.withConfig({ progressbar: false, bigbutton: false })]
          : []),
        GyroscopePlugin.withConfig({
          touchmove: true,
          roll: false,
          moveMode: 'smooth',
        }),
        MarkersPlugin,
      ],
      navbar: false,
      touchmoveTwoFingers: false,
      defaultZoomLvl: 45,
      minFov: 30,
      maxFov: 105,
    });

    viewerRef.current = viewer;
    const videoPlugin = stillPanorama
      ? null
      : viewer.getPlugin(VideoPlugin) as VideoPlugin;
    const gyroPlugin = viewer.getPlugin(GyroscopePlugin) as GyroscopePlugin;
    const markersPlugin = viewer.getPlugin(MarkersPlugin) as MarkersPlugin;

    videoPluginRef.current = videoPlugin;
    gyroPluginRef.current = gyroPlugin;
    markersPluginRef.current = markersPlugin;

    videoPlugin?.addEventListener('play-pause', (e) => {
      if (!disposed) setPlaying(e.playing);
    });

    videoPlugin?.addEventListener('progress', (e) => {
      if (disposed) return;
      setCurrentTime(e.time);
      if (e.duration > 0) setDuration(e.duration);
      syncMarkerVisibility(e.time);
    });

    gyroPlugin.addEventListener('gyroscope-updated', (e) => {
      if (!disposed) setGyroEnabled(e.gyroscopeEnabled);
    });

    markersPlugin.addEventListener('select-marker', (e) => {
      const hs = e.marker.data as Hotspot360 | undefined;
      if (!hs) return;
      void triggerHaptic('medium');
      if (hs.type === 'scene' && hs.targetSceneId) {
        setSelectedInfo(null);
        setActiveSceneId(hs.targetSceneId);
      } else {
        setSelectedInfo(hs);
      }
    });

    return () => {
      disposed = true;
      viewerRef.current = null;
      videoPluginRef.current = null;
      gyroPluginRef.current = null;
      markersPluginRef.current = null;
      viewer.destroy();
    };
  }, [activeScene.mediaType]);

  // Load / switch active 360° scene panorama + hotspots
  useEffect(() => {
    const viewer = viewerRef.current;
    const markersPlugin = markersPluginRef.current;
    if (!viewer || !markersPlugin) return;

    let cancelled = false;
    setSelectedInfo(null);
    setCurrentTime(0);
    setDuration(activeScene.duration);

    const loadPanorama = async () => {
      setPlaying(false);
      const { playableUrl } = await cacheAssetOffline(
        activeScene.videoUrl,
        `360_${activeScene.id}.${activeScene.mediaType === 'panorama' ? 'jpg' : 'mp4'}`
      );
      if (cancelled) return;

      await viewer.setPanorama({ source: playableUrl });
      if (cancelled) return;

      markersPlugin.setMarkers(buildMarkerConfigs(activeScene));
      syncMarkerVisibility(0);
      videoPluginRef.current?.setMute(muted);
    };

    void loadPanorama();

    return () => {
      cancelled = true;
    };
  }, [activeScene.id, activeScene.mediaType, activeScene.videoUrl]);

  const handleTogglePlay = () => {
    void triggerHaptic('light');
    videoPluginRef.current?.playPause();
  };

  const handleToggleMute = () => {
    void triggerHaptic('light');
    const next = !muted;
    setMuted(next);
    videoPluginRef.current?.setMute(next);
  };

  const handleToggleGyro = async () => {
    void triggerHaptic('selection');
    const gyro = gyroPluginRef.current;
    if (!gyro) return;

    if (gyro.isEnabled()) {
      gyro.stop();
      setGyroEnabled(false);
      return;
    }

    const granted = await requestGyroscopePermission();
    if (!granted) return;

    const supported = await gyro.isSupported();
    if (supported) {
      await gyro.start('smooth');
      setGyroEnabled(true);
    }
  };

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#09090b]">
      {/* Photo Sphere Viewer 360° Container */}
      <div
        ref={containerRef}
        className="relative h-full w-full touch-none"
        aria-label="360 Equirectangular Video Player"
      />

      {/* Top HUD */}
      <div className="pointer-events-none fixed inset-x-0 top-0 z-20 safe-top safe-x">
        <div className="flex items-start justify-between gap-2 pt-2">
          <div className="glass-surface pointer-events-auto rounded-2xl px-3.5 py-2">
            <div className="flex items-center gap-1.5">
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: activeScene.accentColor }}
              />
              <h1 className="text-xs font-bold text-white">{activeScene.title}</h1>
            </div>
            <p className="mt-0.5 text-[10px] text-slate-400">{activeScene.subtitle}</p>
            <p className="mt-0.5 flex items-center gap-1 text-[10px] text-slate-300">
              <MapPin className="h-2.5 w-2.5 text-zinc-400" />
              {activeScene.gps.lat}, {activeScene.gps.lng}
            </p>
          </div>

          <div className="pointer-events-auto flex items-center gap-1.5">
            {activeScene.mediaType !== 'panorama' && <button
              type="button"
              onClick={handleToggleMute}
              aria-label={muted ? 'Unmute 360 audio' : 'Mute 360 audio'}
              title={muted ? 'Unmute 360 audio' : 'Mute 360 audio'}
              className="glass-control flex h-9 w-9 items-center justify-center rounded-xl text-slate-100 active:scale-95"
            >
              {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>}

            <button
              type="button"
              onClick={() => void handleToggleGyro()}
              aria-label="Toggle gyroscope"
              title="Toggle gyroscope"
              className={`glass-control flex h-9 items-center gap-1.5 rounded-xl px-3 text-[11px] font-semibold active:scale-95 ${
                gyroEnabled
                  ? 'glass-primary text-zinc-100'
                  : 'text-slate-100'
              }`}
            >
              <Compass className="h-3.5 w-3.5" />
              {gyroEnabled ? 'Gyro On' : 'Gyro'}
            </button>
          </div>
        </div>
      </div>

      {/* Selected Info Hotspot Bottom Card */}
      {selectedInfo && (
        <div className="pointer-events-auto fixed inset-x-0 z-30 safe-x" style={{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 13rem)' }}>
          <div className="glass-surface mx-auto flex max-w-md items-start gap-3 rounded-2xl p-3.5 shadow-2xl">
            <Info className="mt-0.5 h-5 w-5 shrink-0 text-zinc-300" />
            <div className="min-w-0 flex-1">
              <h3 className="text-xs font-bold text-white">{selectedInfo.label}</h3>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-300">
                {selectedInfo.description}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSelectedInfo(null)}
              aria-label="Dismiss hotspot info"
              title="Dismiss hotspot information"
              className="glass-control rounded-lg p-1 text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Scene strip above the aligned transport and mode-switcher row */}
      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-30 safe-x">
        <div className="pointer-events-auto mx-auto flex max-w-lg flex-col gap-3 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <div className="no-scrollbar flex gap-2.5 overflow-x-auto">
            {scenes.map((scene) => {
              const selected = scene.id === activeScene.id;
              return (
                <button
                  key={scene.id}
                  type="button"
                  onClick={() => {
                    if (!selected) {
                      void triggerHaptic('selection');
                      setActiveSceneId(scene.id);
                    }
                  }}
                  title={`Open ${scene.title}`}
                  className={`scene-card flex shrink-0 items-center gap-2 rounded-xl px-3 py-2.5 text-left ${selected ? 'scene-card-active' : ''}`}
                >
                  <Navigation
                    className="h-3.5 w-3.5 shrink-0"
                    style={{ color: selected ? '#F4F4F5' : '#8E8E93' }}
                  />
                  <div>
                    <div className="text-[11px] font-bold leading-tight">{scene.title}</div>
                    <div className="text-[9px] text-[#8E8E93]">
                      {scene.mediaType === 'panorama' ? 'Still panorama' : `${scene.hotspots.length} hotspots`}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {activeScene.mediaType === 'panorama' ? (
            <div className="glass-surface flex h-12 items-center justify-center rounded-full text-xs font-medium text-slate-200">
              Guided equirectangular panorama · drag to look around
            </div>
          ) : (
            <div className="flex items-center gap-3">
              <div aria-hidden="true" className="h-12 w-12 shrink-0" />
              <div className="glass-surface flex h-12 min-w-0 flex-1 items-center gap-2 rounded-full px-2.5">
                <button
                  type="button"
                  onClick={handleTogglePlay}
                  aria-label={playing ? 'Pause 360 video' : 'Play 360 video'}
                  title={playing ? 'Pause 360 video' : 'Play 360 video'}
                  className="glass-control flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[#F4F4F5]"
                >
                  {playing ? <Pause className="h-4 w-4" strokeWidth={1.5} /> : <Play className="h-4 w-4" strokeWidth={1.5} />}
                </button>
                <span className="tabular-nums w-7 shrink-0 text-[9px] font-mono text-[#8E8E93]">{currentTime.toFixed(1)}s</span>
                <input
                  type="range"
                  min={0}
                  max={duration || 1}
                  step={0.05}
                  value={Math.min(currentTime, duration || 1)}
                  onChange={(event) => {
                    const time = Number(event.target.value);
                    setCurrentTime(time);
                    videoPluginRef.current?.setTime(time);
                    syncMarkerVisibility(time);
                  }}
                  aria-label="360 video scrubber"
                  className="walkthrough-range h-4 min-w-0 flex-1"
                />
                <span className="tabular-nums w-7 shrink-0 text-right text-[9px] font-mono text-[#8E8E93]">{duration.toFixed(1)}s</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
