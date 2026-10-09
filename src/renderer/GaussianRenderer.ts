import { ShaderManager } from './ShaderManager';
import { Gaussian3D, Gaussian4DPolynomial } from './types';
import { Mat4 } from '../utils/math';

/**
 * Manages GPU buffers and instanced drawing of 4D temporal Gaussian splats in WebGL2.
 */
export class GaussianRenderer {
  private gl: WebGL2RenderingContext;
  private vao: WebGLVertexArrayObject | null = null;
  private quadBuffer: WebGLBuffer | null = null;
  private instanceBuffer: WebGLBuffer | null = null;

  private instanceCount: number = 0;
  private currentCapacity: number = 0;

  // CPU-side mirror of the interleaved instance data, kept so we can reorder
  // (depth-sort) and re-upload without re-decoding.
  private cpuData: Float32Array | null = null;
  private sortIndices: Uint32Array | null = null;
  private sortedScratch: Float32Array | null = null;
  private sortDepths: Float32Array | null = null;

  // Stride:
  // 3 (pos P0) + 3 (scale) + 3 (color) + 1 (opacity) +
  // 3 (vel P1) + 3 (accel P2) + 3 (harmonic) = 19 floats per 4D Gaussian (76 bytes)
  public static readonly FLOATS_PER_GAUSSIAN = 19;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.initBuffers();
  }

  private initBuffers() {
    const gl = this.gl;

    this.vao = gl.createVertexArray();
    if (!this.vao) {
      throw new Error('[GaussianRenderer] Failed to create WebGL2 VertexArrayObject');
    }

    gl.bindVertexArray(this.vao);

    // 1. Static Unit Quad Geometry (2 Triangles, covering [-2, +2] in local space)
    const quadVertices = new Float32Array([
      -2.0, -2.0,
       2.0, -2.0,
      -2.0,  2.0,
      -2.0,  2.0,
       2.0, -2.0,
       2.0,  2.0,
    ]);

    this.quadBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, quadVertices, gl.STATIC_DRAW);

    // Attribute 0: a_quadCorner (vec2)
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(0, 0); // Per-vertex attribute

    // 2. Dynamic/Instanced 4D Gaussian Data Buffer
    this.instanceBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);

    const strideBytes = GaussianRenderer.FLOATS_PER_GAUSSIAN * 4; // 76 bytes

    // Attribute 1: a_position (vec3, offset 0B)
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, strideBytes, 0);
    gl.vertexAttribDivisor(1, 1);

    // Attribute 2: a_scale (vec3, offset 12B)
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, strideBytes, 3 * 4);
    gl.vertexAttribDivisor(2, 1);

    // Attribute 3: a_color (vec3, offset 24B)
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, strideBytes, 6 * 4);
    gl.vertexAttribDivisor(3, 1);

    // Attribute 4: a_opacity (float, offset 36B)
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 1, gl.FLOAT, false, strideBytes, 9 * 4);
    gl.vertexAttribDivisor(4, 1);

    // Attribute 5: a_velocity (vec3, offset 40B)
    gl.enableVertexAttribArray(5);
    gl.vertexAttribPointer(5, 3, gl.FLOAT, false, strideBytes, 10 * 4);
    gl.vertexAttribDivisor(5, 1);

    // Attribute 6: a_accel (vec3, offset 52B)
    gl.enableVertexAttribArray(6);
    gl.vertexAttribPointer(6, 3, gl.FLOAT, false, strideBytes, 13 * 4);
    gl.vertexAttribDivisor(6, 1);

    // Attribute 7: a_harmonic (vec3, offset 64B)
    gl.enableVertexAttribArray(7);
    gl.vertexAttribPointer(7, 3, gl.FLOAT, false, strideBytes, 16 * 4);
    gl.vertexAttribDivisor(7, 1);

    gl.bindVertexArray(null);
  }

  /**
   * Uploads raw interleaved 19-float Float32Array data directly to GPU VBO.
   */
  public uploadRawData(data: Float32Array, count: number) {
    const gl = this.gl;
    this.instanceCount = count;

    // Keep a CPU mirror for depth sorting; invalidate derived buffers.
    this.cpuData = data;
    this.sortIndices = null;
    this.sortedScratch = null;
    this.sortDepths = null;

    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);

    if (count > this.currentCapacity) {
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      this.currentCapacity = count;
    } else {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
    }
  }

  /**
   * Reorders instances back-to-front in view space and re-uploads, so that
   * SRC_ALPHA / ONE_MINUS_SRC_ALPHA blending composites correctly (the standard
   * cause of "hazy/blurry" unsorted Gaussian splatting). Uses base positions
   * (slot 0..2); temporal motion is treated as a minor perturbation for sorting.
   * Returns the time spent in milliseconds, or -1 if nothing was done.
   */
  public sortByDepth(view: Mat4): number {
    const data = this.cpuData;
    const n = this.instanceCount;
    const S = GaussianRenderer.FLOATS_PER_GAUSSIAN;
    if (!data || n <= 1) return -1;

    const t0 = performance.now();

    if (!this.sortIndices || this.sortIndices.length !== n) {
      this.sortIndices = new Uint32Array(n);
      this.sortedScratch = new Float32Array(n * S);
      this.sortDepths = new Float32Array(n);
    }
    const idx = this.sortIndices;
    const depths = this.sortDepths!;
    const scratch = this.sortedScratch!;

    // View-space z (column-major mat4): z' = m2*x + m6*y + m10*z + m14.
    const m2 = view[2], m6 = view[6], m10 = view[10], m14 = view[14];
    let minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      const o = i * S;
      const z = m2 * data[o] + m6 * data[o + 1] + m10 * data[o + 2] + m14;
      depths[i] = z;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }

    // O(n) counting sort on quantized depth (far -> near). A comparator sort of
    // hundreds of thousands of splats every re-sort is far too slow; bucketed
    // depth order is visually identical for alpha compositing.
    const BUCKETS = 2048;
    const range = maxZ - minZ || 1;
    const scale = (BUCKETS - 1) / range;
    const counts = new Uint32Array(BUCKETS + 1);
    for (let i = 0; i < n; i++) {
      const b = ((depths[i] - minZ) * scale) | 0;
      counts[b]++;
    }
    // Prefix sum -> start offsets.
    let acc = 0;
    for (let b = 0; b < BUCKETS; b++) { const c = counts[b]; counts[b] = acc; acc += c; }
    // Scatter indices into far->near order (bucket 0 = farthest view-space z).
    for (let i = 0; i < n; i++) {
      const b = ((depths[i] - minZ) * scale) | 0;
      idx[counts[b]++] = i;
    }

    for (let i = 0; i < n; i++) {
      const src = idx[i] * S;
      const dst = i * S;
      for (let k = 0; k < S; k++) scratch[dst + k] = data[src + k];
    }

    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, scratch, 0, n * S);

    return performance.now() - t0;
  }

  /**
   * Helper to pack and upload an array of 4D temporal Gaussians.
   */
  public uploadGaussians4D(gaussians: Gaussian4DPolynomial[]) {
    const count = gaussians.length;
    const packed = new Float32Array(count * GaussianRenderer.FLOATS_PER_GAUSSIAN);

    for (let i = 0; i < count; i++) {
      const g = gaussians[i];
      const offset = i * GaussianRenderer.FLOATS_PER_GAUSSIAN;

      // Base Position P0 (x, y, z)
      packed[offset + 0] = g.position[0];
      packed[offset + 1] = g.position[1];
      packed[offset + 2] = g.position[2];

      // Scale (sx, sy, sz)
      packed[offset + 3] = g.scale[0];
      packed[offset + 4] = g.scale[1];
      packed[offset + 5] = g.scale[2];

      // Color (r, g, b)
      packed[offset + 6] = g.color[0];
      packed[offset + 7] = g.color[1];
      packed[offset + 8] = g.color[2];

      // Opacity
      packed[offset + 9] = g.opacity;

      // Linear Velocity P1
      if (g.motionP1) {
        packed[offset + 10] = g.motionP1[0];
        packed[offset + 11] = g.motionP1[1];
        packed[offset + 12] = g.motionP1[2];
      }

      // Acceleration P2
      if (g.motionP2) {
        packed[offset + 13] = g.motionP2[0];
        packed[offset + 14] = g.motionP2[1];
        packed[offset + 15] = g.motionP2[2];
      }

      // Harmonic oscillations P3
      if (g.motionP3) {
        packed[offset + 16] = g.motionP3[0];
        packed[offset + 17] = g.motionP3[1];
        packed[offset + 18] = g.motionP3[2];
      }
    }

    this.uploadRawData(packed, count);
  }

  /**
   * Backward-compatible 3D upload helper
   */
  public uploadGaussians(gaussians: Gaussian3D[]) {
    const count = gaussians.length;
    const packed = new Float32Array(count * GaussianRenderer.FLOATS_PER_GAUSSIAN);

    for (let i = 0; i < count; i++) {
      const g = gaussians[i];
      const offset = i * GaussianRenderer.FLOATS_PER_GAUSSIAN;

      packed[offset + 0] = g.position[0];
      packed[offset + 1] = g.position[1];
      packed[offset + 2] = g.position[2];

      packed[offset + 3] = g.scale[0];
      packed[offset + 4] = g.scale[1];
      packed[offset + 5] = g.scale[2];

      packed[offset + 6] = g.color[0];
      packed[offset + 7] = g.color[1];
      packed[offset + 8] = g.color[2];

      packed[offset + 9] = g.opacity;
    }

    this.uploadRawData(packed, count);
  }

  /**
   * Renders all active Gaussian instances using instanced draw call with time uniform.
   */
  public render(
    shaderManager: ShaderManager,
    programName: string,
    projection: Mat4,
    view: Mat4,
    model: Mat4,
    time: number = 0,
    splatScale: number = 1.0,
    renderMode: number = 0,
    minSplatSize: number = 0.0,
    motionScale: number = 1.0,
    cullCenter: [number, number, number] = [0, 0, 0],
    cullRadius: number = 0.0,
    maxSplatSize: number = 0.0
  ) {
    if (this.instanceCount === 0 || !this.vao) return;

    const gl = this.gl;
    const program = shaderManager.getProgram(programName);
    gl.useProgram(program);

    // Bind matrix, time, scale, and mode uniforms
    const uProj = shaderManager.getUniformLocation(programName, 'u_projection');
    const uView = shaderManager.getUniformLocation(programName, 'u_view');
    const uModel = shaderManager.getUniformLocation(programName, 'u_model');
    const uTime = shaderManager.getUniformLocation(programName, 'u_time');
    const uScale = shaderManager.getUniformLocation(programName, 'u_splatScale');
    const uMode = shaderManager.getUniformLocation(programName, 'u_renderMode');
    const uMinSize = shaderManager.getUniformLocation(programName, 'u_minSplatSize');
    const uMotion = shaderManager.getUniformLocation(programName, 'u_motionScale');
    const uCullCenter = shaderManager.getUniformLocation(programName, 'u_cullCenter');
    const uCullRadius = shaderManager.getUniformLocation(programName, 'u_cullRadius');
    const uMaxSize = shaderManager.getUniformLocation(programName, 'u_maxSplatSize');

    if (uProj) gl.uniformMatrix4fv(uProj, false, projection);
    if (uView) gl.uniformMatrix4fv(uView, false, view);
    if (uModel) gl.uniformMatrix4fv(uModel, false, model);
    if (uTime) gl.uniform1f(uTime, time);
    if (uScale) gl.uniform1f(uScale, splatScale);
    if (uMode) gl.uniform1i(uMode, renderMode);
    if (uMinSize) gl.uniform1f(uMinSize, minSplatSize);
    if (uMotion) gl.uniform1f(uMotion, motionScale);
    if (uCullCenter) gl.uniform3f(uCullCenter, cullCenter[0], cullCenter[1], cullCenter[2]);
    if (uCullRadius) gl.uniform1f(uCullRadius, cullRadius);
    if (uMaxSize) gl.uniform1f(uMaxSize, maxSplatSize);

    // Configure blending & depth for transparent Gaussian splatting
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(false);

    gl.bindVertexArray(this.vao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.instanceCount);
    gl.bindVertexArray(null);

    // Restore state
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  public getGaussianCount(): number {
    return this.instanceCount;
  }

  /**
   * Computes a robust core centre (per-axis median) and radius (90th-percentile
   * distance from that centre), estimated from a sample. Percentiles ignore the
   * far outliers that inflate the raw bbox / mean±σ, so splat size, culling and
   * framing reflect the true dense core. Returns null when no data is loaded.
   */
  public computeRobustBounds(): { center: [number, number, number]; radius: number } | null {
    const data = this.cpuData;
    const n = this.instanceCount;
    const S = GaussianRenderer.FLOATS_PER_GAUSSIAN;
    if (!data || n < 1) return null;

    const sampleN = Math.min(n, 20000);
    const step = Math.max(1, Math.floor(n / sampleN));
    const xs: number[] = [], ys: number[] = [], zs: number[] = [];
    for (let i = 0; i < n; i += step) {
      const o = i * S;
      xs.push(data[o]); ys.push(data[o + 1]); zs.push(data[o + 2]);
    }
    const median = (arr: number[]) => { arr.sort((a, b) => a - b); return arr[arr.length >> 1]; };
    const cx = median(xs.slice()), cy = median(ys.slice()), cz = median(zs.slice());

    const dists: number[] = new Array(xs.length);
    for (let i = 0; i < xs.length; i++) {
      dists[i] = Math.hypot(xs[i] - cx, ys[i] - cy, zs[i] - cz);
    }
    dists.sort((a, b) => a - b);
    const radius = Math.max(dists[Math.floor(dists.length * 0.9)], 0.1);
    return { center: [cx, cy, cz], radius };
  }

  public dispose() {
    const gl = this.gl;
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.quadBuffer) gl.deleteBuffer(this.quadBuffer);
    if (this.instanceBuffer) gl.deleteBuffer(this.instanceBuffer);
    this.vao = null;
    this.quadBuffer = null;
    this.instanceBuffer = null;
    this.instanceCount = 0;
  }
}
