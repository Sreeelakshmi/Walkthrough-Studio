import type { BranchNode, GeoCoordinates } from '../types/walkthrough';

export type BranchGraphNodeMap = Record<string, BranchNode>;

export interface CustomVideoClip {
  id: string;
  title: string;
  url: string;
  gps?: GeoCoordinates;
}
