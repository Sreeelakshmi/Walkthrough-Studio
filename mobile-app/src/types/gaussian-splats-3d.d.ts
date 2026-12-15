declare module '@mkkellogg/gaussian-splats-3d' {
  import type * as THREE from 'three';

  export enum SceneFormat {
    Splat = 0,
    KSplat = 1,
    Ply = 2,
    Spz = 3,
  }

  export interface ViewerOptions {
    cameraUp?: [number, number, number];
    initialCameraPosition?: [number, number, number];
    initialCameraLookAt?: [number, number, number];
    dropInMode?: boolean;
    selfDrivenMode?: boolean;
    useBuiltInControls?: boolean;
    rootElement?: HTMLElement;
    ignoreDevicePixelRatio?: boolean;
    halfPrecisionCovariancesOnGPU?: boolean;
    threeScene?: THREE.Scene;
    renderer?: THREE.WebGLRenderer;
    camera?: THREE.PerspectiveCamera;
    gpuAcceleratedSort?: boolean;
    integerBasedSort?: boolean;
    sharedMemoryForWorkers?: boolean;
    dynamicScene?: boolean;
    sphericalHarmonicsDegree?: number;
    antialiased?: boolean;
    focalAdjustment?: number;
  }

  export interface AddSplatSceneOptions {
    splatAlphaRemovalThreshold?: number;
    showLoadingUI?: boolean;
    progressiveLoad?: boolean;
    position?: [number, number, number];
    rotation?: [number, number, number, number];
    scale?: [number, number, number];
    format?: SceneFormat;
    sphericalHarmonicsDegree?: number;
    onProgress?: (percentComplete: number, percentCompleteLabel: string, loaderStatus: number) => void;
  }

  export class Viewer {
    camera: THREE.PerspectiveCamera;
    controls: {
      target: THREE.Vector3;
      enableDamping: boolean;
      dampingFactor: number;
      enableRotate: boolean;
      enableZoom: boolean;
      enablePan: boolean;
      update: () => void;
      reset: () => void;
    };
    renderer: THREE.WebGLRenderer;
    splatMesh: {
      getSplatCount: () => number;
      setSplatScale: (scale: number) => void;
      getSplatScale: () => number;
    };
    constructor(options?: ViewerOptions);
    addSplatScene(path: string, options?: AddSplatSceneOptions): Promise<void>;
    start(): void;
    stop(): void;
    dispose(): Promise<void>;
  }
}
