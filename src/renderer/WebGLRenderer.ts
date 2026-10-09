import { ShaderManager } from './ShaderManager';
import { GaussianRenderer } from './GaussianRenderer';
import { GAUSSIAN_VERTEX_SHADER } from './shaders/gaussian.vert';
import { GAUSSIAN_FRAGMENT_SHADER } from './shaders/gaussian.frag';
import { Gaussian3D, Gaussian4DPolynomial, GaussianRenderStats } from './types';
import { Mat4, Mat4Utils } from '../utils/math';
import { Camera, CameraController, CameraTelemetry } from '../camera';

export interface RendererCallbacks {
  onStats?: (stats: GaussianRenderStats) => void;
  onCameraTelemetry?: (telemetry: CameraTelemetry) => void;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
}

export class WebGLRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private shaderManager: ShaderManager;
  private gaussianRenderer: GaussianRenderer;

  // 6-DoF Camera System
  public camera: Camera;
  public cameraController: CameraController;

  private isRunning: boolean = false;
  private animationFrameId: number | null = null;

  // Matrices
  private modelMatrix: Mat4 = Mat4Utils.createIdentity();

  // Temporal Playback State
  public currentTime: number = 0.0;     // In seconds
  public duration: number = 5.0;        // Scene duration in seconds
  public isPlaying: boolean = true;      // Play/pause state
  public playbackSpeed: number = 1.0;   // Playback rate: 0.25x, 0.5x, 1x, 2x

  // Shading & Visual Configuration
  public splatScale: number = 1.0;
  public renderMode: number = 0; // 0: RGB, 1: Motion Heatmap, 2: Depth, 3: Stream Class
  public minSplatSize: number = 0.0;  // World-space splat-size floor (set per scene)
  public maxSplatSize: number = 0.0;  // World-space splat-size cap (0 = none) to bound overdraw
  public motionScale: number = 1.0;   // 0 freezes temporal motion (unreliable sources)
  public cullCenter: [number, number, number] = [0, 0, 0];
  public cullRadius: number = 0.0;    // 0 = no outlier culling

  // Performance Tracking
  private lastTime: number = performance.now();
  private frameCount: number = 0;
  private frameTimeAccum: number = 0;
  private fps: number = 0;
  private frameTimeMs: number = 0;
  private callbacks: RendererCallbacks;

  // Depth-sort scheduling (back-to-front for correct alpha compositing)
  private needsSort: boolean = false;
  private lastSortMs: number = 0;
  private sortTimeMs: number = 0;
  private lastSortPos: [number, number, number] = [Infinity, Infinity, Infinity];
  private lastSortYaw: number = Infinity;
  private lastSortPitch: number = Infinity;

  constructor(canvas: HTMLCanvasElement, callbacks?: RendererCallbacks) {
    this.canvas = canvas;
    this.callbacks = callbacks || {};

    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });

    if (!gl) {
      throw new Error(
        'WebGL2 is not supported on this browser/device. Please ensure hardware acceleration is enabled.'
      );
    }

    this.gl = gl;
    this.shaderManager = new ShaderManager(gl);

    // Compile Gaussian splat program
    this.shaderManager.createProgram('gaussian', GAUSSIAN_VERTEX_SHADER, GAUSSIAN_FRAGMENT_SHADER);

    // Initialize Gaussian instanced renderer
    this.gaussianRenderer = new GaussianRenderer(gl);

    // Initialize Camera & Controller
    this.camera = new Camera({
      position: [0, 1.2, 4.2],
      yaw: 0,
      pitch: -0.1,
      fov: 60,
    });
    this.cameraController = new CameraController(this.camera, canvas, {
      moveSpeed: 3.5,
      sprintMultiplier: 2.5,
      lookSensitivity: 0.003,
    });

    // Deep cinematic dark background
    gl.clearColor(0.04, 0.05, 0.08, 1.0);

    this.handleResize();
  }

  /**
   * Resizes drawing buffer to match display resolution and high-DPI
   */
  public handleResize(): boolean {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const displayWidth = Math.floor(this.canvas.clientWidth * dpr);
    const displayHeight = Math.floor(this.canvas.clientHeight * dpr);

    if (this.canvas.width !== displayWidth || this.canvas.height !== displayHeight) {
      this.canvas.width = displayWidth;
      this.canvas.height = displayHeight;
      this.gl.viewport(0, 0, displayWidth, displayHeight);

      const aspect = displayWidth / Math.max(displayHeight, 1);
      this.camera.setAspect(aspect);
      return true;
    }
    return false;
  }

  /**
   * Load 4D temporal Gaussians to GPU
   */
  public setGaussians4D(gaussians: Gaussian4DPolynomial[], duration: number = 5.0) {
    this.duration = duration;
    this.gaussianRenderer.uploadGaussians4D(gaussians);
    this.needsSort = true;
  }

  /**
   * Load raw interleaved Float32Array data directly into GPU VBO
   */
  public setRaw4DData(packedData: Float32Array, count: number, duration: number = 5.0) {
    this.duration = duration;
    this.gaussianRenderer.uploadRawData(packedData, count);
    this.needsSort = true;
  }

  /**
   * Load static 3D Gaussians to GPU
   */
  public setGaussians(gaussians: Gaussian3D[]) {
    this.gaussianRenderer.uploadGaussians(gaussians);
  }

  /**
   * Seek to specific time t
   */
  public setTime(t: number) {
    this.currentTime = Math.max(0, Math.min(this.duration, t));
    if (this.callbacks.onTimeUpdate) {
      this.callbacks.onTimeUpdate(this.currentTime, this.duration);
    }
  }

  public setPlaying(play: boolean) {
    this.isPlaying = play;
  }

  public setSpeed(speed: number) {
    this.playbackSpeed = speed;
  }

  public setSplatScale(scale: number) {
    this.splatScale = Math.max(0.1, Math.min(3.5, scale));
  }

  public setRenderMode(mode: number) {
    this.renderMode = mode;
  }

  public setMinSplatSize(size: number) {
    this.minSplatSize = Math.max(0, size);
  }

  /**
   * Places the camera at a real capture pose so the scene is viewed from where
   * it was recorded (clear, as-captured) rather than an arbitrary angle.
   * Keeps the near/far set by frameScene.
   */
  public setCaptureView(position: [number, number, number], forward: [number, number, number]) {
    const len = Math.hypot(forward[0], forward[1], forward[2]) || 1;
    const fx = forward[0] / len, fy = forward[1] / len, fz = forward[2] / len;
    // Camera convention: forward = (sinYaw·cosPitch, sinPitch, -cosYaw·cosPitch).
    const pitch = Math.asin(Math.max(-1, Math.min(1, fy)));
    const yaw = Math.atan2(fx, -fz);
    this.camera.setPose({ position: [...position], yaw, pitch, near: 0.1 });
    this.camera.updateVectors();
    this.camera.updateMatrices();
    this.needsSort = true;
  }

  public setMotionScale(scale: number) {
    this.motionScale = Math.max(0, scale);
  }

  public setClearColor(r: number, g: number, b: number) {
    this.gl.clearColor(r, g, b, 1.0);
  }

  /**
   * Frames the camera to a scene's world bounds: positions it outside the
   * bounding sphere looking at the centre, and sets near/far and move speed to
   * the scene scale. Essential when a loaded scene's extent differs wildly from
   * the procedural demo (otherwise the camera starts inside the point cloud).
   */
  public frameScene(boundsMin: [number, number, number], boundsMax: [number, number, number]) {
    // Prefer the robust extent of the actual points; fall back to the raw bbox.
    const robust = this.gaussianRenderer.computeRobustBounds();
    let cx: number, cy: number, cz: number, radius: number;
    if (robust) {
      [cx, cy, cz] = robust.center;
      radius = robust.radius;
    } else {
      cx = (boundsMin[0] + boundsMax[0]) / 2;
      cy = (boundsMin[1] + boundsMax[1]) / 2;
      cz = (boundsMin[2] + boundsMax[2]) / 2;
      const sx = boundsMax[0] - boundsMin[0];
      const sy = boundsMax[1] - boundsMin[1];
      const sz = boundsMax[2] - boundsMin[2];
      radius = 0.5 * Math.max(Math.hypot(sx, sy, sz), 0.1);
    }

    const fovRad = (this.camera.fov * Math.PI) / 180;
    const dist = (radius / Math.tan(fovRad / 2)) * 1.25;

    // Camera placed along +Z from the centre; yaw=pitch=0 looks down -Z at it.
    this.camera.setPose({
      position: [cx, cy, cz + dist],
      yaw: 0,
      pitch: 0,
      near: Math.max(0.05, dist * 0.01),
      far: dist + radius * 4,
    });
    this.camera.updateVectors();
    this.camera.updateMatrices();

    // Scale fly speed to the scene so navigation feels consistent, and point
    // the orbit focus at the scene centre.
    this.cameraController.moveSpeed = Math.max(0.5, radius * 0.6);
    this.cameraController.target = [cx, cy, cz];
    this.cameraController.orbitRadius = dist;

    // Scene-relative splat-size floor so a sparse point cloud merges into a
    // continuous surface rather than rendering as isolated "glitch" points.
    // Kept modest: large splats on hundreds of thousands of points are
    // overdraw-bound and cripple low-end GPUs.
    // radius here is the 90th-percentile core extent. Size splats to a small
    // fraction of it, and CAP them so the decoded (unreliable) per-splat scale
    // can't blow up overdraw when viewed up close. Cull far floaters.
    this.minSplatSize = radius * 0.0012;
    this.maxSplatSize = radius * 0.003;
    this.cullCenter = [cx, cy, cz];
    this.cullRadius = radius * 2.5;
    this.needsSort = true;
  }

  /**
   * Starts the continuous WebGL2 render loop
   */
  public start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.lastTime = performance.now();

    const loop = (currentTimeMs: number) => {
      if (!this.isRunning) return;

      const deltaMs = currentTimeMs - this.lastTime;
      this.frameTimeAccum += deltaMs;
      this.lastTime = currentTimeMs;

      const deltaSec = Math.min(deltaMs / 1000, 0.1);

      // Advance temporal playback if playing
      if (this.isPlaying && this.duration > 0) {
        this.currentTime += deltaSec * this.playbackSpeed;
        if (this.currentTime >= this.duration) {
          this.currentTime = this.currentTime % this.duration;
        }
        if (this.callbacks.onTimeUpdate) {
          this.callbacks.onTimeUpdate(this.currentTime, this.duration);
        }
      }

      // Update 6-DoF Camera Controller with input & delta-time
      this.cameraController.update(deltaSec);

      // FPS and Telemetry updates (every 15 frames)
      this.frameCount++;
      if (this.frameCount >= 15) {
        // Average over the window for a stable, accurate reading.
        const avgFrameMs = this.frameTimeAccum / this.frameCount;
        this.frameTimeMs = avgFrameMs;
        this.fps = Math.round(1000 / Math.max(avgFrameMs, 0.001));
        this.frameCount = 0;
        this.frameTimeAccum = 0;
        if (this.callbacks.onStats) {
          this.callbacks.onStats({
            fps: this.fps,
            frameTimeMs: parseFloat(this.frameTimeMs.toFixed(2)),
            gaussianCount: this.gaussianRenderer.getGaussianCount(),
            viewportWidth: this.canvas.width,
            viewportHeight: this.canvas.height,
            currentTime: this.currentTime,
            totalDuration: this.duration,
            sortTimeMs: parseFloat(this.sortTimeMs.toFixed(2)),
          });
        }
        if (this.callbacks.onCameraTelemetry) {
          this.callbacks.onCameraTelemetry(this.cameraController.getTelemetry());
        }
      }

      this.handleResize();
      this.renderFrame();

      this.animationFrameId = requestAnimationFrame(loop);
    };

    this.animationFrameId = requestAnimationFrame(loop);
  }

  /**
   * Single frame render execution at current time t
   */
  public renderFrame(targetTime?: number) {
    const gl = this.gl;
    const timeToRender = targetTime !== undefined ? targetTime : this.currentTime;

    // Get current View and Projection matrices from 6-DoF Camera
    const matrices = this.camera.updateMatrices();

    // Depth-sort back-to-front when the view changed enough, throttled so a
    // continuous camera move doesn't re-sort+re-upload every frame.
    const cam = this.camera.position;
    const dp =
      Math.abs(cam[0] - this.lastSortPos[0]) +
      Math.abs(cam[1] - this.lastSortPos[1]) +
      Math.abs(cam[2] - this.lastSortPos[2]);
    const da = Math.abs(this.camera.yaw - this.lastSortYaw) + Math.abs(this.camera.pitch - this.lastSortPitch);
    const nowMs = performance.now();
    if ((this.needsSort || dp > 0.15 || da > 0.05) && nowMs - this.lastSortMs > 90) {
      const ms = this.gaussianRenderer.sortByDepth(matrices.viewMatrix);
      if (ms >= 0) {
        this.sortTimeMs = ms;
        this.lastSortMs = nowMs;
        this.lastSortPos = [cam[0], cam[1], cam[2]];
        this.lastSortYaw = this.camera.yaw;
        this.lastSortPitch = this.camera.pitch;
        this.needsSort = false;
      }
    }

    // Clear color & depth buffers
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Draw 4D Gaussians evaluated at time t on GPU
    this.gaussianRenderer.render(
      this.shaderManager,
      'gaussian',
      matrices.projectionMatrix,
      matrices.viewMatrix,
      this.modelMatrix,
      timeToRender,
      this.splatScale,
      this.renderMode,
      this.minSplatSize,
      this.motionScale,
      this.cullCenter,
      this.cullRadius,
      this.maxSplatSize
    );
  }

  /**
   * Reads RGBA pixel buffer of current viewport from WebGL framebuffer
   */
  public readPixels(): { data: Uint8Array; width: number; height: number } {
    const width = this.canvas.width;
    const height = this.canvas.height;
    const pixels = new Uint8Array(width * height * 4);
    this.gl.readPixels(0, 0, width, height, this.gl.RGBA, this.gl.UNSIGNED_BYTE, pixels);
    return { data: pixels, width, height };
  }

  public getCanvas(): HTMLCanvasElement {
    return this.canvas;
  }

  public getGLContext(): WebGL2RenderingContext {
    return this.gl;
  }

  /**
   * Stops the render loop
   */
  public stop() {
    this.isRunning = false;
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
  }

  /**
   * Cleans up GPU resources & event listeners
   */
  public dispose() {
    this.stop();
    this.cameraController.dispose();
    this.gaussianRenderer.dispose();
    this.shaderManager.dispose();
  }
}

