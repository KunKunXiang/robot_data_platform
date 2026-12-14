/**
 * H264 stream-copy remux: wrap encoded H264 NAL units from rosbag2 into a
 * browser-playable MP4 without re-encoding (preserves capture cadence/quality).
 *
 * Uses mediabunny's EncodedVideoPacketSource. Packet data must be AVCC (length
 * prefixed); rosbag2 carries Annex-B, so NALs are converted via mediabunny's
 * `iterateAvcNalUnits` / `concatAvcNalUnits`. The first keyframe's SPS/PPS form
 * the `avcC` decoder config description.
 */
import type { H264AccessUnit } from "./decoders";

/** NAL unit types. */
const NAL_SPS = 7;
const NAL_PPS = 8;

/**
 * Strip the leading Annex-B start code. rosbag2 camera topics carry one
 * access unit per message, which may begin with 0x00000001 or 0x000001.
 */
export function stripStartCode(data: Uint8Array): Uint8Array {
  if (data.length >= 4 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] === 1) {
    return data.subarray(4);
  }
  if (data.length >= 3 && data[0] === 0 && data[1] === 0 && data[2] === 1) {
    return data.subarray(3);
  }
  return data;
}

/** Split an Annex-B buffer into NAL units (without their start codes). */
function splitAnnexB(data: Uint8Array): Uint8Array[] {
  const nals: Uint8Array[] = [];
  const view = stripStartCode(data);
  let start = 0;
  for (let j = 0; j + 2 < view.length; j++) {
    if (view[j] !== 0 || view[j + 1] !== 0) continue;
    let next = -1;
    if (view[j + 2] === 1) next = j + 3;
    else if (view[j + 2] === 0 && j + 3 < view.length && view[j + 3] === 1) next = j + 4;
    if (next >= 0) {
      if (j > start) nals.push(view.subarray(start, j));
      start = next;
      j = next - 1;
    }
  }
  if (view.length > start) nals.push(view.subarray(start, view.length));
  return nals.filter((nal) => nal.length > 0);
}

function nalType(nal: Uint8Array): number {
  return nal.length ? nal[0] & 0x1f : 0;
}

/** Bit reader for H264 RBSP (Exp-Golomb coded). */
class BitReader {
  private pos = 0;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  bit(): number {
    const byte = this.bytes[this.pos >> 3];
    return byte === undefined ? 0 : (byte >> (7 - (this.pos++ & 7))) & 1;
  }
  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | this.bit();
    return v;
  }
  /** Unsigned Exp-Golomb code. */
  ue(): number {
    let zeros = 0;
    while (this.bit() === 0 && zeros < 32) zeros++;
    return zeros === 0 ? 0 : (1 << zeros) - 1 + this.bits(zeros);
  }
  se(): number {
    const k = this.ue();
    return (k & 1) ? (k + 1) / 2 : -(k / 2);
  }
}

/** Remove H264 emulation-prevention bytes (0x00 0x00 0x03 -> 0x00 0x00). */
function unescapeRbsp(nal: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < nal.length; i++) {
    if (i + 2 < nal.length && nal[i] === 0 && nal[i + 1] === 0 && nal[i + 2] === 3) {
      out.push(0, 0);
      i += 2;
    } else {
      out.push(nal[i]);
    }
  }
  return new Uint8Array(out);
}

/** Parse coded width/height from an SPS NAL (including its 1-byte header). */
export function parseSpsDimensions(sps: Uint8Array): { width: number; height: number } {
  const rbsp = unescapeRbsp(sps.subarray(1)); // skip NAL header
  const br = new BitReader(rbsp);
  const profile = br.bits(8);
  br.bits(8); // constraint flags + reserved
  br.bits(8); // level_idc
  br.ue(); // seq_parameter_set_id
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    const chroma = br.ue();
    if (chroma === 3) br.bits(1); // separate_colour_plane_flag
    br.ue(); // bit_depth_luma_minus8
    br.ue(); // bit_depth_chroma_minus8
    br.bits(1); // qpprime_y_zero_transform_bypass_flag
    if (br.bits(1)) {
      const count = profile === 144 || profile === 110 || profile === 122 || profile === 244 || profile === 44 || profile === 83 || profile === 86 || profile === 118 || profile === 128 || profile === 138 || profile === 139 || profile === 134 || profile === 135 ? 8 : 12;
      for (let i = 0; i < count; i++) {
        if (br.bits(1)) {
          const size = i < 6 ? 16 : 64;
          for (let j = 0; j < size; j++) br.se();
        }
      }
    }
  }
  br.ue(); // log2_max_frame_num_minus4
  const pocType = br.ue();
  if (pocType === 0) {
    br.ue(); // log2_max_pic_order_cnt_lsb_minus4
  } else if (pocType === 1) {
    br.bits(1); // delta_pic_order_always_zero_flag
    br.se(); // offset_for_non_ref_pic
    br.se(); // offset_for_top_to_bottom_field
    const n = br.ue();
    for (let i = 0; i < n; i++) br.se();
  }
  br.ue(); // max_num_ref_frames
  br.bits(1); // gaps_in_frame_num_value_allowed_flag
  const widthMbs = br.ue() + 1;
  const heightMapUnits = br.ue() + 1;
  const frameMbsOnly = br.bits(1);
  const width = widthMbs * 16;
  const height = heightMapUnits * 16 * (2 - frameMbsOnly);
  if (width < 1 || height < 1 || width > 8192 || height > 8192) return { width: 0, height: 0 };
  return { width, height };
}

