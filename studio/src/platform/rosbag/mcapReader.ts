/**
 * MCAP container reader for rosbag2 datasets.
 *
 * Wraps `@mcap/core`'s indexed reader behind a random-access source so both
 * local directory handles and remote (HTTP Range) files can be read. Exposes
 * episode discovery, topic discovery and message iteration - the operations
 * the Python bridge (`rosbag_studio_preview.py`) performs via rosbag2_py.
 */
import { McapIndexedReader } from "@mcap/core";
import type { IReadable } from "@mcap/core";
import {
  getReaderForSchema,
  decodeMessage,
  stampToNs,
  type SchemaLike,
  type JointStateMsg,
  type Float64MultiArrayMsg,
  type ImageMsg,
  type CompressedImageMsg,
} from "./rosMsgDefs";

/** Random-access byte source for one mcap file. */
export interface McapByteSource {
  size(): Promise<bigint>;
  read(offset: bigint, length: bigint): Promise<Uint8Array>;
}

export interface TopicInfo {
  name: string;
  schemaName: string;
  channelId: number;
}

export interface ImageTopic extends TopicInfo {
  camera: string;
  isDepth: boolean;
  isH264: boolean;
  isRaw: boolean;
  /** Lower rank wins when several topics map to the same camera. */
  rank: number;
}

export interface EpisodeRef {
  index: number;
  /** Logical path of the mcap within the dataset, e.g. `episode_0000/episode_0000_0.mcap`. */
  path: string;
  /** Directory prefix that also holds metadata.yaml (or '' for single-file bags). */
  bagDir: string;
}

export interface DecodedMessage<T = unknown> {
  topic: string;
  logTimeNs: number;
  /** Message receive timestamp (mcap log time), ns. */
  receiveNs: number;
  value: T;
}

function toIReadable(source: McapByteSource): IReadable {
  return {
    size: () => source.size(),
    read: (offset: bigint, size: bigint) => source.read(offset, size),
  };
}

/**
 * rosbag2 writes MCAP chunks uncompressed by default (`compression_mode=none`),
 * so no decompress handlers are needed. If a future bag uses zstd/lz4,
 * McapIndexedReader surfaces a clear unsupported-compression error.
 */
function buildDecompressHandlers(): Record<string, (data: Uint8Array, size: bigint) => Uint8Array> {
  return {};
}

export class McapReader {
  private readonly reader: McapIndexedReader;
  private readonly channelsById: Map<number, TopicInfo>;
  private readonly schemaById: Map<number, SchemaLike>;

  private constructor(
    reader: McapIndexedReader,
    topics: TopicInfo[],
    schemaById: Map<number, SchemaLike>,
  ) {
    this.reader = reader;
    this.channelsById = new Map(topics.map((t) => [t.channelId, t]));
    this.schemaById = schemaById;
  }

  static async open(source: McapByteSource): Promise<McapReader> {
    const reader = await McapIndexedReader.Initialize({
      readable: toIReadable(source),
      decompressHandlers: buildDecompressHandlers(),
      messageIndexCacheSizeBytes: 8 * 1024 * 1024,
    });
    const topics: TopicInfo[] = [];
    const schemaById = new Map<number, SchemaLike>();
    for (const [id, channel] of reader.channelsById) {
      const schema = reader.schemasById.get(channel.schemaId);
      const schemaName = schema?.name ?? "";
      topics.push({ name: channel.topic, schemaName, channelId: id });
      if (schema) schemaById.set(id, schema as SchemaLike);
    }
    return new McapReader(reader, topics, schemaById);
  }

  topics(): TopicInfo[] {
    return [...this.channelsById.values()];
  }

