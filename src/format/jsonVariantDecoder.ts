import { CaptureCamera, Decoded4DScene, FourDVHeader, FourDVTocEntry } from './fourdvSchema';

/**
 * Converts source camera c2w matrices (row-major 4x4) into player poses.
 * In this scene's convention the camera looks along the +Z column of c2w and
 * +Y is up (verified: cameras near the origin look toward the +Z scene body).
 */
function parseCaptureCameras(json: Record<string, any>): CaptureCamera[] {
  const cams = Array.isArray(json.cameras) ? json.cameras : [];
  const out: CaptureCamera[] = [];
  for (const c of cams) {
    const m = c.c2w;
    if (!Array.isArray(m) || m.length < 12) continue;
    out.push({
      name: String(c.name ?? `cam${out.length}`),
      position: [m[3], m[7], m[11]],
      forward: [m[2], m[6], m[10]],
      up: [m[1], m[5], m[9]],
    });
  }
  return out;
}

const A_SCALE = 1.0;
const VELOCITY_SCALE = 1.0;

function readFp16(dataView: DataView, offset: number): number {
  const u = dataView.getUint16(offset, true);
  const sign = u & 0x8000 ? -1 : 1;
  const exp = (u >> 10) & 0x1f;
  const frac = u & 0x3ff;
  if (exp === 0) return sign * Math.pow(2, -24) * frac;
  if (exp === 31) return frac ? NaN : sign * Infinity;
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

/**
 * Decodes 32-byte JSON-header-variant records (fourdv_encode.py, color="sh_dc_u8")
 * into the packed 19-float GPU layout. Record layout validated against hacknex.4dv:
 *   bytes 0..5   position xyz   fp16 LE (meters, spans the JSON bbox exactly)
 *   bytes 6..11  scale xyz      u16 LE / 65535 * scaleMax
 *   bytes 12..17 harmonic amp   u16 LE / 65535 (mean -> scalar amplitude)
 *   bytes 18..23 velocity xyz   fp16 LE (m/s)
 *   bytes 24..25 omega          fp16 LE (rad/s)
 *   bytes 26..27 phase          fp16 LE (rad)
 *   byte  28     opacity        u8 / 255
 *   bytes 29..31 rgb            u8 / 255
 * Packed slots: [0:3]pos [3:6]scale [6:9]rgb [9]opacity [10:13]vel
 * [13:16]accel=0 [16]harmAmp [17]omega [18]phase
 */
export function decodeJsonVariantRecords(
  buffer: ArrayBuffer | Uint8Array,
  byteOffset: number,
  totalByteLength: number,
  binaryOffset: number,
  count: number,
  header: FourDVHeader,
): Float32Array {
  const stride = 32;
  if (binaryOffset < 0 || count < 0 || binaryOffset + count * stride > totalByteLength) {
    throw new Error(
      `4DV_FORMAT_ERROR: JSON-variant records out of bounds. offset=${binaryOffset} count=${count} fileSize=${totalByteLength}`
    );
  }

  const dataView = new DataView(buffer instanceof Uint8Array ? buffer.buffer : buffer, byteOffset, totalByteLength);
  const out = new Float32Array(count * 19);
  const sMax = header.scaleMax > 0 ? header.scaleMax : 1.0;

  let src = binaryOffset;
  for (let i = 0; i < count; i++) {
    const dst = i * 19;

    out[dst + 0] = readFp16(dataView, src + 0);
    out[dst + 1] = readFp16(dataView, src + 2);
    out[dst + 2] = readFp16(dataView, src + 4);

    out[dst + 3] = (dataView.getUint16(src + 6, true) / 65535) * sMax;
    out[dst + 4] = (dataView.getUint16(src + 8, true) / 65535) * sMax;
    out[dst + 5] = (dataView.getUint16(src + 10, true) / 65535) * sMax;

    out[dst + 6] = dataView.getUint8(src + 29) / 255;
    out[dst + 7] = dataView.getUint8(src + 30) / 255;
    out[dst + 8] = dataView.getUint8(src + 31) / 255;
    out[dst + 9] = dataView.getUint8(src + 28) / 255;

    out[dst + 10] = readFp16(dataView, src + 18) * VELOCITY_SCALE;
    out[dst + 11] = readFp16(dataView, src + 20) * VELOCITY_SCALE;
    out[dst + 12] = readFp16(dataView, src + 22) * VELOCITY_SCALE;

    out[dst + 13] = 0;
    out[dst + 14] = 0;
    out[dst + 15] = 0;

    const aX = dataView.getUint16(src + 12, true);
    const aY = dataView.getUint16(src + 14, true);
    const aZ = dataView.getUint16(src + 16, true);
    out[dst + 16] = ((aX + aY + aZ) / 3 / 65535) * A_SCALE;
    out[dst + 17] = readFp16(dataView, src + 24);
    out[dst + 18] = readFp16(dataView, src + 26);

    src += stride;
  }

  return out;
}

/**
 * Decodes a full JSON-header-variant container into a Decoded4DScene.
 */
export function buildJsonVariantScene(
  buffer: ArrayBuffer | Uint8Array,
  header: FourDVHeader,
  toc: FourDVTocEntry[],
  binaryOffset: number,
  json: Record<string, any>,
): Decoded4DScene {
  const byteOffset = buffer instanceof Uint8Array ? buffer.byteOffset : 0;
  const totalByteLength = buffer.byteLength;

  const dynamicFloats = decodeJsonVariantRecords(
    buffer,
    byteOffset,
    totalByteLength,
    binaryOffset,
    header.dynamicGaussians,
    header,
  );

  const allGaussiansPacked = new Float32Array(header.totalGaussians * 19);
  const copyCount = Math.min(dynamicFloats.length, allGaussiansPacked.length);
  allGaussiansPacked.set(dynamicFloats.subarray(0, copyCount));

  return {
    header,
    toc,
    metadata: {
      title: json.title || json.name || '4DV Dynamic Scene',
      description: json.description || 'Decoded from JSON-header .4DV container',
      creationDate: json.creation_date || '',
      generator: json.generator || 'Python fourdv_encode.py',
      fps: header.fps,
      duration: header.duration,
      frameCount: header.frameCount,
      cameras: parseCaptureCameras(json),
    },
    staticAttributes: new Float32Array(0),
    dynamicAttributes: dynamicFloats,
    allGaussiansPacked,
  };
}
