import { spawn, ChildProcess } from "child_process";
import { EventEmitter } from "events";
import fs from "fs";

/** `script` 的 PTY 会带回颜色等转义序列，匹配日志前先剥掉。 */
const ANSI_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/g;
/** 等待所有话题出现在 ROS 图中的上限。 */
const SUBSCRIBE_TIMEOUT_MS = 20000;

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * BagRecorderProcess - 管理一个 Episode 的 `ros2 bag record` 子进程。
 *
 * 录制要求所有话题从同一时刻开始写盘。`ros2 bag record` 会为每个话题单独做
 * DDS 发现，各话题匹配完成时刻能相差数秒，直接开录会让开头缺一两路数据。
 * 因此先用 `--start-paused` 进入暂停态（暂停期间照常收消息但不写盘），
 * 等日志报出所有话题都已订阅，再通过 PTY 发送一个空格恢复录制：
 * 恢复的那一刻所有话题同时开始写入，文件里不会出现单路缺帧的前缀。
 *
 * rosbag2 只在 stdin 是终端时接受 SPACE 键，所以外层用 `script -q -c` 分配 PTY；
 * 如果系统没有 `script`，退回不暂停的模式并给出告警（此时仍可能不同步）。
 */
export class BagRecorderProcess extends EventEmitter {
  private process: ChildProcess | null = null;
  private outputBuffer = "";
  private readyEmitted = false;
  private subscribed = new Set<string>();
  private resumed = false;
  private subscribeTimer: NodeJS.Timeout | null = null;
  private qosOverridesPath: string | null = null;
  private storageConfigPath: string | null = null;

  constructor(private readonly outputDir: string, private readonly topics: string[]) {
    super();
  }

  start(): void {
    const configuredCacheSize = Number(process.env.ROSBAG_MAX_CACHE_SIZE);
    const cacheSize = Number.isSafeInteger(configuredCacheSize) && configuredCacheSize > 0
      ? configuredCacheSize
      : 256 * 1024 * 1024;
    this.qosOverridesPath = `${this.outputDir}.qos.yaml`;
    fs.writeFileSync(this.qosOverridesPath, [
      "/camera1/image_raw:",
      "  history: keep_last",
      "  depth: 30",
      "  reliability: best_effort",
      "  durability: volatile",
      "/camera2/image_raw:",
      "  history: keep_last",
      "  depth: 30",
      "  reliability: best_effort",
      "  durability: volatile",
      "",
    ].join("\n"));
    this.storageConfigPath = `${this.outputDir}.mcap.yaml`;
    fs.writeFileSync(this.storageConfigPath, [
      "noChunking: false",
      "noChunkCRC: false",
      "noMessageIndex: false",
      "noSummary: false",
      "chunkSize: 16777216",
      'compression: "None"',
      "",
    ].join("\n"));
    const command = [
      "ros2", "bag", "record", "-o", shellQuote(this.outputDir), "-s", "mcap",
      "--storage-config-file", shellQuote(this.storageConfigPath),
      "--max-cache-size", String(cacheSize),
      "--qos-profile-overrides-path", shellQuote(this.qosOverridesPath),
      "--start-paused",
      ...this.topics.map(shellQuote),
    ].join(" ");
    this.emit("log", {
      level: "info",
      message: `rosbag2 参数：MCAP 16 MiB 分块、保留索引和校验、无压缩，缓存 ${(cacheSize / 1024 / 1024).toFixed(0)} MiB，相机 QoS best_effort/depth=30；先暂停录制，等全部话题订阅完成后同时开始写入。录制话题 ${this.topics.join(", ")}`,
    });
    this.spawnRecorder(command, true);
    this.subscribeTimer = setTimeout(() => {
      const missing = this.topics.filter((topic) => !this.subscribed.has(topic));
      this.emit("log", { level: "error", message: `等待话题订阅超时：${missing.join(", ")}` });
      this.emit("error", new Error(`等待话题订阅超时，以下话题没有数据：${missing.join(", ")}`));
      this.signal("SIGINT");
    }, SUBSCRIBE_TIMEOUT_MS).unref();
  }