  /** Camera topics grouped by camera name, mirroring Python `image_topics()`. */
  imageTopics(): ImageTopic[] {
    const out: ImageTopic[] = [];
    for (const topic of this.channelsById.values()) {
      // rosbag2 mcap uses `sensor_msgs/msg/...`; older bags may use `sensor_msgs/...`.
      const schema = topic.schemaName.replace(/\/msg\//, "/");
      const isImage =
        schema === "sensor_msgs/Image" ||
        schema === "sensor_msgs/CompressedImage";
      if (!isImage) continue;
      const segments = topic.name.split("/").filter(Boolean);
      const cameraMatch = segments.find((s) => /^camera\d+$/i.test(s));
      const isDepth = topic.name.toLowerCase().includes("depth");
      const isH264 = topic.name.endsWith("/image_h264");
      const isRaw = topic.schemaName === "sensor_msgs/Image";
      const camera = cameraMatch
        ? cameraMatch + (isDepth ? "_depth" : "")
        : topic.name.replace(/^\/+|\/+$/g, "").replace(/[^A-Za-z0-9_]+/g, "_") + (isDepth ? "_depth" : "");
      const rank = isH264 ? 0 : isRaw ? 1 : topic.name.includes("/preview/") ? 3 : 2;
      out.push({ ...topic, camera, isDepth, isH264, isRaw, rank });
    }
    // Keep the best-ranked topic per camera (Python keeps min rank).
    const best = new Map<string, ImageTopic>();
    for (const t of out) {
      const prev = best.get(t.camera);
      if (!prev || t.rank < prev.rank) best.set(t.camera, t);
    }
    return [...best.values()].sort((a, b) => a.camera.localeCompare(b.camera));
  }

  /**
   * Earliest/latest message log time across all topics (ns).
   * Uses the MCAP Statistics record when present (no chunk reads) and only
   * falls back to iterating messages for files without statistics.
   */
  async timeRange(): Promise<{ startNs: number; endNs: number; count: number } | null> {
    const stats = this.reader.statistics;
    if (stats && stats.messageCount > 0n && stats.messageStartTime <= stats.messageEndTime) {
      return {
        startNs: Number(stats.messageStartTime),
        endNs: Number(stats.messageEndTime),
        count: Number(stats.messageCount),
      };
    }
    let start = Infinity;
    let end = -Infinity;
    let count = 0;
    for await (const msg of this.reader.readMessages()) {
      const t = Number(msg.logTime);
      if (!Number.isFinite(t)) continue;
      start = Math.min(start, t);
      end = Math.max(end, t);
      count += 1;
    }
    if (!count) return null;
    return { startNs: start, endNs: end, count };
  }

  /**
   * Iterate decoded messages for a topic. Only the message types this
   * subsystem understands are decoded; unknown topics are skipped.
   */
  async *readMessages(topic: TopicInfo): AsyncGenerator<DecodedMessage> {
    const schema = this.schemaById.get(topic.channelId);
    const msgReader = getReaderForSchema(schema);
    if (!msgReader) return;
    for await (const msg of this.reader.readMessages({ topics: [topic.name] })) {
      const value = decodeMessage(msgReader, msg.data);
      if (value == null) continue;
      yield {
        topic: topic.name,
        logTimeNs: Number(msg.logTime),
        receiveNs: Number(msg.logTime),
        value,
      };
    }
  }

  /** Convenience: decode JointState messages from `/joint_states`. */
  async readJointStates(topicName = "/joint_states"): Promise<DecodedMessage<JointStateMsg>[]> {
    const topic = this.topics().find((t) => t.name === topicName);
    if (!topic) return [];
    const out: DecodedMessage<JointStateMsg>[] = [];
    for await (const m of this.readMessages(topic)) out.push(m as DecodedMessage<JointStateMsg>);
    return out;
  }

  async readFloatArray(topicName: string): Promise<DecodedMessage<Float64MultiArrayMsg>[]> {
    const topic = this.topics().find((t) => t.name === topicName);
    if (!topic) return [];
    const out: DecodedMessage<Float64MultiArrayMsg>[] = [];
    for await (const m of this.readMessages(topic)) out.push(m as DecodedMessage<Float64MultiArrayMsg>);
    return out;
  }

  async readImages(topic: ImageTopic): Promise<DecodedMessage<ImageMsg | CompressedImageMsg>[]> {
    const out: DecodedMessage<ImageMsg | CompressedImageMsg>[] = [];
    for await (const m of this.readMessages(topic)) {
      out.push(m as DecodedMessage<ImageMsg | CompressedImageMsg>);
    }
    return out;
  }

  /** Capture stamp from a ROS2 image header (nanoseconds). */
  captureNs(value: ImageMsg | CompressedImageMsg): number {
    return stampToNs((value as ImageMsg).header?.stamp);
  }
}

/** Discover episode mcap paths from a dataset directory listing. */
export function discoverEpisodes(paths: string[]): EpisodeRef[] {
  const mcapPaths = paths.filter((p) => p.toLowerCase().endsWith(".mcap"));
  // A single bag at the dataset root.
  const rootBags = mcapPaths.filter((p) => !p.includes("/"));
  if (rootBags.length) {
    return rootBags.map((path, i) => ({ index: i, path, bagDir: "" }));
  }
  // Otherwise group by episode_NNNN directories.
  const episodes: EpisodeRef[] = [];
  const byDir = new Map<string, string>();
  for (const p of mcapPaths) {
    const slash = p.indexOf("/");
    if (slash < 0) continue;
    const dir = p.slice(0, slash);
    if (/^episode_\d+$/.test(dir)) byDir.set(dir, p);
  }
  const dirs = [...byDir.keys()].sort((a, b) => {
    const na = Number(a.split("_")[1]);
    const nb = Number(b.split("_")[1]);
    return na - nb;
  });
  dirs.forEach((dir, i) => {
    episodes.push({ index: i, path: byDir.get(dir)!, bagDir: dir });
  });
  return episodes;
}
