"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.StudioRosbagPreview = void 0;
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const crypto_1 = __importDefault(require("crypto"));
const child_process_1 = require("child_process");
/** ROS bags are authoritative. Only disposable preview files live under this directory. */
class StudioRosbagPreview {
    constructor(python, script) {
        this.python = python;
        this.script = script;
        this.jobs = new Map();
        this.queue = [];
        this.active = false;
    }
    sources(root) {
        const files = [];
        const read = (directory) => {
            for (const entry of fs_1.default.readdirSync(directory, { withFileTypes: true })) {
                if (entry.isFile() && /\.(mcap|db3)$/.test(entry.name))
                    files.push(path_1.default.join(directory, entry.name));
                if (entry.isFile() && (entry.name === "metadata.yaml" || /^episode_\d+\.json$/.test(entry.name) || entry.name === "episode.json"))
                    files.push(path_1.default.join(directory, entry.name));
            }
        };
        read(root);
        for (const entry of fs_1.default.readdirSync(root, { withFileTypes: true })) {
            if (entry.isDirectory() && /^episode_\d+$/.test(entry.name))
                read(path_1.default.join(root, entry.name));
        }
        return files.sort();
    }
    isBag(root) {
        return this.sources(root).some(file => /\.(mcap|db3)$/.test(file));
    }
    cacheBase(root) {
        // Refuse symlinks in the writable cache hierarchy as well as in manifests.
        for (const relative of [".lerobot-web", ".lerobot-web/studio-rosbag"]) {
            const dir = path_1.default.join(root, relative);
            if (fs_1.default.existsSync(dir) && (!fs_1.default.lstatSync(dir).isDirectory() || fs_1.default.lstatSync(dir).isSymbolicLink())) {
                throw new Error("ROS bag 预览缓存目录无效");
            }
        }
        return path_1.default.join(root, ".lerobot-web", "studio-rosbag");
    }
    /** 读取预览构建时记录的 Episode 问题清单；缺失或损坏时按“无问题”处理。 */
    readIssues(root) {
        try {
            const preview = JSON.parse(fs_1.default.readFileSync(path_1.default.join(root, "meta/rosbag_preview.json"), "utf-8"));
            if (!Array.isArray(preview?.issues))
                return [];
            return preview.issues.filter((issue) => issue && typeof issue.reason === "string" && typeof issue.source_episode === "string");
        }
        catch {
            return [];
        }
    }
    cachedRoot(root, fingerprint) {
        if (!/^[a-f0-9]{64}$/.test(fingerprint))
            throw new Error("无效的预览版本");
        const base = this.cacheBase(root);
        const dir = path_1.default.join(base, fingerprint);
        if (!fs_1.default.existsSync(path_1.default.join(dir, "meta/info.json")))
            throw new Error("预览尚未就绪");
        if (fs_1.default.lstatSync(dir).isSymbolicLink())
            throw new Error("预览目录无效");
        return dir;
    }
    ensure(root, retry = false) {
        const files = this.sources(root);
        if (!files.some(file => /\.(mcap|db3)$/.test(file)))
            throw new Error("没有找到 ROS 2 bag 文件");
        const hash = crypto_1.default.createHash("sha256").update(fs_1.default.readFileSync(this.script));
        for (const file of files) {
            const stat = fs_1.default.statSync(file, { bigint: true });
            hash.update(`${path_1.default.relative(root, file)}:${stat.size}:${stat.mtimeNs}\n`);
        }
        const fingerprint = hash.digest("hex");
        const key = `${root}:${fingerprint}`;
        const base = this.cacheBase(root);
        const destination = path_1.default.join(base, fingerprint);
        if (fs_1.default.existsSync(path_1.default.join(destination, "meta/info.json"))) {
            const readyRoot = this.cachedRoot(root, fingerprint);
            const issues = this.readIssues(readyRoot);
            return {
                state: "ready",
                message: issues.length ? `ROS 2 bag 预览已就绪，${issues.length} 个 Episode 有问题` : "ROS 2 bag 预览已就绪",
                fingerprint, root: readyRoot, issues,
            };
        }
        const previous = this.jobs.get(key);
        if (previous && !(retry && previous.state === "error"))
            return previous;
        // Bound retained job history; cached views are detected from disk on demand.
        for (const [jobKey, job] of this.jobs) {
            if (this.jobs.size < 100)
                break;
            if (job.state !== "preparing")
                this.jobs.delete(jobKey);
        }
        if (this.queue.length >= 8)
            throw new Error("预览任务较多，请稍后重试");
        const status = { state: "preparing", message: "等待生成 ROS 2 bag 预览", fingerprint };
        this.jobs.set(key, status);
        this.queue.push(() => {
            const temporary = path_1.default.join(base, `${fingerprint}.tmp-${process.pid}-${crypto_1.default.randomBytes(4).toString("hex")}`);
            try {
                fs_1.default.mkdirSync(base, { recursive: true });
            }
            catch (error) {
                status.state = "error";
                status.message = error instanceof Error ? error.message : String(error);
                this.active = false;
                this.drain();
                return;
            }
            status.message = "正在读取 ROS 2 bag";
            let stderr = "";
            let pending = "";
            const child = (0, child_process_1.spawn)(this.python, [this.script, "--input", root, "--output", temporary], { stdio: ["ignore", "pipe", "pipe"] });
            const timer = setTimeout(() => { stderr = "ROS bag 预览生成超时，请缩小数据集后重试"; child.kill("SIGKILL"); }, 60 * 60 * 1000);
            child.stdout.on("data", (chunk) => {
                pending += chunk.toString();
                const lines = pending.split("\n");
                pending = lines.pop() || "";
                for (const line of lines) {
                    try {
                        const row = JSON.parse(line);
                        if (typeof row.message === "string")
                            status.message = row.message;
                    }
                    catch { /* ROS storage logs */ }
                }
                if (pending.length > 65536)
                    pending = "";
            });
            child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000); });
            let done = false;
            const finish = (error) => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                try {
                    if (error)
                        throw new Error(error);
                    // Never publish a view when a source bag changed during generation.
                    for (const file of files) {
                        if (!fs_1.default.existsSync(file))
                            throw new Error("源 bag 已变化，请重新打开数据集");
                    }
                    if (this.sourceFingerprint(root) !== fingerprint)
                        throw new Error("源 bag 已变化，请重新打开数据集");
                    if (!fs_1.default.existsSync(path_1.default.join(temporary, "meta/info.json")))
                        throw new Error("未生成有效的预览元数据");
                    status.issues = this.readIssues(temporary);
                    fs_1.default.renameSync(temporary, destination);
                    status.state = "ready";
                    status.root = destination;
                    status.message = status.issues.length
                        ? `ROS 2 bag 预览已就绪，${status.issues.length} 个 Episode 有问题`
                        : "ROS 2 bag 预览已就绪";
                }
                catch (reason) {
                    status.state = "error";
                    status.message = reason instanceof Error ? reason.message : String(reason);
                    fs_1.default.rmSync(temporary, { recursive: true, force: true });
                }
                finally {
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
    sourceFingerprint(root) {
        const hash = crypto_1.default.createHash("sha256").update(fs_1.default.readFileSync(this.script));
        for (const file of this.sources(root)) {
            const stat = fs_1.default.statSync(file, { bigint: true });
            hash.update(`${path_1.default.relative(root, file)}:${stat.size}:${stat.mtimeNs}\n`);
        }
        return hash.digest("hex");
    }
    drain() {
        if (this.active)
            return;
        const next = this.queue.shift();
        if (next) {
            this.active = true;
            try {
                next();
            }
            catch (error) {
                this.active = false;
                this.drain();
                throw error;
            }
        }
    }
}
exports.StudioRosbagPreview = StudioRosbagPreview;