  private spawnRecorder(command: string, usePty: boolean): void {
    // detached 让子进程成为进程组组长，停止时能连同 `script` 一起收到 SIGINT。
    const child = usePty
      ? spawn("script", ["-q", "-c", command, "/dev/null"], { stdio: ["pipe", "pipe", "pipe"], detached: true })
      : spawn("/bin/sh", ["-c", command.replace(" --start-paused", "")], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    this.attach(child, usePty);
  }

  private attach(child: ChildProcess, usePty: boolean): void {
    this.process = child;
    child.stdout?.on("data", (data: Buffer) => this.handleOutputChunk(data));
    child.stderr?.on("data", (data: Buffer) => this.handleOutputChunk(data));
    child.on("exit", (code, signal) => {
      this.clearTimers();
      if (this.outputBuffer.trim()) this.handleLine(this.outputBuffer);
      this.outputBuffer = "";
      this.cleanupTemporaryFiles();
      this.emit("exit", code, signal);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      // 没有 `script` 时退回普通模式：能录，但开头可能仍有一条流缺数据。
      if (usePty && error.code === "ENOENT") {
        this.emit("log", {
          level: "warn",
          message: "系统缺少 script（util-linux），无法在暂停态等齐话题；本次录制会直接开始，开头可能有单路缺帧",
        });
        this.spawnRecorder(child.spawnargs?.join(" ") || "", false);
        return;
      }
      this.clearTimers();
      this.cleanupTemporaryFiles();
      this.emit("error", error);
    });
  }

  /** 发送 SIGINT，等待进程退出；超时后升级 SIGKILL。 */
  stop(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return new Promise((resolve) => {
      const child = this.process;
      if (!child || (child.exitCode !== null || child.signalCode !== null)) {
        resolve({ code: child?.exitCode ?? null, signal: child?.signalCode ?? null });
        return;
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) this.signal("SIGKILL");
      }, 8000);
      child.once("exit", (code, signal) => {
        clearTimeout(killTimer);
        resolve({ code, signal });
      });
      this.signal("SIGINT");
    });
  }

  isRunning(): boolean {
    return this.process !== null && this.process.exitCode === null && this.process.signalCode === null;
  }

  getOutputDir(): string {
    return this.outputDir;
  }

  /** 统一走进程组，保证 `script` 与 rosbag2 一起收到信号。 */
  private signal(name: NodeJS.Signals): void {
    const child = this.process;
    if (!child?.pid) return;
    try {
      process.kill(-child.pid, name);
    } catch {
      try { child.kill(name); } catch { /* already gone */ }
    }
  }

  private clearTimers(): void {
    if (this.subscribeTimer) {
      clearTimeout(this.subscribeTimer);
      this.subscribeTimer = null;
    }
  }

  private cleanupTemporaryFiles(): void {
    for (const file of [this.qosOverridesPath, this.storageConfigPath]) {
      if (file) {
        try { fs.unlinkSync(file); } catch { /* best effort */ }
      }
    }
    this.qosOverridesPath = null;
    this.storageConfigPath = null;
  }

  private handleOutputChunk(data: Buffer): void {
    this.outputBuffer += data.toString();
    const lines = this.outputBuffer.split(/\r?\n/);
    this.outputBuffer = lines.pop() || "";
    for (const line of lines) this.handleLine(line);
  }

  private handleLine(rawLine: string): void {
    const message = rawLine.replace(ANSI_PATTERN, "").trim();
    if (!message) return;
    const subscribed = /Subscribed to topic '([^']+)'/.exec(message);
    if (subscribed) {
      this.subscribed.add(subscribed[1]);
      this.emit("log", { level: "info", message });
      this.resumeWhenComplete();
      return;
    }
    if (!this.readyEmitted && /Resuming recording\./.test(message)) {
      this.markReady();
    }
    const level = /traceback|exception|\berror\b|failed/i.test(message)
      ? "error"
      : /warn/i.test(message)
        ? "warn"
        : "info";
    this.emit("log", { level, message });
  }

  /** 所有话题都已订阅后按一次空格，让它们同时开始写入。 */
  private resumeWhenComplete(): void {
    if (this.resumed) return;
    const missing = this.topics.filter((topic) => !this.subscribed.has(topic));
    if (missing.length) return;
    this.resumed = true;
    this.clearTimers();
    this.emit("log", { level: "info", message: `全部 ${this.topics.length} 个话题已订阅，开始录制` });
    try {
      this.process?.stdin?.write(" ");
    } catch (error) {
      this.emit("error", error instanceof Error ? error : new Error(String(error)));
    }
  }

  private markReady(): void {
    if (this.readyEmitted) return;
    this.readyEmitted = true;
    this.clearTimers();
    this.emit("ready");
  }
}
