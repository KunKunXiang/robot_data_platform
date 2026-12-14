/**
 * DataSource wrapper that presents a ROS 2 bag dataset as a virtual LeRobot
 * v2.1 dataset, so the existing loader/adapters/viewer work unchanged.
 *
 * No server-side conversion, no on-disk preview cache: parquet rows and MP4
 * blobs are generated lazily and cached in memory with an LRU.
 */
import type { DataSource } from "../../core/datasource/types";
import {
  McapReader,
  discoverEpisodes,
  type EpisodeRef,
  type McapByteSource,
} from "../rosbag/mcapReader";
import { h264AccessUnits, type H264AccessUnit } from "../rosbag/decoders";
import {
  buildNumericGrid,
  STATE_TOPIC,
  ARM_TOPIC,
  GRIPPER_TOPIC,
} from "../rosbag/numeric";
import { buildEpisodeParquet } from "../rosbag/parquetWriter";
import { muxH264ToMp4 } from "../rosbag/videoMux";

const DEFAULT_FPS = 30;

/** Fallback task label when an episode has no sidecar task description. */
const FALLBACK_TASK = "rosbag replay";

/** Metadata gathered from one episode's mcap, enough to serve virtual files. */
interface EpisodeMeta {
  ref: EpisodeRef;
  fps: number;
  frameCount: number;
  startNs: number;
  reader: McapReader;
  cameraTopics: string[];
  h264Topic: string | null;
  rowOffset: number;
  /** Task description from the recorder's episode sidecar (or fallback). */
  task: string;
  /** Index into the deduplicated task list (meta/tasks.jsonl). */
  taskIndex: number;
}

interface BlobEntry {
  url: string;
}

/** Map the buffer size of a blob URL cache to a rough byte budget. */
class BlobUrlLru {
  private readonly map = new Map<string, BlobEntry>();
  private readonly urls = new Set<string>();
  private readonly maxEntries: number;
  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  get(path: string): string | undefined {
    const entry = this.map.get(path);
    if (!entry) return undefined;
    // refresh insertion order
    this.map.delete(path);
    this.map.set(path, entry);
    return entry.url;
  }

  set(path: string, url: string): void {
    const old = this.map.get(path);
    if (old) this.urls.delete(old.url);
    this.map.set(path, { url });
    this.urls.add(url);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const removed = this.map.get(oldest);
      if (removed) this.urls.delete(removed.url);
      this.map.delete(oldest);
    }
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  delete(path: string): void {
    const removed = this.map.get(path);
    if (removed) this.urls.delete(removed.url);
    this.map.delete(path);
  }

  revokeAll(): void {
    for (const url of this.urls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
    this.urls.clear();
    this.map.clear();
  }
}

/**
 * Adapt a DataSource file to the random-access interface @mcap/core needs.
 *
 * For HTTP-backed sources (platform manifest) we use Range requests so only
 * the MCAP summary/chunks actually needed are fetched - a full 315 MB episode
 * must never be loaded into the browser just to list episodes. Blob-backed
 * local sources fall back to one cached full read.
 */
function dataSourceByteSource(inner: DataSource, path: string): McapByteSource {
  let whole: Promise<Uint8Array> | null = null;
  const wholeBytes = () => (whole ??= inner.readBytes(path));

  // Try to obtain a remote URL that supports Range.
  let urlPromise: Promise<string> | null = null;
  const remoteUrl = async (): Promise<string | null> => {
    if (!inner.getObjectUrl) return null;
    try {
      urlPromise ??= Promise.resolve(inner.getObjectUrl(path));
      const url = await urlPromise;
      return /^https?:\/\//i.test(url) ? url : null;
    } catch {
      return null;
    }
  };

  let sizePromise: Promise<bigint> | null = null;
  return {
    size: async () => {
      const url = await remoteUrl();
      if (url && !sizePromise) {
        sizePromise = fetch(url, { method: "HEAD" })
          .then((r) => BigInt(r.headers.get("content-length") ?? "0"))
          .catch(() => 0n);
      }
      if (sizePromise) {
        const s = await sizePromise;
        if (s > 0n) return s;
      }
      return BigInt((await wholeBytes()).byteLength);
    },
    read: async (offset: bigint, length: bigint) => {
      const url = await remoteUrl();
      if (url && length > 0n) {
        const end = offset + length - 1n;
        try {
          const res = await fetch(url, { headers: { Range: `bytes=${offset}-${end}` } });
          if (res.ok || res.status === 206) {
            return new Uint8Array(await res.arrayBuffer());
          }
        } catch {
          /* fall back to whole file */
        }
      }
      const b = await wholeBytes();
      const start = Number(offset);
      const end = Math.min(b.byteLength, start + Number(length));
      return b.subarray(start, end);
    },
  };
}

/**
 * Read the recorder's `task` description for an episode.
 *
 * The platform recorder writes one sidecar per episode next to the bag:
 * `episode_0000/episode_0000_0.mcap` + `episode_0000.json`, with fields
 * `{ dataset, task, robotType, episode, ... }`. Older/single-file exports put
 * the task in `episode.json` inside the bag directory. Both are optional; when
 * neither exists the episode keeps a generic label.
 */
async function readEpisodeTask(inner: DataSource, ref: EpisodeRef): Promise<string> {
  const candidates: string[] = [];
  if (ref.bagDir) {
    candidates.push(`${ref.bagDir}.json`, `${ref.bagDir}/episode.json`);
  } else {
    candidates.push("episode.json");
  }
  for (const candidate of candidates) {
    try {
      if (inner.exists && !(await inner.exists(candidate))) continue;
      const parsed = JSON.parse(await inner.readText(candidate)) as { task?: unknown };
      const task = typeof parsed?.task === "string" ? parsed.task.trim() : "";
      if (task) return task;
    } catch {
      /* sidecar missing or malformed: try the next candidate */
    }
  }
  return "";
}

export interface RosbagDataSourceOptions {
  fps?: number;
  maxCachedVideos?: number;
  /** Human-readable source label. */
  label?: string;
}

export class RosbagDataSource implements DataSource {
  private readonly inner: DataSource;
  private readonly paths: string[];
  private readonly opts: RosbagDataSourceOptions;
  private readonly blobLru: BlobUrlLru;

