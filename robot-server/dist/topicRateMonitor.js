"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TopicRateMonitor = void 0;
const child_process_1 = require("child_process");
/** Share a continuously sampled one-second window across browser polls. */
class TopicRateMonitor {
    constructor(python, script) {
        this.python = python;
        this.script = script;
        this.workers = new Map();
    }
    read(topics) {
        const names = [...new Set(topics)].sort();
        const key = names.join(",");
        let worker = this.workers.get(key);
        if (!worker) {
            if (this.workers.size >= 4) {
                const oldest = [...this.workers].sort((a, b) => a[1].lastRead - b[1].lastRead)[0];
                this.stop(oldest[0]);
            }
            const child = (0, child_process_1.spawn)(this.python, [this.script, ...names, "--seconds", "1", "--watch"], { stdio: ["ignore", "pipe", "pipe"] });
            worker = {
                child, snapshot: { seconds: 1, rates: {}, updatedAt: null, measuring: true },
                error: null, lastRead: Date.now(), idle: setTimeout(() => this.stop(key), 8000).unref(),
            };
            this.workers.set(key, worker);
            const current = worker;
            let buffer = "", stderr = "";
            child.stdout?.on("data", (data) => {
                buffer += data.toString();
                const lines = buffer.split("\n");
                buffer = lines.pop() || "";
                for (const line of lines) {
                    try {
                        const row = JSON.parse(line);
                        if (row.rates && Number.isFinite(row.updatedAt))
                            current.snapshot = { ...row, measuring: false };
                    }
                    catch { /* ROS middleware logs are not rate samples. */ }
                }
                if (buffer.length > 65536)
                    buffer = "";
            });
            child.stderr?.on("data", (data) => { stderr = (stderr + data.toString()).slice(-2000); });
            child.on("error", error => { current.error = error.message; });
            child.on("exit", () => { if (this.workers.get(key) === current)
                current.error || (current.error = stderr.trim() || "话题频率采样进程已退出"); });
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
    close() { for (const key of [...this.workers.keys()])
        this.stop(key); }
    stop(key) {
        const worker = this.workers.get(key);
        if (!worker)
            return;
        this.workers.delete(key);
        clearTimeout(worker.idle);
        worker.child.kill("SIGTERM");
    }
}
exports.TopicRateMonitor = TopicRateMonitor;
