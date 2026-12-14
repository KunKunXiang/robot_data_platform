/**
 * Image decoding helpers ported from `bridge/rosbag_studio_preview.py`:
 * H264 stays as encoded packets (stream copy), JPEG/PNG decode to bitmaps,
 * raw encodings and depth are rendered to RGBA/TURBO colour.
 */
import type { ImageMsg, CompressedImageMsg } from "./rosMsgDefs";
import { stripStartCode } from "./videoMux";

export interface H264AccessUnit {
  /** Encoded H264 access unit bytes, starting at the NAL header (no start code). */
  data: Uint8Array;
  /** Presentation timestamp, ns (capture stamp from header or receive fallback). */
  ptsNs: number;
  /** True when this AU starts with SPS and is a random-access (IDR) keyframe. */
  keyframe: boolean;
}

const NAL_IDR = 5;
const NAL_SPS = 7;
const NAL_PPS = 8;

/**
 * Visit the NAL unit types of an Annex-B access unit without allocating.
 * Start codes are 0x000001 or 0x00000001; the type is the low 5 bits of the
 * NAL header byte that follows.
 */
function forEachNalType(data: Uint8Array, visit: (type: number) => boolean | void): void {
  const n = data.length;
  for (let i = 0; i + 2 < n; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue;
    let header = -1;
    if (data[i + 2] === 1) header = i + 3;
    else if (data[i + 2] === 0 && i + 3 < n && data[i + 3] === 1) header = i + 4;
    if (header < 0 || header >= n) {
      if (header >= n) break;
      continue;
    }
    if (visit(data[header] & 0x1f) === false) return;
    i = header - 1; // continue scanning after this NAL header
  }
}

/** True when a NAL access unit starts with SPS (type 7). */
export function hasSps(data: Uint8Array): boolean {
  let first = true;
  let found = false;
  forEachNalType(data, (type) => {
    if (first) {
      first = false;
      found = type === NAL_SPS;
      return false;
    }
    return true;
  });
  return found;
}

interface H264NalSummary {
  hasSps: boolean;
  hasPps: boolean;
  hasIdr: boolean;
  /** True when the first NAL is (or SPS is immediately followed by) an IDR picture. */
  hasKeyframe: boolean;
}

/** True if the message carries H264 based on topic/format name. */
export function isH264Topic(topicName: string, format: string): boolean {
  return topicName.endsWith("/image_h264") || format.toLowerCase().includes("h264");
}

/**
 * Extract H264 access units from CompressedImage messages.
 *
 * rosbag2 publishes one complete access unit per message (no B-frames in the
 * SO-101 stream), so each message maps to one packet. Identical to the Python
 * `remux_h264`: a recording that starts mid-GOP (this platform's camera stream
 * repeats SPS/PPS before every IDR, so an IDR can appear without SPS) is
 * undecodable until the first access unit that carries both SPS and an IDR.
 * Messages before that are dropped; once started, every message is kept.
 */
export function h264AccessUnits(
  messages: Array<{ value: CompressedImageMsg; ptsNs: number }>,
): H264AccessUnit[] {
  const out: H264AccessUnit[] = [];
  let started = false;
  for (const { value, ptsNs } of messages) {
    const data = value.data;
    if (!data || data.byteLength === 0) continue;
    const summary = summarizeNals(data);
    if (!started) {
      if (!(summary.hasSps && summary.hasKeyframe)) continue; // wait for first decodable IDR
      started = true;
    }
    out.push({ data: stripStartCode(data), ptsNs, keyframe: summary.hasKeyframe });
  }
  return out;
}

function summarizeNals(data: Uint8Array): H264NalSummary {
  const summary: H264NalSummary = {
    hasSps: false,
    hasPps: false,
    hasIdr: false,
    hasKeyframe: false,
  };
  let firstType = -1;
  let previousWasSps = false;
  forEachNalType(data, (type) => {
    if (firstType < 0) firstType = type;
    if (type === NAL_SPS) summary.hasSps = true;
    else if (type === NAL_PPS) summary.hasPps = true;
    else if (type === NAL_IDR) summary.hasIdr = true;
    // Keyframe: access unit starts with SPS and contains an IDR, or is an IDR
    // directly. Mirrors Python's `any(nal and nal[0] & 31 == 5 ...)` combined
    // with the SPS requirement at container creation.
    if (type === NAL_IDR && (firstType === NAL_IDR || firstType === NAL_SPS || previousWasSps)) {
      summary.hasKeyframe = true;
    }
    previousWasSps = type === NAL_SPS;
  });
  return summary;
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