  private initialized = false;
  private episodes: EpisodeMeta[] = [];
  /** Deduplicated task labels in task_index order (mirrors meta/tasks.jsonl). */
  private tasksText: string[] = [];
  private virtualText = new Map<string, string>();
  private virtualBytes = new Map<string, Uint8Array>();
  private videoLoading = new Map<string, Promise<string>>();
  private parquetLoading = new Map<string, Promise<Uint8Array>>();

  constructor(inner: DataSource, paths: string[], opts: RosbagDataSourceOptions = {}) {
    this.inner = inner;
    this.paths = paths;
    this.opts = opts;
    this.blobLru = new BlobUrlLru(opts.maxCachedVideos ?? 4);
  }

  /** Whether a dataset directory looks like a rosbag (no info.json, has mcap). */
  static isRosbag(paths: string[]): boolean {
    return paths.some((p) => p.toLowerCase().endsWith(".mcap"));
  }

  private async ensureInit(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    const refs = discoverEpisodes(this.paths);
    if (!refs.length) throw new Error("未找到 ROS2 mcap 文件（仅支持 .mcap，不支持 .db3）");

    const fps = this.opts.fps ?? DEFAULT_FPS;
    // Open summaries concurrently (bounded) - each is a few Range requests.
    const concurrency = 6;
    const summaries: Array<EpisodeMeta | null> = new Array(refs.length).fill(null);
    for (let i = 0; i < refs.length; i += concurrency) {
      const batch = refs.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async (ref) => {
          try {
            const reader = await McapReader.open(dataSourceByteSource(this.inner, ref.path));
            const range = await reader.timeRange();
            if (!range) return null;
            const frameCount = Math.max(1, Math.round(((range.endNs - range.startNs) / 1e9) * fps) + 1);
            const imageTopics = reader.imageTopics();
            return {
              ref,
              fps,
              frameCount,
              startNs: range.startNs,
              reader,
              cameraTopics: imageTopics.map((t) => t.name),
              h264Topic: imageTopics.find((t) => t.isH264)?.name ?? null,
              rowOffset: 0,
              task: await readEpisodeTask(this.inner, ref),
              taskIndex: 0,
            } as EpisodeMeta;
          } catch (e) {
            console.warn(`[studio] skip episode ${ref.path}:`, e);
            return null;
          }
        }),
      );
      results.forEach((r, j) => (summaries[i + j] = r));
    }

    let rowOffset = 0;
    const episodes: EpisodeMeta[] = [];
    for (const s of summaries) {
      if (!s) continue;
      s.rowOffset = rowOffset;
      rowOffset += s.frameCount;
      episodes.push(s);
    }

