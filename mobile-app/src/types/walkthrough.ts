export type WalkthroughTab = 'splat' | 'branching' | '360';

export interface GeoCoordinates {
  lat: number;
  lng: number;
  accuracy?: number;
  timestamp: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface GpsWaypoint {
  lat: number;
  lng: number;
  t: number;
}

export type TurnDirection = 'left' | 'right' | 'straight' | 'back';

export interface BranchCaptureMarker {
  id: string;
  time: number;
  direction: Exclude<TurnDirection, 'back'>;
  label: string;
}

export interface BranchOption {
  id: string;
  label: string;
  direction: TurnDirection;
  targetNodeId: string;
  startAtSeconds?: number;
}

export interface IntersectionPoint {
  id: string;
  timestamp: number;
  windowSeconds: number;
  title: string;
  options: BranchOption[];
}

export interface BranchNode {
  id: string;
  title: string;
  subtitle: string;
  videoUrl: string;
  duration: number;
  svgPath: Point2D[];
  gpsTrack: GpsWaypoint[];
  intersections: IntersectionPoint[];
}

export interface BranchEdge {
  from: string;
  to: string;
  direction: TurnDirection;
  label: string;
  atTimestamp: number;
}

export interface BranchingGraph {
  title: string;
  floorplanSize: { width: number; height: number };
  initialNodeId: string;
  nodes: Record<string, BranchNode>;
  edges: BranchEdge[];
}

export interface Hotspot360 {
  id: string;
  type: 'info' | 'scene';
  label: string;
  description?: string;
  targetSceneId?: string;
  yaw: string;
  pitch: string;
  startTime: number;
  endTime: number;
}

export interface Scene360 {
  id: string;
  title: string;
  subtitle: string;
  videoUrl: string;
  mediaType?: 'video' | 'panorama';
  duration: number;
  accentColor: string;
  gps: { lat: number; lng: number };
  hotspots: Hotspot360[];
}

export interface SplatSceneItem {
  id: string;
  title: string;
  subtitle: string;
  url: string;
  initialCameraPosition: [number, number, number];
  initialCameraLookAt: [number, number, number];
  gps?: GeoCoordinates;
  cachedLocally?: boolean;
}

export type ReconstructionBackend = 'nerfstudio' | 'colab' | 'mock';
export type ReconstructionQuality = 'fast' | 'balanced' | 'high';

export interface ReconstructionJob {
  job_id: string;
  status:
    | 'queued'
    | 'filtering_frames'
    | 'aligning_cameras'
    | 'training_splats'
    | 'compressing'
    | 'ready'
    | 'failed';
  progress: number;
  backend: ReconstructionBackend;
  message: string;
  splat_url?: string;
  frames_extracted?: number;
  quality?: ReconstructionQuality;
  estimated_seconds_remaining?: number;
  gps?: { lat: number; lng: number } | null;
  created_at: string;
  updated_at?: string;
  error_log?: string | null;
}
