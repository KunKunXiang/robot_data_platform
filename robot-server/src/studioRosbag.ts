import fs from "fs";
import path from "path";
import crypto from "crypto";
import { spawn } from "child_process";

export type PreviewIssue = {
  source_episode: string;
  episode_index?: number;
  level?: "error" | "warning";
  reason: string;
};

export type PreviewStatus = {
  state: "preparing" | "ready" | "error";
  message: string;
  fingerprint: string;
  root?: string;
  /** 无法生成预览、或已生成但有数据质量问题的 Episode。 */
  issues?: PreviewIssue[];
};

/** ROS bags are authoritative. Only disposable preview files live under this directory. */
export class StudioRosbagPreview {
  private jobs = new Map<string, PreviewStatus>();
  private queue: Array<() => void> = [];
  private active = false;

  constructor(private python: string, private script: string) {}

  private sources(root: string): string[] {
    const files: string[] = [];
    const read = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isFile() && /\.(mcap|db3)$/.test(entry.name)) files.push(path.join(directory, entry.name));
        if (entry.isFile() && (entry.name === "metadata.yaml" || /^episode_\d+\.json$/.test(entry.name) || entry.name === "episode.json")) files.push(path.join(directory, entry.name));
      }
    };
    read(root);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^episode_\d+$/.test(entry.name)) read(path.join(root, entry.name));
    }
    return files.sort();
  }

  isBag(root: string): boolean {
    return this.sources(root).some(file => /\.(mcap|db3)$/.test(file));
  }

  private cacheBase(root: string): string {
    // Refuse symlinks in the writable cache hierarchy as well as in manifests.
    for (const relative of [".lerobot-web", ".lerobot-web/studio-rosbag"]) {
      const dir = path.join(root, relative);
      if (fs.existsSync(dir) && (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink())) {
        throw new Error("ROS bag 预览缓存目录无效");
      }
    }
    return path.join(root, ".lerobot-web", "studio-rosbag");
  }

  /** 读取预览构建时记录的 Episode 问题清单；缺失或损坏时按“无问题”处理。 */
  private readIssues(root: string): PreviewIssue[] {
    try {
      const preview = JSON.parse(fs.readFileSync(path.join(root, "meta/rosbag_preview.json"), "utf-8"));
      if (!Array.isArray(preview?.issues)) return [];
      return preview.issues.filter((issue: PreviewIssue) =>
        issue && typeof issue.reason === "string" && typeof issue.source_episode === "string");
    } catch {
      return [];
    }
  }

  cachedRoot(root: string, fingerprint: string): string {
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("无效的预览版本");
    const base = this.cacheBase(root);
    const dir = path.join(base, fingerprint);
    if (!fs.existsSync(path.join(dir, "meta/info.json"))) throw new Error("预览尚未就绪");
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error("预览目录无效");
    return dir;
  }

  ensure(root: string, retry = false): PreviewStatus {
    const files = this.sources(root);
    if (!files.some(file => /\.(mcap|db3)$/.test(file))) throw new Error("没有找到 ROS 2 bag 文件");
    const hash = crypto.createHash("sha256").update(fs.readFileSync(this.script));
    for (const file of files) {
      const stat = fs.statSync(file, { bigint: true });
      hash.update(`${path.relative(root, file)}:${stat.size}:${stat.mtimeNs}\n`);
    }
    const fingerprint = hash.digest("hex");
    const key = `${root}:${fingerprint}`;
    const base = this.cacheBase(root);
    const destination = path.join(base, fingerprint);
    if (fs.existsSync(path.join(destination, "meta/info.json"))) {
      const readyRoot = this.cachedRoot(root, fingerprint);
      const issues = this.readIssues(readyRoot);
      return {
        state: "ready",
        message: issues.length ? `ROS 2 bag 预览已就绪，${issues.length} 个 Episode 有问题` : "ROS 2 bag 预览已就绪",
        fingerprint, root: readyRoot, issues,
      };
    }
    const previous = this.jobs.get(key);
    if (previous && !(retry && previous.state === "error")) return previous;
    // Bound retained job history; cached views are detected from disk on demand.
    for (const [jobKey, job] of this.jobs) {
      if (this.jobs.size < 100) break;
      if (job.state !== "preparing") this.jobs.delete(jobKey);
    }
    if (this.queue.length >= 8) throw new Error("预览任务较多，请稍后重试");
    const status: PreviewStatus = { state: "preparing", message: "等待生成 ROS 2 bag 预览", fingerprint };
    this.jobs.set(key, status);
    this.queue.push(() => {
      const temporary = path.join(base, `${fingerprint}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
      try {
        fs.mkdirSync(base, { recursive: true });
      } catch (error) {
        status.state = "error";
        status.message = error instanceof Error ? error.message : String(error);
        this.active = false;
        this.drain();
        return;
      }
      status.message = "正在读取 ROS 2 bag";
      let stderr = "";
      let pending = "";
      const child = spawn(this.python, [this.script, "--input", root, "--output", temporary], { stdio: ["ignore", "pipe", "pipe"] });
      const timer = setTimeout(() => { stderr = "ROS bag 预览生成超时，请缩小数据集后重试"; child.kill("SIGKILL"); }, 60 * 60 * 1000);
      child.stdout.on("data", (chunk: Buffer) => {
        pending += chunk.toString();
        const lines = pending.split("\n");
        pending = lines.pop() || "";
        for (const line of lines) {
          try { const row = JSON.parse(line); if (typeof row.message === "string") status.message = row.message; } catch { /* ROS storage logs */ }
        }
        if (pending.length > 65536) pending = "";
      });
      child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
      let done = false;
      const finish = (error?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          if (error) throw new Error(error);
          // Never publish a view when a source bag changed during generation.
          for (const file of files) {
            if (!fs.existsSync(file)) throw new Error("源 bag 已变化，请重新打开数据集");
          }
          if (this.sourceFingerprint(root) !== fingerprint) throw new Error("源 bag 已变化，请重新打开数据集");
          if (!fs.existsSync(path.join(temporary, "meta/info.json"))) throw new Error("未生成有效的预览元数据");
          status.issues = this.readIssues(temporary);
          fs.renameSync(temporary, destination);
          status.state = "ready";
          status.root = destination;
          status.message = status.issues.length
            ? `ROS 2 bag 预览已就绪，${status.issues.length} 个 Episode 有问题`
            : "ROS 2 bag 预览已就绪";
        } catch (reason) {
          status.state = "error";
          status.message = reason instanceof Error ? reason.message : String(reason);
          fs.rmSync(temporary, { recursive: true, force: true });
        } finally {
          this.active = false;
          this.drain();
        }
      };
      child.on("error", error => finish(`无法启动 ROS bag 预览：${error.message}`));
      child.on("close", code => finish(code === 0 ? undefined : `${status.message}\n${stderr}`.trim()));
    });
    this.drain();
    return status;
  }

  private sourceFingerprint(root: string): string {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(this.script));
    for (const file of this.sources(root)) {
      const stat = fs.statSync(file, { bigint: true });
      hash.update(`${path.relative(root, file)}:${stat.size}:${stat.mtimeNs}\n`);
    }
    return hash.digest("hex");
  }

  private drain(): void {
    if (this.active) return;
    const next = this.queue.shift();
    if (next) {
      this.active = true;
      try { next(); } catch (error) { this.active = false; this.drain(); throw error; }
    }
  }
}