    if (!episodes.length) throw new Error("所有 episode 均无可读消息");
    this.episodes = episodes;
    this.buildVirtualMetadata(episodes, fps, rowOffset);
  }

  private buildVirtualMetadata(episodes: EpisodeMeta[], fps: number, totalFrames: number): void {
    // Deduplicate task descriptions (from episode sidecars) so tasks.jsonl
    // lists each distinct task once, and every episode points at its index.
    const taskToIndex = new Map<string, number>();
    for (const ep of episodes) {
      const task = ep.task || FALLBACK_TASK;
      let index = taskToIndex.get(task);
      if (index === undefined) {
        index = taskToIndex.size;
        taskToIndex.set(task, index);
      }
      ep.taskIndex = index;
    }
    this.tasksText = [...taskToIndex.keys()];

    const cameras = new Set<string>();
    for (const ep of episodes) {
      for (const t of ep.reader.imageTopics()) cameras.add(`observation.images.${t.camera}`);
    }
    const features: Record<string, unknown> = {
      timestamp: { dtype: "float32", shape: [1], names: null },
      frame_index: { dtype: "int64", shape: [1], names: null },
      episode_index: { dtype: "int64", shape: [1], names: null },
      index: { dtype: "int64", shape: [1], names: null },
      task_index: { dtype: "int64", shape: [1], names: null },
      "observation.state": { dtype: "float32", shape: [6], names: null },
    };
    const hasH264 = episodes.some((e) => e.h264Topic);
    if (hasH264) {
      for (const cam of cameras) {
        features[cam] = { dtype: "video", shape: [1, 3, 1, 1], names: null, fps };
      }
    }
    const info = {
      codebase_version: "v2.1",
      robot_type: "so101_rosbag",
      total_episodes: episodes.length,
      total_frames: totalFrames,
      total_tasks: this.tasksText.length,
      total_videos: hasH264 ? cameras.size * episodes.length : 0,
      fps,
      chunks_size: 1000,
      data_path: "data/chunk-{episode_chunk:03d}/episode_{episode_index:06d}.parquet",
      video_path: hasH264
        ? "videos/chunk-{episode_chunk:03d}/{video_key}/episode_{episode_index:06d}.mp4"
        : null,
      splits: { train: `0:${episodes.length}` },
      source_format: "rosbag2",
      preview_only: true,
      features,
    };
    this.virtualText.set("meta/info.json", JSON.stringify(info));
    this.virtualText.set(
      "meta/tasks.jsonl",
      this.tasksText
        .map((task, index) => JSON.stringify({ task_index: index, task }))
        .join("\n") + "\n",
    );
    this.virtualText.set(
      "meta/episodes.jsonl",
      episodes
        .map((ep, i) =>
          JSON.stringify({
            episode_index: i,
            length: ep.frameCount,
            tasks: [this.tasksText[ep.taskIndex] ?? FALLBACK_TASK],
            task_index: ep.taskIndex,
          }),
        )
        .join("\n") + "\n",
    );
  }

  private episodeForPath(path: string): EpisodeMeta | null {
    const m = path.match(/episode_(\d+)\.parquet$/);
    if (!m) return null;
    return this.episodes[Number(m[1])] ?? null;
  }

  private videoEpisodeForPath(path: string): EpisodeMeta | null {
    const m = path.match(/episode_(\d+)\.mp4$/);
    if (!m) return null;
    return this.episodes[Number(m[1])] ?? null;
  }

  async exists(path: string): Promise<boolean> {
    await this.ensureInit();
    if (this.virtualText.has(path) || this.virtualBytes.has(path)) return true;
    if (/\.parquet$/.test(path)) return this.episodeForPath(path) !== null;
    if (/\.mp4$/.test(path)) return this.videoEpisodeForPath(path) !== null;
    return false;
  }

  async readText(path: string): Promise<string> {
    await this.ensureInit();
    const text = this.virtualText.get(path);
    if (text !== undefined) return text;
    throw new Error(`RosbagDataSource: no text at ${path}`);
  }

  async readBytes(path: string): Promise<Uint8Array> {
    await this.ensureInit();
    const existing = this.virtualBytes.get(path);
    if (existing) return existing;
    const ep = this.episodeForPath(path);
    if (!ep) throw new Error(`RosbagDataSource: no bytes at ${path}`);

    let loading = this.parquetLoading.get(path);
    if (!loading) {
      loading = this.buildParquet(ep)
        .then((bytes) => {
          this.virtualBytes.set(path, bytes);
          return bytes;
        })
        .finally(() => this.parquetLoading.delete(path));
      this.parquetLoading.set(path, loading);
    }
    return loading;
  }

  private async buildParquet(ep: EpisodeMeta): Promise<Uint8Array> {
    const jointMsgs = await ep.reader.readJointStates(STATE_TOPIC);
    const armMsgs = await ep.reader.readFloatArray(ARM_TOPIC);
    const gripperMsgs = await ep.reader.readFloatArray(GRIPPER_TOPIC);
    const numeric = buildNumericGrid(
      ep.startNs,
      ep.frameCount,
      ep.fps,
      jointMsgs,
      armMsgs,
      gripperMsgs,
    );
    return buildEpisodeParquet({
      episodeIndex: ep.ref.index,
      count: ep.frameCount,
      fps: ep.fps,
      rowOffset: ep.rowOffset,
      taskIndex: ep.taskIndex,
      numeric,
    });
  }

  async getObjectUrl(path: string): Promise<string> {
    await this.ensureInit();
    const ep = this.videoEpisodeForPath(path);
    if (!ep) throw new Error(`RosbagDataSource: no video at ${path}`);
    const cameraKey = this.cameraKeyFromVideoPath(path);
    const h264Topic = this.h264TopicForCamera(ep, cameraKey);
    if (!h264Topic) {
      throw new Error("该相机不是原生 H264，当前不支持视频回放（数值/episode 列表可用）");
    }

    const cacheKey = `${path}|${h264Topic}`;
    const cached = this.blobLru.get(cacheKey);
    if (cached) return cached;
    let loading = this.videoLoading.get(cacheKey);
    if (!loading) {
      loading = this.buildVideo(ep, h264Topic)
        .then((url) => {
          this.blobLru.set(cacheKey, url);
          return url;
        })
        .finally(() => this.videoLoading.delete(cacheKey));
      this.videoLoading.set(cacheKey, loading);
    }
    return loading;
  }

  /** Extract `observation.images.<camera>` from a video logical path. */
  private cameraKeyFromVideoPath(path: string): string | null {
    const m = path.match(/videos\/chunk-\d+\/([^/]+)\/episode_/);
    return m ? m[1] : null;
  }

  private h264TopicForCamera(ep: EpisodeMeta, cameraKey: string | null): string | null {
    if (!cameraKey) return ep.h264Topic;
    const camera = cameraKey.replace(/^observation\.images\./, "");
    const image = ep.reader.imageTopics().find((t) => t.camera === camera && t.isH264);
    return image?.name ?? null;
  }

  private async buildVideo(ep: EpisodeMeta, h264Topic: string): Promise<string> {
    const topic = ep.reader.topics().find((t) => t.name === h264Topic);
    if (!topic) throw new Error("H264 topic 不存在");
    const images = await ep.reader.readImages({
      ...topic,
      camera: "camera",
      isDepth: false,
      isH264: true,
      isRaw: false,
      rank: 0,
    });
    const units: H264AccessUnit[] = h264AccessUnits(
      images.map((m) => ({
        value: m.value as import("../rosbag/rosMsgDefs").CompressedImageMsg,
        ptsNs: ep.reader.captureNs(m.value) || m.receiveNs,
      })),
    );
    const result = await muxH264ToMp4(units, { fps: ep.fps });
    if (!result) throw new Error("H264 remux 失败（缺少 SPS/PPS）");
    return URL.createObjectURL(result.blob);
  }

  async listPaths(): Promise<string[]> {
    await this.ensureInit();
    return [...this.virtualText.keys(), ...this.episodes.map((ep) => {
      const chunk = Math.floor(ep.ref.index / 1000);
      return `data/chunk-${String(chunk).padStart(3, "0")}/episode_${String(ep.ref.index).padStart(6, "0")}.parquet`;
    })];
  }

  invalidateObjectUrl(path: string): void {
    // cache keys are `${path}|${topic}`; revoke every variant for this path.
    for (const key of [...this.blobLru.keys()]) {
      if (key === path || key.startsWith(`${path}|`)) {
        const url = this.blobLru.get(key);
        if (url) {
          try {
            URL.revokeObjectURL(url);
          } catch {
            /* ignore */
          }
        }
        this.blobLru.delete(key);
      }
    }
  }

  clear(): void {
    this.blobLru.revokeAll();
    this.virtualBytes.clear();
    this.videoLoading.clear();
    this.parquetLoading.clear();
  }

  /** Human-readable source label (used by UI). */
  get label(): string {
    return this.opts.label ?? "ROS2 rosbag";
  }
}