/** Build an AVCDecoderConfigurationRecord (avcC) from SPS/PPS NALs. */
function buildAvcC(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const out = new Uint8Array(6 + 2 + sps.length + 1 + 2 + pps.length);
  let o = 0;
  out[o++] = 1; // configurationVersion
  out[o++] = sps[1]; // AVCProfileIndication
  out[o++] = sps[2]; // profile_compatibility
  out[o++] = sps[3]; // AVCLevelIndication
  out[o++] = 0xff; // lengthSizeMinusOne = 3 (4 bytes) + reserved
  out[o++] = 0xe1; // numOfSPS = 1 + reserved
  out[o++] = (sps.length >> 8) & 0xff;
  out[o++] = sps.length & 0xff;
  out.set(sps, o); o += sps.length;
  out[o++] = 1; // numOfPPS = 1
  out[o++] = (pps.length >> 8) & 0xff;
  out[o++] = pps.length & 0xff;
  out.set(pps, o);
  return out;
}

export interface MuxResult {
  blob: Blob;
  fps: number;
  frameCount: number;
  durationSec: number;
  width: number;
  height: number;
}

/**
 * Repack H264 access units into an MP4 Blob.
 *
 * - ptsNs: presentation timestamps in nanoseconds (already time-synchronised).
 * - durationNs: nominal frame duration; if <= 0 it is derived from the median
 *   pts delta (matching Python's period=median(diff)).
 */
export async function muxH264ToMp4(
  units: H264AccessUnit[],
  opts: { fps?: number; durationNs?: number } = {},
): Promise<MuxResult | null> {
  if (!units.length) return null;

  // Normalise timestamps relative to the first frame: rosbag capture stamps
  // are absolute (e.g. 1.0s) and would otherwise create leading blank time.
  const originNs = units[0].ptsNs;

  // Collect SPS/PPS from the first keyframe for the decoder config.
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  const firstNals = splitAnnexB(units[0].data);
  for (const nal of firstNals) {
    const t = nalType(nal);
    if (t === NAL_SPS && !sps) sps = nal;
    if (t === NAL_PPS && !pps) pps = nal;
  }
  if (!sps || !pps) return null; // cannot describe the stream

  // Duration / fps derivation.
  let period = opts.durationNs ?? 0;
  if (period <= 0 && units.length > 1) {
    const deltas: number[] = [];
    for (let i = 1; i < units.length; i++) {
      const d = units[i].ptsNs - units[i - 1].ptsNs;
      if (d > 0) deltas.push(d);
    }
    if (deltas.length) {
      deltas.sort((a, b) => a - b);
      period = deltas[Math.floor(deltas.length / 2)];
    }
  }
  if (period <= 0) period = 33_333_333;
  const fps = opts.fps ?? Math.max(1, Math.round(1_000_000_000 / period));
  const durationSec = (units.length * period) / 1_000_000_000;

  // mediabunny requires positive codedWidth/codedHeight in decoderConfig.
  const dims = parseSpsDimensions(sps);
  const width = dims.width;
  const height = dims.height;
  if (width < 1 || height < 1) return null;

  const mediabunny = await import("mediabunny");
  const {
    Output,
    Mp4OutputFormat,
    BufferTarget,
    EncodedVideoPacketSource,
    EncodedPacket,
  } = mediabunny;

  const target = new BufferTarget();
  const output = new Output({
    format: new Mp4OutputFormat(),
    target,
  });
  const avcC = buildAvcC(sps, pps);
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  const codec = `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
  const videoSource = new EncodedVideoPacketSource("avc");
  const decoderConfig = {
    codec,
    codedWidth: width,
    codedHeight: height,
    description: avcC,
  } as VideoDecoderConfig;
  output.addVideoTrack(videoSource, {
    frameRate: fps,
    decoderConfig,
  });

  await output.start();

  let firstMetaSent = false;
  for (const unit of units) {
    // Convert Annex-B to AVCC (length-prefixed) NALs.
    const nals = splitAnnexB(unit.data)
      .filter((nal) => nalType(nal) !== NAL_SPS && nalType(nal) !== NAL_PPS);
    if (!nals.length) continue;
    const avcc = concatAvcc(nals);
    const packet = new EncodedPacket(
      avcc,
      unit.keyframe ? "key" : "delta",
      (unit.ptsNs - originNs) / 1_000_000_000,
      period / 1_000_000_000,
    );
    if (!firstMetaSent) {
      await videoSource.add(packet, { decoderConfig });
      firstMetaSent = true;
    } else {
      await videoSource.add(packet);
    }
  }
  await output.finalize();

  if (!target.buffer) return null;
  return {
    blob: new Blob([target.buffer], { type: "video/mp4" }),
    fps,
    frameCount: units.length,
    durationSec,
    width,
    height,
  };
}

/** Join NAL units into AVCC format (4-byte length prefixes). */
function concatAvcc(nals: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const n of nals) total += 4 + n.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const n of nals) {
    out[o++] = (n.length >> 24) & 0xff;
    out[o++] = (n.length >> 16) & 0xff;
    out[o++] = (n.length >> 8) & 0xff;
    out[o++] = n.length & 0xff;
    out.set(n, o);
    o += n.length;
  }
  return out;
}
