import type { BranchCaptureMarker, BranchNode, GeoCoordinates } from '../types/walkthrough';

export type BranchGraphNodeMap = Record<string, BranchNode>;

export interface CustomVideoClip {
  id: string;
  title: string;
  url: string;
  kind?: 'video' | 'panorama';
  gps?: GeoCoordinates;
  branchMarkers?: BranchCaptureMarker[];
  durationSeconds?: number;
}
