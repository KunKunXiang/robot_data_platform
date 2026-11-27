/**
 * Image decoding helpers ported from `bridge/rosbag_studio_preview.py`:
 * H264 stays as encoded packets (stream copy), JPEG/PNG decode to bitmaps,
 * raw encodings and depth are rendered to RGBA/TURBO colour.
 */
import type { ImageMsg, CompressedImageMsg } from "./rosMsgDefs";

export interface H264AccessUnit {
  /** Encoded H264 access unit bytes (Annex-B NALs). */
  data: Uint8Array;
  /** Presentation timestamp, ns (capture stamp from header or receive fallback). */
  ptsNs: number;
  /** True when this AU starts with SPS (keyframe). */
  keyframe: boolean;
}

/** Annex-B NAL start codes: 0x000001 or 0x00000001. */
function nalUnitType(data: Uint8Array, offset: number): number {
  // offset points at the NAL header byte (after start code).
  return data[offset] & 0x1f;
}

/** True when a NAL access unit starts with SPS (type 7) - a keyframe. */
export function hasSps(data: Uint8Array): boolean {
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      return nalUnitType(data, i + 3) === 7;
    }
    if (i + 4 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
      return nalUnitType(data, i + 4) === 7;
    }
  }
  return false;
}

/** True if the message carries H264 based on topic/format name. */
export function isH264Topic(topicName: string, format: string): boolean {
  return topicName.endsWith("/image_h264") || format.toLowerCase().includes("h264");
}

/**
 * Extract H264 access units from CompressedImage messages.
 *
 * rosbag2 publishes one complete access unit per message (no B-frames in the
 * SO-101 stream), so each message maps to one packet. SPS-less packets before
 * the first keyframe are dropped to avoid undecodable leading frames.
 */
export function h264AccessUnits(
  messages: Array<{ value: CompressedImageMsg; ptsNs: number }>,
): H264AccessUnit[] {
  const out: H264AccessUnit[] = [];
  let seenKeyframe = false;
  for (const { value, ptsNs } of messages) {
    const data = value.data;
    if (!data || data.byteLength === 0) continue;
    const keyframe = hasSps(data);
    if (!seenKeyframe) {
      if (!keyframe) continue; // wait for first keyframe
      seenKeyframe = true;
    }
    out.push({ data, ptsNs, keyframe });
  }
  return out;
}

/**
 * Decode a JPEG/PNG CompressedImage into an ImageBitmap.
 * `compressedDepth` is intentionally unsupported (original values only in bag).
 */
export async function decodeCompressedBitmap(
  msg: CompressedImageMsg,
): Promise<ImageBitmap | null> {
  if (msg.format.toLowerCase().includes("compresseddepth")) return null;
  // Copy into a fresh ArrayBuffer-backed view to satisfy BlobPart typing.
  const bytes = new Uint8Array(msg.data.length);
  bytes.set(msg.data);
  const blob = new Blob([bytes], { type: "image/jpeg" });
  try {
    return await createImageBitmap(blob);
  } catch {
    return null;
  }
}

const TURBO_LUT = buildTurboLut();

function buildTurboLut(): Uint8Array {
  // Approximate Google Turbo colormap with a compact hue ramp; exact enough
  // for a preview. 0 -> black is applied separately.
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    // blue -> cyan -> green -> yellow -> red
    const r = Math.round(255 * Math.max(0, Math.min(1, Math.abs(t - 0.75) * 4)));
    const g = Math.round(255 * Math.max(0, Math.min(1, 1 - Math.abs(t - 0.5) * 4)));
    const b = Math.round(255 * Math.max(0, Math.min(1, Math.abs(t - 0.25) * 4)));
    lut[i * 3] = r;
    lut[i * 3 + 1] = g;
    lut[i * 3 + 2] = b;
  }
  return lut;
}

/** Colourise a depth image (metres, clipped 0..5) to RGBA via TURBO LUT. */
export function colorizeDepthToRgba(
  src: Uint8Array,
  width: number,
  height: number,
  bytesPerSample: number,
  littleEndian: boolean,
  scale: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
  for (let i = 0; i < width * height; i++) {
    const off = i * bytesPerSample;
    let raw: number;
    if (bytesPerSample === 2) raw = view.getUint16(off, littleEndian);
    else raw = view.getFloat32(off, littleEndian);
    const metres = bytesPerSample === 2 ? raw * scale : raw;
    const valid = Number.isFinite(metres) && metres > 0;
    const idx = valid ? Math.max(0, Math.min(255, Math.round((metres / 5) * 255))) : -1;
    const o = i * 4;
    if (idx >= 0) {
      out[o] = TURBO_LUT[idx * 3];
      out[o + 1] = TURBO_LUT[idx * 3 + 1];
      out[o + 2] = TURBO_LUT[idx * 3 + 2];
      out[o + 3] = 255;
    } else {
      // invalid depth -> black (matches Python)
      out[o] = out[o + 1] = out[o + 2] = 0;
      out[o + 3] = 255;
    }
  }
  return out;
}

export interface RawImageResult {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * Decode a raw sensor_msgs/Image into RGBA, mirroring Python `raw_image()`.
 * Handles mono8/bgr8/rgb8/bgra8/rgba8 plus 16UC1/32FC1 depth.
 */
export function decodeRawImage(msg: ImageMsg): RawImageResult | null {
  const { encoding } = msg;
  const enc = encoding.toLowerCase();
  const width = msg.width;
  const height = msg.height;
  if (width < 1 || height < 1) return null;
  const step = msg.step || width;
  const littleEndian = !msg.is_bigendian;

  const isDepth = enc === "16uc1" || enc === "mono16" || enc === "32fc1";
  if (isDepth) {
    const bytes = enc === "32fc1" ? 4 : 2;
    const rgba = colorizeDepthToRgba(msg.data, width, height, bytes, littleEndian, bytes === 2 ? 0.001 : 1);
    return { rgba, width, height };
  }

  let channels: number;
  if (enc === "mono8" || enc === "8uc1") channels = 1;
  else if (enc === "bgr8" || enc === "rgb8") channels = 3;
  else if (enc === "bgra8" || enc === "rgba8") channels = 4;
  else return null;

  if (step < width * channels || msg.data.byteLength < height * step) return null;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = y * step;
    for (let x = 0; x < width; x++) {
      const s = row + x * channels;
      const d = (y * width + x) * 4;
      if (channels === 1) {
        const v = msg.data[s];
        out[d] = out[d + 1] = out[d + 2] = v;
      } else if (enc === "bgr8" || enc === "bgra8") {
        out[d] = msg.data[s + 2];
        out[d + 1] = msg.data[s + 1];
        out[d + 2] = msg.data[s];
      } else {
        out[d] = msg.data[s];
        out[d + 1] = msg.data[s + 1];
        out[d + 2] = msg.data[s + 2];
      }
      out[d + 3] = 255;
    }
  }
  return { rgba: out, width, height };
}
