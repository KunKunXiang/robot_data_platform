import { spawn, ChildProcess } from "child_process";

type Rate = { count: number; hz: number };
type Snapshot = { seconds: number; rates: Record<string, Rate>; updatedAt: number | null; measuring: boolean };
type Worker = { child: ChildProcess; snapshot: Snapshot; error: string | null; idle: NodeJS.Timeout; lastRead: number };

/** Share a continuously sampled one-second window across browser polls. */
export class TopicRateMonitor {
  private workers = new Map<string, Worker>();
  constructor(private python: string, private script: string) {}

  read(topics: string[]): Snapshot {
    const names = [...new Set(topics)].sort();
    const key = names.join(",");
    let worker = this.workers.get(key);
    if (!worker) {
      if (this.workers.size >= 4) {
        const oldest = [...this.workers].sort((a, b) => a[1].lastRead - b[1].lastRead)[0];
        this.stop(oldest[0]);
      }
      const child = spawn(this.python, [this.script, ...names, "--seconds", "1", "--watch"], { stdio: ["ignore", "pipe", "pipe"] });
      worker = {
        child, snapshot: { seconds: 1, rates: {}, updatedAt: null, measuring: true },
        error: null, lastRead: Date.now(), idle: setTimeout(() => this.stop(key), 8000).unref(),
      };
      this.workers.set(key, worker);
      const current = worker;
      let buffer = "", stderr = "";
      child.stdout?.on("data", (data: Buffer) => {
        buffer += data.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          try {
            const row = JSON.parse(line);
            if (row.rates && Number.isFinite(row.updatedAt)) current.snapshot = { ...row, measuring: false };
          } catch { /* ROS middleware logs are not rate samples. */ }
        }
        if (buffer.length > 65536) buffer = "";
      });
      child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-2000); });
      child.on("error", error => { current.error = error.message; });
      child.on("exit", () => { if (this.workers.get(key) === current) current.error ||= stderr.trim() || "话题频率采样进程已退出"; });
    }
    worker.lastRead = Date.now();
    worker.idle.refresh();
    if (worker.error) {
      const message = worker.error;
      this.stop(key);
      throw new Error(message);
    }
    return worker.snapshot;
  }

  close(): void { for (const key of [...this.workers.keys()]) this.stop(key); }
  private stop(key: string): void {
    const worker = this.workers.get(key);
    if (!worker) return;
    this.workers.delete(key);
    clearTimeout(worker.idle);
    worker.child.kill("SIGTERM");
  }
}
