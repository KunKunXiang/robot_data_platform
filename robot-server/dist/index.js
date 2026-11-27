"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const http_1 = require("http");
const https_1 = require("https");
const ws_1 = require("ws");
const cors_1 = __importDefault(require("cors"));
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
const os_1 = __importDefault(require("os"));
const crypto_1 = __importDefault(require("crypto"));
const child_process_1 = require("child_process");
const robotBridge_1 = require("./robotBridge");
const bagRecorder_1 = require("./bagRecorder");
const studioRosbag_1 = require("./studioRosbag");
const topicRateMonitor_1 = require("./topicRateMonitor");
const streams_1 = require("./streams");
const rtcGateway_1 = require("./rtcGateway");
const gstreamerCameraBridge_1 = require("./gstreamerCameraBridge");
const auth_1 = require("./auth");
// 配置
const PORT = parseInt(process.env.PORT || "43127");
const PROJECT_ROOT = path_1.default.resolve(__dirname, "../../..");
const ROBOT_DRIVER_CALIBRATION_ROOT = path_1.default.join(PROJECT_ROOT, "config", "robot_driver", "calibration");
const BRIDGE_DIR = process.env.BRIDGE_DIR || path_1.default.join(__dirname, "../../bridge");
const TELEOP_SCRIPT = path_1.default.join(BRIDGE_DIR, "teleop_robot.py");
const PLAYBACK_SCRIPT = path_1.default.join(BRIDGE_DIR, "dataset_playback.py");
const ROSBAG_PLAYBACK_SCRIPT = path_1.default.join(BRIDGE_DIR, "rosbag_playback.py");
const DATASET_CATALOG_SCRIPT = path_1.default.join(BRIDGE_DIR, "dataset_catalog.py");
const DATASET_EXPORT_SCRIPT = path_1.default.join(BRIDGE_DIR, "dataset_export.py");
const PYTHON_PATH = process.env.PYTHON_PATH || "python3";
const ROS_PYTHON_PATH = process.env.ROS_PYTHON_PATH || "/usr/bin/python3.10";
const CONTROL_PYTHON_PATH = PYTHON_PATH;
// 轻量驱动（so101_driver）直接占用串口，此时不能再调用 controller_manager。
const USE_ROS2_CONTROL = process.env.USE_ROS2_CONTROL !== "0";
const LOCAL_ROS_BRIDGE = path_1.default.resolve(__dirname, "../../../ros2_ws/install/robot_web_ros_bridge/lib/robot_web_ros_bridge/web_ros_bridge");
const ROS_BRIDGE_COMMAND = process.env.ROS_BRIDGE_COMMAND || (fs_1.default.existsSync(LOCAL_ROS_BRIDGE) ? LOCAL_ROS_BRIDGE : "ros2");
const ROS_BRIDGE_ARGS = (process.env.ROS_BRIDGE_ARGS ?? (ROS_BRIDGE_COMMAND === "ros2" ? "run robot_web_ros_bridge web_ros_bridge" : "")).split(/\s+/).filter(Boolean);
const WEB_MANUAL_SLEW_SCALE = 4.0;
// 控制桥指令超时放宽到 1.0s（前端静止心跳 200ms + 串口丢包恢复约 170ms）：
// 原 0.3s 余量仅 100ms，系统过载或浏览器短暂断线就会误断扭矩。
const WEB_CONTROL_COMMAND_TIMEOUT = 1.0;
const FOLLOWER_CALIBRATION_FILE = process.env.ROS_CALIB_FILE || path_1.default.join(ROBOT_DRIVER_CALIBRATION_ROOT, "follower", "R12253102.json");
const FOLLOWER_SERIAL_PORT = process.env.ROS_FOLLOWER_PORT || "/dev/serial/by-id/usb-1a86_USB_Single_Serial_5A7A059427-if00";
const FRONTEND_DIST = path_1.default.join(__dirname, "../../frontend/dist");
const STUDIO_DIST = path_1.default.join(__dirname, "../../studio/dist");
// LeRobot Studio 独立页面（源码位于仓库 studio/，由启动脚本构建）
const DEFAULT_DATASET_ROOT = path_1.default.join(process.env.HOME || "/tmp", "robot_datasets");
const LEGACY_DATASET_ROOT = path_1.default.join(process.env.HOME || "/tmp", "lerobot_datasets");
// Keep existing installations on their current data directory unless the
// operator explicitly selects a new one. Fresh installations use a neutral name.
const DATASET_ROOT = path_1.default.resolve(process.env.DATASET_ROOT || (fs_1.default.existsSync(LEGACY_DATASET_ROOT) && !fs_1.default.existsSync(DEFAULT_DATASET_ROOT)
    ? LEGACY_DATASET_ROOT
    : DEFAULT_DATASET_ROOT));
const ENABLE_CAMERA = process.env.ENABLE_CAMERA !== "0" && process.env.ENABLE_CAMERA !== "false";
// 仅数据平台模式：不连接任何机械臂，不启动 ROS2 桥接，也不占用串口。
// 数据管理、回放和审核仍然可用；ROS bag 订阅录制只需要可用的 ROS 环境。
const DATA_ONLY = process.env.DATA_ONLY === "1" || process.env.DATA_ONLY === "true";
// ROS compressed image topics are the canonical camera source. CAMERA_SOURCE=usb
// remains available for deployments that need direct GStreamer capture.
const CAMERA_SOURCE = (process.env.CAMERA_SOURCE || "ros").toLowerCase();
const USE_ROS_CAMERA = CAMERA_SOURCE !== "usb" && CAMERA_SOURCE !== "gstreamer";
const CAMERA_FPS = parseInt(process.env.CAMERA_FPS || "30", 10);
const CAMERA_WIDTH = parseInt(process.env.CAMERA_WIDTH || "1280", 10);
const CAMERA_HEIGHT = parseInt(process.env.CAMERA_HEIGHT || "720", 10);
// 远程网页预览推流使用独立分辨率；录制仍用 CAMERA_* 高清参数。
const WEB_STREAM_WIDTH = parseInt(process.env.WEB_STREAM_WIDTH || CAMERA_WIDTH.toString(), 10);
const WEB_STREAM_HEIGHT = parseInt(process.env.WEB_STREAM_HEIGHT || CAMERA_HEIGHT.toString(), 10);
const WEB_STREAM_FPS = parseInt(process.env.WEB_STREAM_FPS || CAMERA_FPS.toString(), 10);
const RECORDING_MAX_SENSOR_AGE_MS = parseInt(process.env.RECORDING_MAX_SENSOR_AGE_MS || "250", 10);
const RECORDING_MAX_CAMERA_SKEW_MS = parseInt(process.env.RECORDING_MAX_CAMERA_SKEW_MS || "100", 10);
const CONTROL_OBSERVATION_FPS = parseInt(process.env.CONTROL_OBSERVATION_FPS || "30", 10);
const ENABLE_WEBRTC = process.env.ENABLE_WEBRTC !== "0" && process.env.ENABLE_WEBRTC !== "false";
const ENABLE_WEBRTC_VIDEO = process.env.ENABLE_WEBRTC_VIDEO === "1" || process.env.ENABLE_WEBRTC_VIDEO === "true";
const RTC_VIDEO_FPS = parseInt(process.env.RTC_VIDEO_FPS || "15", 10);
const RTC_VIDEO_BITRATE = parseInt(process.env.RTC_VIDEO_BITRATE || "1500000", 10);
const RTC_CONTROL_TIMEOUT_MS = parseInt(process.env.RTC_CONTROL_TIMEOUT_MS || "2000", 10);
const RTC_ICE_SERVERS = [
    ...(process.env.RTC_STUN_URL ? [{ urls: process.env.RTC_STUN_URL }] : []),
    ...(process.env.RTC_TURN_URL ? [{
            urls: process.env.RTC_TURN_URL,
            username: process.env.RTC_TURN_USERNAME,
            credential: process.env.RTC_TURN_CREDENTIAL,
        }] : []),
];
const RECORDER_JOINT_NAMES = [
    "shoulder_pan",
    "shoulder_lift",
    "elbow_flex",
    "wrist_flex",
    "wrist_roll",
    "gripper",
];
const configuredBagTopics = (process.env.BAG_RECORD_TOPICS || [
    "/joint_states",
    "/arm_position_controller/commands",
    "/gripper_position_controller/commands",
    "/camera1/image_raw",
    "/camera2/image_raw",
].join(",")).split(",").map((topic) => topic.trim()).filter(Boolean);
const BAG_CAMERA_TOPICS = new Set([
    "/camera1/image_raw", "/camera2/image_raw", "/camera3/image_raw", "/camera4/image_raw",
    "/camera1/preview/compressed", "/camera2/preview/compressed",
    "/camera3/image_raw/compressed", "/camera4/image_raw/compressed",
    "/camera1/image_h264", "/camera2/image_h264",
    "/camera3/image_h264", "/camera4/image_h264",
    "/camera1/preview/compressed", "/camera2/preview/compressed",
]);
// 录制默认走 4K H264：raw 720p 双路 165 MB/s 会掉到 23~25 Hz，H264 8 MB/s 实测满 30 Hz。
const BAG_CAMERA_RECORD_TOPICS = (process.env.BAG_CAMERA_RECORD_TOPICS
    || "/camera1/image_h264,/camera2/image_h264,/camera3/image_h264,/camera4/image_h264").split(",").map((topic) => topic.trim()).filter(Boolean);
const BAG_RECORD_TOPICS = [...new Set([
        ...configuredBagTopics.filter((topic) => !BAG_CAMERA_TOPICS.has(topic)),
        ...BAG_CAMERA_RECORD_TOPICS,
    ])];
const TRAINING_ROOT = path_1.default.join(DATASET_ROOT, ".lerobot-web", "training");
const RUNTIME_LOG_ROOT = path_1.default.join(DATASET_ROOT, ".lerobot-web", "logs");
const CONTROL_LATENCY_LOG_ROOT = path_1.default.join(RUNTIME_LOG_ROOT, "latency");
const DATASET_TRASH_ROOT = path_1.default.join(DATASET_ROOT, ".lerobot-web", "trash");
function localDateKey(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}
function localLogSessionKey(date = new Date()) {
    const time = [date.getHours(), date.getMinutes(), date.getSeconds()]
        .map((value) => String(value).padStart(2, "0"))
        .join("-");
    return `${localDateKey(date)}_${time}_${process.pid}`;
}
const RUNTIME_LOG_SESSION_ID = localLogSessionKey();
const pendingLogWrites = new Map();
const pendingLogFlushes = new Map();
function queueJsonlLog(root, filename, entry) {
    const file = path_1.default.join(root, filename);
    const lines = pendingLogWrites.get(file) || [];
    lines.push(`${JSON.stringify(entry)}\n`);
    pendingLogWrites.set(file, lines);
    if (pendingLogFlushes.has(file))
        return;
    const timer = setTimeout(() => {
        pendingLogFlushes.delete(file);
        const buffered = pendingLogWrites.get(file);
        pendingLogWrites.delete(file);
        if (!buffered?.length)
            return;
        fs_1.default.mkdir(root, { recursive: true }, (mkdirError) => {
            if (mkdirError) {
                console.error("[Logs] 创建日志目录失败:", mkdirError);
                return;
            }
            fs_1.default.appendFile(file, buffered.join(""), "utf-8", (writeError) => {
                if (writeError)
                    console.error("[Logs] 写入本地日志失败:", writeError);
            });
        });
    }, 250);
    timer.unref();
    pendingLogFlushes.set(file, timer);
}
function persistRuntimeLog(source, level, message) {
    queueJsonlLog(RUNTIME_LOG_ROOT, `${RUNTIME_LOG_SESSION_ID}.jsonl`, {
        timestamp: new Date().toISOString(), source, level, message,
    });
}
function auditUserLabel(user) {
    const localAccountSuffix = "@robot.local";
    const account = user.email.endsWith(localAccountSuffix) ? user.email.slice(0, -localAccountSuffix.length) : user.email;
    return `${user.name}(${account})`;
}
function requestClientIp(req) {
    const forwarded = req.headers["x-forwarded-for"];
    const value = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0];
    return (value?.trim() || req.socket.remoteAddress || "unknown").replace(/^::ffff:/, "");
}
function persistAuditLog(message) {
    persistRuntimeLog("system", "info", `[审计] ${message}`);
}
function recordMotion(audit) {
    const now = Date.now();
    audit.lastActionAt = now;
    if (!audit.active) {
        audit.active = true;
        audit.startedAt = now;
        audit.stopReason = "用户主动停止";
        activeMotionAudit = audit;
        persistAuditLog(`机械臂开始运动；用户=${audit.user}；IP=${audit.ip}；通道=${audit.channel}`);
    }
    if (audit.timer)
        clearTimeout(audit.timer);
    audit.timer = setTimeout(() => {
        audit.timer = null;
        if (!audit.active)
            return;
        audit.active = false;
        const durationSeconds = Math.max(0.1, (audit.lastActionAt - audit.startedAt) / 1000);
        persistAuditLog(`机械臂停止运动；用户=${audit.user}；IP=${audit.ip}；通道=${audit.channel}；持续=${durationSeconds.toFixed(1)}秒；停止原因=${audit.stopReason ?? "用户主动停止"}`);
        if (activeMotionAudit === audit)
            activeMotionAudit = null;
    }, 1000);
    audit.timer.unref();
}
function finishMotionAudit(audit) {
    if (audit.timer)
        clearTimeout(audit.timer);
    audit.timer = null;
    if (!audit.active)
        return;
    audit.active = false;
    const durationSeconds = Math.max(0.1, (audit.lastActionAt - audit.startedAt) / 1000);
    persistAuditLog(`机械臂停止运动；用户=${audit.user}；IP=${audit.ip}；通道=${audit.channel}；持续=${durationSeconds.toFixed(1)}秒；停止原因=${audit.stopReason ?? "用户主动停止"}`);
    if (activeMotionAudit === audit)
        activeMotionAudit = null;
}
// 当前正在运动的会话，供 stopTeleop() 标记停止原因（区分主动停止/超时/急停）。
let activeMotionAudit = null;
function persistControlLatency(metrics) {
    queueJsonlLog(CONTROL_LATENCY_LOG_ROOT, `${RUNTIME_LOG_SESSION_ID}.jsonl`, {
        timestamp: new Date().toISOString(),
        ...metrics,
    });
}
persistRuntimeLog("system", "info", `Robot Server 启动，会话 ${RUNTIME_LOG_SESSION_ID}`);
function detectUsbCameraIndices() {
    try {
        const out = (0, child_process_1.execSync)("v4l2-ctl --list-devices 2>/dev/null", { encoding: "utf-8" });
        const indices = [];
        const blocks = out.split(/\n\n+/);
        for (const block of blocks) {
            const lines = block.trim().split("\n");
            if (lines.length < 2)
                continue;
            const name = lines[0].toLowerCase();
            if (name.includes("tegra") || name.includes("vi-output"))
                continue;
            // 每个 USB 摄像头设备块中有多个 video 节点，只取第一个
            for (let i = 1; i < lines.length; i++) {
                const m = lines[i].trim().match(/\/dev\/video(\d+)/);
                if (m) {
                    indices.push(parseInt(m[1], 10));
                    break;
                }
            }
        }
        indices.sort((a, b) => a - b);
        return indices;
    }
    catch {
        return [];
    }
}
const app = (0, express_1.default)();
app.use((0, cors_1.default)());
let robotAuth = null;
function authSession(req) {
    if (!robotAuth)
        return Promise.resolve(null);
    return robotAuth.getSession(req.headers);
}
function rejectUnauthorized(res) {
    res.status(401).json({ ok: false, error: "需要登录" });
}
function isOperator(user) {
    return user?.role === "operator" || user?.role === "admin";
}
function isAdmin(user) {
    return user?.role === "admin";
}
// Better Auth must receive the raw request body, so its handler is mounted
// before express.json().
app.post("/api/auth/sign-up/email", (req, res, next) => {
    if (!robotAuth)
        return res.status(503).json({ ok: false, error: "认证服务尚未就绪" });
    if (robotAuth.userCount() > 0)
        return res.status(403).json({ ok: false, error: "注册已关闭，请联系管理员创建账号" });
    next();
});
app.all("/api/auth/*splat", (req, res) => {
    if (!robotAuth)
        return res.status(503).json({ ok: false, error: "认证服务尚未就绪" });
    void robotAuth.handle(req, res).catch((error) => {
        console.error("[Auth] 请求处理失败:", error);
        if (!res.headersSent)
            res.status(500).json({ ok: false, error: "认证服务异常" });
    });
});
app.use(express_1.default.json());
app.get("/api/auth-bootstrap-status", (_req, res) => {
    res.json({ ok: true, setupRequired: robotAuth ? robotAuth.userCount() === 0 : true });
});
app.post("/api/auth-bootstrap-claim", async (req, res) => {
    const session = await authSession(req);
    if (!session || !robotAuth || !robotAuth.promoteFirstUser(session.user.id)) {
        return res.status(403).json({ ok: false, error: "管理员初始化已完成" });
    }
    res.json({ ok: true, role: "operator" });
});
// All application APIs require a session. Unsafe methods require an operator
// or administrator; read-only telemetry and latency metrics remain available
// to viewers.
app.use("/api", async (req, res, next) => {
    if (req.path.startsWith("/auth") || req.path === "/auth-bootstrap-status" || req.path === "/auth-bootstrap-claim")
        return next();
    const session = await authSession(req);
    if (!session)
        return rejectUnauthorized(res);
    req.authUser = session.user;
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.path !== "/logs/latency") {
        if (!isOperator(session.user))
            return res.status(403).json({ ok: false, error: "当前账号只有查看权限" });
    }
    next();
});
app.use("/video", async (req, res, next) => {
    if (!(await authSession(req)))
        return rejectUnauthorized(res);
    next();
});
// Studio 数据集文件流（studio iframe 同源携带 cookie 自动鉴权）
app.use("/studio-files", async (req, res, next) => {
    if (!(await authSession(req)))
        return rejectUnauthorized(res);
    next();
});
function adminSession(req, res) {
    const user = req.authUser || null;
    if (!isAdmin(user)) {
        res.status(403).json({ ok: false, error: "只有管理员可以管理账号" });
        return null;
    }
    return user;
}
app.get("/api/admin/users", (req, res) => {
    if (!adminSession(req, res) || !robotAuth)
        return;
    res.json({ ok: true, users: robotAuth.listUsers() });
});
app.post("/api/admin/users", async (req, res) => {
    if (!adminSession(req, res) || !robotAuth)
        return;
    const account = String(req.body?.account || "").trim();
    const name = String(req.body?.name || account).trim();
    const password = String(req.body?.password || "");
    const requestedRole = String(req.body?.role || "");
    if (!/^[a-zA-Z0-9_-]{3,32}$/.test(account))
        return res.status(400).json({ ok: false, error: "账号需为3-32位字母、数字、下划线或短横线" });
    if (password.length < 5)
        return res.status(400).json({ ok: false, error: "密码至少5位" });
    if (!name || !["viewer", "operator", "admin"].includes(requestedRole))
        return res.status(400).json({ ok: false, error: "请填写有效的名称和权限" });
    const role = requestedRole;
    try {
        const user = await robotAuth.createUser(name, account, password, role);
        res.json({ ok: true, user: robotAuth.listUsers().find((item) => item.id === user.id) });
    }
    catch (error) {
        const message = String(error).toLowerCase().includes("unique") ? "账号已存在" : "创建账号失败";
        res.status(400).json({ ok: false, error: message });
    }
});
app.patch("/api/admin/users/:id/role", (req, res) => {
    const current = adminSession(req, res);
    if (!current || !robotAuth)
        return;
    const requestedRole = String(req.body?.role || "");
    if (!["viewer", "operator", "admin"].includes(requestedRole))
        return res.status(400).json({ ok: false, error: "权限无效" });
    const role = requestedRole;
    const users = robotAuth.listUsers();
    const target = users.find((user) => user.id === req.params.id);
    if (!target)
        return res.status(404).json({ ok: false, error: "账号不存在" });
    if (target.id === current.id && role !== "admin")
        return res.status(400).json({ ok: false, error: "不能降低当前管理员权限" });
    if (target.role === "admin" && role !== "admin" && users.filter((user) => user.role === "admin").length <= 1)
        return res.status(400).json({ ok: false, error: "至少保留一个管理员" });
    if (!robotAuth.updateUserRole(target.id, role))
        return res.status(500).json({ ok: false, error: "修改权限失败" });
    res.json({ ok: true });
});
app.post("/api/admin/users/:id/password", async (req, res) => {
    if (!adminSession(req, res) || !robotAuth)
        return;
    const password = String(req.body?.password || "");
    if (password.length < 5)
        return res.status(400).json({ ok: false, error: "密码至少5位" });
    if (!robotAuth.listUsers().some((user) => user.id === req.params.id))
        return res.status(404).json({ ok: false, error: "账号不存在" });
    if (!await robotAuth.resetUserPassword(req.params.id, password))
        return res.status(400).json({ ok: false, error: "密码重置失败" });
    res.json({ ok: true });
});
app.delete("/api/admin/users/:id", (req, res) => {
    const current = adminSession(req, res);
    if (!current || !robotAuth)
        return;
    const users = robotAuth.listUsers();
    const target = users.find((user) => user.id === req.params.id);
    if (!target)
        return res.status(404).json({ ok: false, error: "账号不存在" });
    if (target.id === current.id)
        return res.status(400).json({ ok: false, error: "不能删除当前账号" });
    if (target.role === "admin" && users.filter((user) => user.role === "admin").length <= 1)
        return res.status(400).json({ ok: false, error: "至少保留一个管理员" });
    if (!robotAuth.deleteUser(target.id))
        return res.status(500).json({ ok: false, error: "删除账号失败" });
    res.json({ ok: true });
});
const httpsCert = process.env.HTTPS_CERT;
const httpsKey = process.env.HTTPS_KEY;
const USE_HTTPS = Boolean(httpsCert && httpsKey);
const server = httpsCert && httpsKey
    ? (0, https_1.createServer)({ cert: fs_1.default.readFileSync(httpsCert), key: fs_1.default.readFileSync(httpsKey) }, app)
    : (0, http_1.createServer)(app);
// 控制和视频必须使用不同连接；视频拥塞时不能阻塞 30/60Hz 控制链路。
const controlWss = new ws_1.WebSocketServer({ noServer: true });
const streamWss = new ws_1.WebSocketServer({ noServer: true });
// 显式路由 WebSocket Upgrade，避免多个 WebSocketServer 监听同一 HTTP Server
// 时请求被错误当成普通 HTTP/SPA 请求，导致浏览器出现 Invalid frame header。
server.on("upgrade", async (request, socket, head) => {
    const pathname = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`).pathname;
    const session = await authSession(request);
    if (!session || (pathname === "/ws/control" && !isOperator(session.user))) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
    }
    if (pathname === "/ws/control") {
        controlWss.handleUpgrade(request, socket, head, (ws) => controlWss.emit("connection", ws, request));
    }
    else if (pathname === "/ws/stream") {
        streamWss.handleUpgrade(request, socket, head, (ws) => streamWss.emit("connection", ws, request));
    }
    else {
        socket.destroy();
    }
});
const streamManager = new streams_1.MJPEGStreamManager();
// 桥接状态
let bridge = null;
let telemetryBridge = null;
let stopping = false;
// The hardware starts in passive feedback mode with torque off. Position
// controllers are enabled only for an explicit control session.
let hardwareReleased = true;
let hardwareNeedsActivation = false;
let shuttingDown = false;
let remoteLeaderActive = false;
let activeControlSource = null;
let latestObservation = null;
let latestObservationAt = 0;
const clients = new Set();
const controlClientUsers = new Map();
const streamClients = new Map();
let controlDisconnectTimer = null;
function stopTeleop(reason = "用户主动停止") {
    if (activeMotionAudit)
        activeMotionAudit.stopReason = reason;
    if (!bridge || !bridge.isRunning())
        return false;
    stopPlayback();
    stopping = true;
    bridge.stop();
    broadcastControl({ type: "status", running: false });
    return true;
}
function setHardwareComponentState(state) {
    return new Promise((resolve, reject) => {
        const spinTime = state === "inactive" ? "1" : "3";
        const timeout = state === "inactive" ? 5000 : 15000;
        (0, child_process_1.execFile)("ros2", ["control", "set_hardware_component_state", "RobotSystem", state, "--spin-time", spinTime], { timeout, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
            const detail = `${stdout}\n${stderr}`;
            // joint_state_broadcaster activates the hardware to publish passive
            // feedback at startup. Treat an idempotent lifecycle request as a
            // success so the position controllers can still be enabled below.
            if (error && !new RegExp(`already.*${state}|${state}.*already`, "i").test(detail)) {
                reject(new Error(stderr.trim().split("\n").pop() || error.message));
                return;
            }
            resolve();
        });
    });
}
function disableFollowerTorqueDirectly() {
    let serialPort;
    try {
        serialPort = fs_1.default.realpathSync(FOLLOWER_SERIAL_PORT);
    }
    catch {
        throw new Error(`找不到 Follower 串口: ${FOLLOWER_SERIAL_PORT}`);
    }
    if (!/^\/dev\/tty(?:ACM|USB)\d+$/.test(serialPort)) {
        throw new Error(`拒绝向非 Follower 串口释力: ${serialPort}`);
    }
    // Feetech protocol: WRITE Torque_Enable (address 40) = 0 for IDs 1-6.
    // This path deliberately bypasses ROS so an unavailable controller_manager
    // can never prevent the emergency stop from releasing the arm.
    const packets = Buffer.from([
        0xff, 0xff, 0x01, 0x04, 0x03, 0x28, 0x00, 0xcf,
        0xff, 0xff, 0x02, 0x04, 0x03, 0x28, 0x00, 0xce,
        0xff, 0xff, 0x03, 0x04, 0x03, 0x28, 0x00, 0xcd,
        0xff, 0xff, 0x04, 0x04, 0x03, 0x28, 0x00, 0xcc,
        0xff, 0xff, 0x05, 0x04, 0x03, 0x28, 0x00, 0xcb,
        0xff, 0xff, 0x06, 0x04, 0x03, 0x28, 0x00, 0xca,
    ]);
    (0, child_process_1.execFileSync)("stty", ["-F", serialPort, "1000000", "raw", "-echo"], {
        timeout: 500,
        stdio: "ignore",
    });
    const fd = fs_1.default.openSync(serialPort, "w");
    try {
        fs_1.default.writeSync(fd, packets);
    }
    finally {
        fs_1.default.closeSync(fd);
    }
}
async function setManualControllersActive() {
    const controllers = ["arm_position_controller", "gripper_position_controller"];
    const activate = (toActivate) => new Promise((resolve, reject) => {
        (0, child_process_1.execFile)("ros2", [
            "control", "switch_controllers",
            "--activate", ...toActivate,
            "--strict", "--spin-time", "1",
        ], { timeout: 10000, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
            if (error) {
                reject(new Error(stderr.trim().split("\n").pop() || error.message));
                return;
            }
            resolve();
        });
    });
    try {
        // Fresh startup has both controllers inactive; avoid a separate
        // list_controllers discovery round trip on the critical start path.
        await activate(controllers);
        return;
    }
    catch {
        // A repeated start may find one or both controllers already active.
        const activeControllers = await new Promise((resolve, reject) => {
            (0, child_process_1.execFile)("ros2", ["control", "list_controllers", "--spin-time", "1"], { timeout: 8000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
                if (error) {
                    reject(new Error(stderr.trim().split("\n").pop() || error.message));
                    return;
                }
                const active = new Set();
                for (const controller of controllers) {
                    if (new RegExp(`^${controller}\\s+.*\\sactive\\s*$`, "m").test(stdout))
                        active.add(controller);
                }
                resolve(active);
            });
        });
        const toActivate = controllers.filter((controller) => !activeControllers.has(controller));
        if (toActivate.length > 0)
            await activate(toActivate);
    }
}
function startTelemetryBridge() {
    if (DATA_ONLY)
        return;
    if (shuttingDown || bridge?.isRunning() || telemetryBridge?.isRunning())
        return;
    const observer = new robotBridge_1.RobotBridge(ROS_BRIDGE_COMMAND, ROS_BRIDGE_ARGS, CONTROL_PYTHON_PATH, true);
    telemetryBridge = observer;
    observer.on("message", (msg) => {
        if (handleRosCameraFrame(msg))
            return;
        if (msg.type !== "teleop_observation" || bridge?.isRunning())
            return;
        latestObservation = msg;
        latestObservationAt = Date.now();
        broadcastControl(msg);
    });
    observer.on("exit", () => {
        if (telemetryBridge === observer)
            telemetryBridge = null;
        if (!shuttingDown && !bridge?.isRunning())
            setTimeout(startTelemetryBridge, 1000).unref();
    });
    observer.on("error", (error) => console.error("[Telemetry] 只读关节桥错误:", error));
    observer.start();
}
let rtcMotionAudit = null;
const rtcGateway = new rtcGateway_1.RtcGateway({
    enabled: ENABLE_WEBRTC,
    videoEnabled: ENABLE_WEBRTC_VIDEO,
    iceServers: RTC_ICE_SERVERS,
    maxVideoFps: RTC_VIDEO_FPS,
    maxVideoBitrate: RTC_VIDEO_BITRATE,
    controlTimeoutMs: RTC_CONTROL_TIMEOUT_MS,
    onControl: (message) => {
        if (message?.type === "action" && bridge?.isRunning() && activeControlSource === "web" && !stopping) {
            bridge.send(message);
            if (rtcMotionAudit)
                recordMotion(rtcMotionAudit);
        }
    },
    onSafetyStop: () => { stopTeleop(); },
    onControlLost: (reason, idleMs) => {
        if (rtcMotionAudit)
            finishMotionAudit(rtcMotionAudit);
        const detail = `${reason}, ${Math.round(idleMs)}ms 未收到控制消息`;
        // The browser keeps a separate control WebSocket open as a transport
        // fallback. A transient RTC failure must not tear down an otherwise healthy
        // teleop session; the Python command timeout already holds position until
        // fresh fallback actions arrive.
        if (activeControlSource === "web" && clients.size > 0) {
            console.warn(`[WebRTC] 控制链路异常 (${detail})，已切换到 WebSocket 控制`);
            return;
        }
        if (activeControlSource === "web" && stopTeleop()) {
            console.warn(`[WebRTC] 控制链路异常 (${detail}) 且 WebSocket 不可用，已停止遥操作`);
        }
    },
});
// 摄像头是可选资源：关闭时不启动 GStreamer，也不占用 USB 摄像头。
let cameraBridge = null;
let activeCameraIndex = -1;
let cameraLastFrameAt = 0;
let cameraError = null;
let cameraMetrics = {};
let latestCameraFrame = null;
let cameraLocalFrameAt = 0;
// 相机采集时刻（来自 image header.stamp，毫秒），与到达时刻分开记录：
// 到达时间用于判断数据是否新鲜，采集时间才用于判断左右目是否真的同步。
let cameraCaptureAt = 0;
function startCamera(index) {
    if (!ENABLE_CAMERA || index < 0)
        return;
    if (cameraBridge)
        cameraBridge.stop();
    activeCameraIndex = index;
    cameraLastFrameAt = 0;
    cameraError = null;
    cameraMetrics = {};
    if (USE_ROS_CAMERA) {
        if (cameraBridge)
            cameraBridge.stop();
        cameraBridge = null;
        cameraMetrics = { source: "ros", topic: "/camera1/preview/compressed" };
        console.log(`[Camera] 网页流已绑定 ROS 话题 /camera1/image_raw/compressed`);
        return;
    }
    cameraBridge = new gstreamerCameraBridge_1.GStreamerCameraBridge(index, WEB_STREAM_WIDTH, WEB_STREAM_HEIGHT, WEB_STREAM_FPS);
    cameraBridge.on("message", (msg) => {
        if (msg.type === "camera_frame" && msg.data) {
            cameraLastFrameAt = Date.now();
            const jpeg = msg.data;
            latestCameraFrame = jpeg;
            cameraLocalFrameAt = Date.now();
            streamManager.updateFrame("camera", jpeg);
            broadcastBinaryFrame(STREAM_TYPE_CAMERA, typeof msg.ts === "number" ? msg.ts : Date.now() / 1000, jpeg);
        }
        else if (msg.type === "camera_error") {
            cameraError = String(msg.error || "摄像头不可用");
            console.error(`[Camera] ${cameraError}`);
        }
        else if (msg.type === "camera_ready") {
            cameraError = null;
            cameraMetrics = { ...cameraMetrics, ...msg };
        }
        else if (msg.type === "camera_status") {
            cameraMetrics = { ...cameraMetrics, ...msg };
        }
    });
    cameraBridge.start();
    console.log(`[Camera] 已启用 /dev/video${index} (USB MJPEG, ${CAMERA_WIDTH}x${CAMERA_HEIGHT}@${CAMERA_FPS} FPS)`);
}
// 第二个摄像头（可选）
let cameraBridge2 = null;
let activeCameraIndex2 = -1;
let camera2LastFrameAt = 0;
let camera2CaptureAt = 0;
let camera2Error = null;
let camera2Metrics = {};
let latestCamera2Frame = null;
// USB 备用视角（camera3 / camera4），只做预览转发，不参与录制就绪判断。
let latestCamera3Frame = null;
let latestCamera4Frame = null;
let camera3LastFrameAt = 0;
let camera4LastFrameAt = 0;
let camera2LocalFrameAt = 0;
function handleRosCameraFrame(msg) {
    if (!ENABLE_CAMERA || !USE_ROS_CAMERA || msg.type !== "camera_frame")
        return false;
    const camera = Number(msg.camera);
    if (!Number.isInteger(camera) || camera < 1 || camera > 4 || typeof msg.data !== "string")
        return false;
    let jpeg;
    try {
        jpeg = Buffer.from(msg.data, "base64");
    }
    catch {
        return false;
    }
    if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8)
        return false;
    const now = Date.now();
    const ts = typeof msg.ts === "number" && Number.isFinite(msg.ts) ? msg.ts : now / 1000;
    const captureMs = Math.round(ts * 1000);
    if (camera === 1) {
        cameraLastFrameAt = now;
        cameraCaptureAt = captureMs;
        cameraError = null;
        latestCameraFrame = jpeg;
        cameraLocalFrameAt = now;
        cameraMetrics = { ...cameraMetrics, source: "ros", topic: "/camera1/preview/compressed" };
    }
    else if (camera === 2) {
        camera2LastFrameAt = now;
        camera2CaptureAt = captureMs;
        camera2Error = null;
        latestCamera2Frame = jpeg;
        camera2LocalFrameAt = now;
        camera2Metrics = { ...camera2Metrics, source: "ros", topic: "/camera2/preview/compressed" };
    }
    else if (camera === 3) {
        camera3LastFrameAt = now;
        latestCamera3Frame = jpeg;
    }
    else if (camera === 4) {
        camera4LastFrameAt = now;
        latestCamera4Frame = jpeg;
    }
    streamManager.updateFrame(camera === 1 ? "camera" : `camera${camera}`, jpeg);
    broadcastBinaryFrame(camera, ts, jpeg);
    return true;
}
function startCamera2(index) {
    if (!ENABLE_CAMERA || index < 0)
        return;
    if (cameraBridge2)
        cameraBridge2.stop();
    activeCameraIndex2 = index;
    camera2LastFrameAt = 0;
    camera2CaptureAt = 0;
    camera2Error = null;
    camera2Metrics = {};
    if (USE_ROS_CAMERA) {
        if (cameraBridge2)
            cameraBridge2.stop();
        cameraBridge2 = null;
        camera2Metrics = { source: "ros", topic: "/camera2/preview/compressed" };
        console.log(`[Camera2] 网页流已绑定 ROS 话题 /camera2/image_raw/compressed`);
        return;
    }
    cameraBridge2 = new gstreamerCameraBridge_1.GStreamerCameraBridge(index, WEB_STREAM_WIDTH, WEB_STREAM_HEIGHT, WEB_STREAM_FPS);
    cameraBridge2.on("message", (msg) => {
        if (msg.type === "camera_frame" && msg.data) {
            camera2LastFrameAt = Date.now();
            const jpeg = msg.data;
            latestCamera2Frame = jpeg;
            camera2LocalFrameAt = Date.now();
            streamManager.updateFrame("camera2", jpeg);
            broadcastBinaryFrame(STREAM_TYPE_CAMERA2, typeof msg.ts === "number" ? msg.ts : Date.now() / 1000, jpeg);
        }
        else if (msg.type === "camera_error") {
            camera2Error = String(msg.error || "摄像头不可用");
            console.error(`[Camera2] ${camera2Error}`);
        }
        else if (msg.type === "camera_ready") {
            camera2Error = null;
            camera2Metrics = { ...camera2Metrics, ...msg };
        }
        else if (msg.type === "camera_status") {
            camera2Metrics = { ...camera2Metrics, ...msg };
        }
    });
    cameraBridge2.start();
    console.log(`[Camera2] 已启用 /dev/video${index} (USB MJPEG, ${CAMERA_WIDTH}x${CAMERA_HEIGHT}@${CAMERA_FPS} FPS)`);
}
if (ENABLE_CAMERA) {
    const usbIndices = detectUsbCameraIndices();
    const selectedCameraIndices = usbIndices.slice(0, 2);
    if (selectedCameraIndices.length > 0) {
        console.log(`[Camera] 检测到 ${selectedCameraIndices.length} 个 USB 摄像头: ${selectedCameraIndices.map(i => `/dev/video${i}`).join(", ")}`);
        if (USE_ROS_CAMERA) {
            activeCameraIndex = selectedCameraIndices[0] ?? -1;
            activeCameraIndex2 = selectedCameraIndices[1] ?? -1;
            if (activeCameraIndex >= 0)
                cameraMetrics = { source: "ros", topic: "/camera1/preview/compressed" };
            if (activeCameraIndex2 >= 0)
                camera2Metrics = { source: "ros", topic: "/camera2/preview/compressed" };
            console.log("[Camera] 使用 ROS image_raw/compressed 话题，网页不直接打开 V4L2 设备");
        }
        else {
            startCamera(selectedCameraIndices[0]);
            if (selectedCameraIndices.length > 1)
                startCamera2(selectedCameraIndices[1]);
        }
    }
    else {
        console.log("[Camera] 未检测到 USB 摄像头");
    }
}
else {
    console.log("[Camera] 默认关闭；需要摄像头时设置 ENABLE_CAMERA=1");
}
let recorder = null;
let recordingSession = null;
let recordingEpisodeDir = null;
let recordingSidecarPath = null;
let recordingAutoStopTimer = null;
let recordingStopInFlight = false;
const CONTROL_DISCONNECT_GRACE_MS = 10000;
let playback = null;
let playbackStatus = { state: "idle", dataset: null, episode: null, frame: 0, frames: 0, fps: 0, speed: 1, error: null };
let recordingStatus = {
    state: "idle", dataset: null, task: null, startedAt: null,
    episode: null, path: null, error: null, plannedEpisodes: 1, completedEpisodes: 0, episodeTime: 20, continuous: false, resume: true,
    lastResult: null,
};
function publishRecordingStatus() {
    broadcastControl({ type: "recording_status", ...recordingStatus });
}
function clearRecordingAutoStopTimer() {
    if (recordingAutoStopTimer) {
        clearTimeout(recordingAutoStopTimer);
        recordingAutoStopTimer = null;
    }
}
function finalizeRecordingSidecar(endedAt) {
    if (!recordingSidecarPath)
        return;
    try {
        const raw = fs_1.default.existsSync(recordingSidecarPath)
            ? JSON.parse(fs_1.default.readFileSync(recordingSidecarPath, "utf8"))
            : {};
        fs_1.default.writeFileSync(recordingSidecarPath, JSON.stringify({ ...raw, endedAt }, null, 2));
    }
    catch (error) {
        console.error("[Server] 写入录制元数据失败:", error);
    }
}
// ROS bag recording is independent of the control bridge and browser previews.
function startRecordingEpisode(session) {
    if (!session.active || shuttingDown)
        return false;
    const episode = session.nextEpisode;
    const datasetDir = path_1.default.join(DATASET_ROOT, session.dataset);
    const episodeDir = path_1.default.join(datasetDir, `episode_${String(episode).padStart(4, "0")}`);
    const sidecarPath = `${episodeDir}.json`;
    fs_1.default.mkdirSync(datasetDir, { recursive: true });
    fs_1.default.writeFileSync(sidecarPath, JSON.stringify({
        dataset: session.dataset, task: session.task, robotType: "so101_follower", episode, startedAt: Date.now(), endedAt: null,
        topics: session.topics,
    }, null, 2));
    const startedRecorder = new bagRecorder_1.BagRecorderProcess(episodeDir, session.topics);
    startedRecorder.on("log", ({ level, message }) => {
        persistRuntimeLog("recorder", level, message);
        broadcastControl({ type: "bridge_log", source: "recorder", level, message });
    });
    recorder = startedRecorder;
    recordingEpisodeDir = episodeDir;
    recordingSidecarPath = sidecarPath;
    recordingStopInFlight = false;
    recordingStatus = {
        ...recordingStatus,
        state: "preparing", dataset: session.dataset, task: session.task, startedAt: null,
        episode, path: episodeDir, error: null, plannedEpisodes: session.plannedEpisodes,
        completedEpisodes: session.completedEpisodes, episodeTime: session.episodeTime,
        continuous: session.continuous,
        resume: true, lastResult: null,
    };
    startedRecorder.on("ready", () => {
        if (recorder !== startedRecorder || recordingStopInFlight)
            return;
        // 录制器在"全部话题已订阅"之后才放行写入，这里就是文件里第一帧的时刻。
        const startedAt = Date.now();
        try {
            const raw = fs_1.default.existsSync(sidecarPath) ? JSON.parse(fs_1.default.readFileSync(sidecarPath, "utf8")) : {};
            fs_1.default.writeFileSync(sidecarPath, JSON.stringify({ ...raw, startedAt }, null, 2));
        }
        catch (error) {
            console.error("[Server] 更新录制起始时间失败:", error);
        }
        recordingStatus = { ...recordingStatus, state: "recording", startedAt };
        publishRecordingStatus();
        clearRecordingAutoStopTimer();
        if (!session.continuous) {
            recordingAutoStopTimer = setTimeout(() => requestRecordingSave(true), session.episodeTime * 1000).unref();
        }
    });
    startedRecorder.on("exit", (code, signal) => {
        if (recorder !== startedRecorder || recordingStopInFlight)
            return;
        recorder = null;
        clearRecordingAutoStopTimer();
        if (recordingIsActive()) {
            session.active = false;
            recordingSession = null;
            recordingStatus = {
                ...recordingStatus,
                state: "error",
                error: recordingStatus.error || `录制进程意外退出 (code=${code ?? "null"}, signal=${signal ?? "null"})`,
            };
            publishRecordingStatus();
        }
    });
    startedRecorder.on("error", (error) => {
        if (recorder !== startedRecorder)
            return;
        clearRecordingAutoStopTimer();
        session.active = false;
        recordingSession = null;
        recordingStatus = { ...recordingStatus, state: "error", error: error.message };
        publishRecordingStatus();
    });
    startedRecorder.start();
    publishRecordingStatus();
    return true;
}
function advanceRecordingSession(session) {
    if (!session.active || recordingSession !== session)
        return;
    if (session.completedEpisodes >= session.plannedEpisodes) {
        session.active = false;
        recordingSession = null;
        recordingStatus = { ...recordingStatus, state: "idle", lastResult: "saved" };
        publishRecordingStatus();
        return;
    }
    session.nextEpisode += 1;
    recordingStatus = {
        ...recordingStatus,
        state: "ready",
        startedAt: null,
        episode: session.nextEpisode,
        completedEpisodes: session.completedEpisodes,
        lastResult: "saved",
    };
    publishRecordingStatus();
}
function requestRecordingSave(continueSession = false) {
    if (!recorder?.isRunning() || !["preparing", "recording"].includes(recordingStatus.state))
        return false;
    clearRecordingAutoStopTimer();
    recordingStatus = { ...recordingStatus, state: "saving" };
    publishRecordingStatus();
    recordingStopInFlight = true;
    const activeRecorder = recorder;
    const session = recordingSession;
    void activeRecorder.stop().then(async () => {
        if (recorder !== activeRecorder)
            return;
        recorder = null;
        recordingStopInFlight = false;
        finalizeRecordingSidecar(Date.now());
        clearDatasetCatalogCache(recordingStatus.dataset || undefined);
        if (session && session.active) {
            session.completedEpisodes += 1;
            recordingStatus = { ...recordingStatus, completedEpisodes: session.completedEpisodes, lastResult: "saved" };
            if (continueSession && session.completedEpisodes < session.plannedEpisodes) {
                advanceRecordingSession(session);
            }
            else {
                session.active = false;
                recordingSession = null;
                recordingStatus = { ...recordingStatus, state: "idle" };
                publishRecordingStatus();
            }
        }
        else {
            recordingStatus = { ...recordingStatus, state: "idle", lastResult: "saved" };
            publishRecordingStatus();
        }
    });
    return true;
}
function requestRecordingCancel() {
    if (!recorder?.isRunning() || !["preparing", "recording"].includes(recordingStatus.state)) {
        if (recordingStatus.state !== "ready" || !recordingSession)
            return false;
        recordingSession.active = false;
        recordingSession = null;
        recordingStatus = { ...recordingStatus, state: "idle", lastResult: "discarded" };
        publishRecordingStatus();
        return true;
    }
    clearRecordingAutoStopTimer();
    recordingStatus = { ...recordingStatus, state: "saving" };
    publishRecordingStatus();
    recordingStopInFlight = true;
    const activeRecorder = recorder;
    const dirToRemove = recordingEpisodeDir;
    const sidecarToRemove = recordingSidecarPath;
    if (recordingSession) {
        recordingSession.active = false;
        recordingSession = null;
    }
    void activeRecorder.stop().then(() => {
        if (recorder !== activeRecorder)
            return;
        recorder = null;
        recordingStopInFlight = false;
        try {
            if (dirToRemove)
                fs_1.default.rmSync(dirToRemove, { recursive: true, force: true });
        }
        catch (error) {
            console.error("[Server] 删除录制目录失败:", error);
        }
        try {
            if (sidecarToRemove)
                fs_1.default.rmSync(sidecarToRemove, { force: true });
        }
        catch {
            // best-effort
        }
        recordingStatus = { ...recordingStatus, state: "idle", lastResult: "discarded" };
        publishRecordingStatus();
    });
    return true;
}
function requestRecordingFinish() {
    if (recorder?.isRunning() && ["preparing", "recording"].includes(recordingStatus.state)) {
        return requestRecordingSave(false);
    }
    if (recordingStatus.state !== "ready" || !recordingSession)
        return false;
    recordingSession.active = false;
    recordingSession = null;
    recordingStatus = { ...recordingStatus, state: "idle", lastResult: "saved" };
    publishRecordingStatus();
    return true;
}
function requestRecordingBeginNext() {
    if (recordingStatus.state !== "ready" || !recordingSession?.active)
        return false;
    return startRecordingEpisode(recordingSession);
}
function requestRecordingRetry() {
    if (!recorder?.isRunning() || !recordingSession?.active || !["preparing", "recording"].includes(recordingStatus.state))
        return false;
    clearRecordingAutoStopTimer();
    recordingStatus = { ...recordingStatus, state: "saving" };
    publishRecordingStatus();
    recordingStopInFlight = true;
    const activeRecorder = recorder;
    const directory = recordingEpisodeDir;
    const sidecar = recordingSidecarPath;
    const session = recordingSession;
    void activeRecorder.stop().then(() => {
        if (recorder !== activeRecorder || recordingSession !== session)
            return;
        recorder = null;
        recordingStopInFlight = false;
        try {
            if (directory)
                fs_1.default.rmSync(directory, { recursive: true, force: true });
        }
        catch (error) {
            console.error("[Server] 删除待重录片段失败:", error);
        }
        try {
            if (sidecar)
                fs_1.default.rmSync(sidecar, { force: true });
        }
        catch { /* best effort */ }
        clearDatasetCatalogCache(session.dataset);
        recordingStatus = {
            ...recordingStatus,
            state: "ready",
            startedAt: null,
            lastResult: "discarded",
        };
        publishRecordingStatus();
    });
    return true;
}
function recordingIsActive() {
    return ["preparing", "recording", "saving", "ready"].includes(recordingStatus.state);
}
function playbackIsActive() {
    return ["preparing", "playing", "stopping"].includes(playbackStatus.state);
}
function publishPlaybackStatus() {
    broadcastControl({ type: "playback_status", ...playbackStatus });
}
function stopPlayback() {
    if (!playback?.isRunning())
        return false;
    playbackStatus = { ...playbackStatus, state: "stopping" };
    publishPlaybackStatus();
    playback.stop();
    return true;
}
function cleanDatasetName(value) {
    if (typeof value !== "string")
        return null;
    const name = value.trim();
    return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(name) ? name : null;
}
function datasetPath(name) {
    return path_1.default.join(DATASET_ROOT, name);
}
const datasetCatalogCache = new Map();
const datasetCatalogPending = new Map();
function clearDatasetCatalogCache(dataset) {
    for (const key of datasetCatalogCache.keys()) {
        if (!dataset || key === "list:" || key.endsWith(`:${dataset}`))
            datasetCatalogCache.delete(key);
    }
}
function runDatasetCatalog(command, dataset, refresh = false) {
    const cacheKey = `${command}:${dataset || ""}`;
    const cached = datasetCatalogCache.get(cacheKey);
    if (!refresh && cached && cached.expiresAt > Date.now())
        return Promise.resolve(cached.value);
    const pending = datasetCatalogPending.get(cacheKey);
    if (!refresh && pending)
        return pending;
    const args = [DATASET_CATALOG_SCRIPT, command, "--root", DATASET_ROOT];
    if (dataset)
        args.push("--dataset", dataset);
    const request = new Promise((resolve, reject) => {
        (0, child_process_1.execFile)(PYTHON_PATH, args, { maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
            if (error) {
                reject(new Error(stderr.trim().split("\n").pop() || error.message));
                return;
            }
            try {
                const value = JSON.parse(stdout);
                datasetCatalogCache.set(cacheKey, { expiresAt: Date.now() + (command === "list" ? 10000 : 30000), value });
                resolve(value);
            }
            catch {
                reject(new Error("数据目录返回了无效响应"));
            }
        });
    });
    datasetCatalogPending.set(cacheKey, request);
    void request.then(() => {
        if (datasetCatalogPending.get(cacheKey) === request)
            datasetCatalogPending.delete(cacheKey);
    }, () => {
        if (datasetCatalogPending.get(cacheKey) === request)
            datasetCatalogPending.delete(cacheKey);
    });
    return request;
}
function readReviews(root) {
    try {
        const value = JSON.parse(fs_1.default.readFileSync(path_1.default.join(root, ".lerobot-web", "reviews.json"), "utf-8"));
        return value && typeof value.episodes === "object" ? value : { episodes: {} };
    }
    catch {
        return { episodes: {} };
    }
}
function writeReviews(root, reviews) {
    const directory = path_1.default.join(root, ".lerobot-web");
    fs_1.default.mkdirSync(directory, { recursive: true });
    const target = path_1.default.join(directory, "reviews.json");
    const temporary = path_1.default.join(directory, `reviews.${process.pid}.${Date.now()}.tmp`);
    fs_1.default.writeFileSync(temporary, JSON.stringify(reviews, null, 2) + "\n", "utf-8");
    fs_1.default.renameSync(temporary, target);
}
function appendAudit(root, entry) {
    const directory = path_1.default.join(root, ".lerobot-web");
    fs_1.default.mkdirSync(directory, { recursive: true });
    fs_1.default.appendFileSync(path_1.default.join(directory, "audit.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", "utf-8");
}
function collectionsDirectory(root) {
    return path_1.default.join(root, ".lerobot-web", "collections");
}
function readCollections(root) {
    const directory = collectionsDirectory(root);
    try {
        return fs_1.default.readdirSync(directory)
            .filter((file) => /^v\d{3}\.json$/.test(file))
            .map((file) => JSON.parse(fs_1.default.readFileSync(path_1.default.join(directory, file), "utf-8")))
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    catch {
        return [];
    }
}
function listDatasetFiles(root, directory = root) {
    return fs_1.default.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        if (entry.name === ".lerobot-web")
            return [];
        const absolute = path_1.default.join(directory, entry.name);
        return entry.isDirectory() ? listDatasetFiles(root, absolute) : entry.isFile() ? [path_1.default.relative(root, absolute)] : [];
    });
}
function readAudit(root) {
    try {
        return fs_1.default.readFileSync(path_1.default.join(root, ".lerobot-web", "audit.jsonl"), "utf-8")
            .split("\n").filter(Boolean).slice(-200).reverse()
            .map((line) => JSON.parse(line));
    }
    catch {
        return [];
    }
}
const trainingProcesses = new Map();
const evaluationProcesses = new Map();
const deploymentRuntimeQueues = new Map();
function enqueueDeploymentRuntime(targetId, operation) {
    const previous = deploymentRuntimeQueues.get(targetId) || Promise.resolve();
    const result = previous.then(operation, operation);
    deploymentRuntimeQueues.set(targetId, result.then(() => undefined, () => undefined));
    return result;
}
function trainingJobsFile() {
    return path_1.default.join(TRAINING_ROOT, "jobs.json");
}
function modelRegistryFile() {
    return path_1.default.join(TRAINING_ROOT, "models.json");
}
function evaluationJobsFile() {
    return path_1.default.join(TRAINING_ROOT, "evaluations.json");
}
function deploymentsFile() {
    return path_1.default.join(TRAINING_ROOT, "deployments.json");
}
function defaultReleaseGate() {
    return { minEvaluatedEpisodes: 10, minSuccessRate: 0.8, minConfidenceLow: 0.5, blockOpenSeverity: "error", updatedAt: null, updatedBy: "系统默认" };
}
function defaultDeploymentRuntime() {
    return { status: "offline", lastHeartbeat: null, startedAt: null, inferenceCount: 0, successCount: 0, errorCount: 0, avgLatencyMs: null, p95LatencyMs: null, recentLatencies: [], lastError: "", processId: "", updatedAt: null };
}
function readDeploymentStore() {
    try {
        const value = JSON.parse(fs_1.default.readFileSync(deploymentsFile(), "utf-8"));
        if (Array.isArray(value.targets) && Array.isArray(value.incidents)) {
            return { schemaVersion: 2, targets: value.targets.map((target) => ({ ...target, runtime: { ...defaultDeploymentRuntime(), ...(target.runtime || {}) } })), incidents: value.incidents, releaseGate: { ...defaultReleaseGate(), ...(value.releaseGate || {}) } };
        }
    }
    catch { /* initialize below */ }
    return { schemaVersion: 2, targets: [{ id: "local-robot", name: "本机机器人", currentRevisionId: null, updatedAt: null, revisions: [], runtime: defaultDeploymentRuntime() }], incidents: [], releaseGate: defaultReleaseGate() };
}
function writeDeploymentStore(store) {
    fs_1.default.mkdirSync(TRAINING_ROOT, { recursive: true });
    const target = deploymentsFile();
    const temporary = `${target}.${process.pid}.tmp`;
    fs_1.default.writeFileSync(temporary, JSON.stringify(store, null, 2) + "\n", "utf-8");
    fs_1.default.renameSync(temporary, target);
}
function deploymentDirectory(targetId) {
    return path_1.default.join(TRAINING_ROOT, "deployments", targetId);
}
function readEvaluationJobs() {
    try {
        const value = JSON.parse(fs_1.default.readFileSync(evaluationJobsFile(), "utf-8"));
        return Array.isArray(value.jobs) ? value.jobs : [];
    }
    catch {
        return [];
    }
}
function writeEvaluationJobs(jobs) {
    fs_1.default.mkdirSync(TRAINING_ROOT, { recursive: true });
    const target = evaluationJobsFile();
    const temporary = `${target}.${process.pid}.tmp`;
    fs_1.default.writeFileSync(temporary, JSON.stringify({ jobs }, null, 2) + "\n", "utf-8");
    fs_1.default.renameSync(temporary, target);
}
function updateEvaluationJob(id, update) {
    const jobs = readEvaluationJobs();
    const job = jobs.find((item) => item.id === id);
    if (!job)
        return null;
    update(job);
    writeEvaluationJobs(jobs);
    return job;
}
function evaluationResultsFile(job) {
    return path_1.default.join(job.outputDatasetPath, ".lerobot-web", "evaluation.json");
}
function readEvaluationResults(job) {
    try {
        const value = JSON.parse(fs_1.default.readFileSync(evaluationResultsFile(job), "utf-8"));
        return value && value.jobId === job.id && typeof value.episodes === "object"
            ? value
            : { schemaVersion: 1, jobId: job.id, modelId: job.modelId, episodes: {} };
    }
    catch {
        return { schemaVersion: 1, jobId: job.id, modelId: job.modelId, episodes: {} };
    }
}
function writeEvaluationResults(job, results) {
    const directory = path_1.default.dirname(evaluationResultsFile(job));
    fs_1.default.mkdirSync(directory, { recursive: true });
    const target = evaluationResultsFile(job);
    const temporary = `${target}.${process.pid}.tmp`;
    fs_1.default.writeFileSync(temporary, JSON.stringify(results, null, 2) + "\n", "utf-8");
    fs_1.default.renameSync(temporary, target);
}
function evaluationEpisodeCount(job) {
    try {
        return Number(JSON.parse(fs_1.default.readFileSync(path_1.default.join(job.outputDatasetPath, "meta", "info.json"), "utf-8")).total_episodes || 0);
    }
    catch {
        return 0;
    }
}
function wilsonInterval(success, failure) {
    const evaluated = success + failure;
    if (!evaluated)
        return { confidenceLow: null, confidenceHigh: null };
    const rate = success / evaluated;
    const z = 1.96;
    const denominator = 1 + z * z / evaluated;
    const center = (rate + z * z / (2 * evaluated)) / denominator;
    const margin = z * Math.sqrt(rate * (1 - rate) / evaluated + z * z / (4 * evaluated * evaluated)) / denominator;
    return { confidenceLow: Math.max(0, center - margin), confidenceHigh: Math.min(1, center + margin) };
}
function summarizeEvaluation(job) {
    const total = evaluationEpisodeCount(job);
    const results = readEvaluationResults(job);
    let success = 0;
    let failure = 0;
    let invalid = 0;
    for (let episode = 0; episode < total; episode += 1) {
        const status = results.episodes[String(episode)]?.status || "unreviewed";
        if (status === "success")
            success += 1;
        else if (status === "failure")
            failure += 1;
        else if (status === "invalid")
            invalid += 1;
    }
    const evaluated = success + failure;
    const successRate = evaluated ? success / evaluated : null;
    const { confidenceLow, confidenceHigh } = wilsonInterval(success, failure);
    return { total, reviewed: success + failure + invalid, success, failure, invalid, pending: total - success - failure - invalid, evaluated, successRate, confidenceLow, confidenceHigh };
}
function aggregateModelEvaluation(modelId) {
    const summaries = readEvaluationJobs().filter((job) => job.modelId === modelId).map(summarizeEvaluation).filter((summary) => Number(summary.total || 0) > 0);
    const success = summaries.reduce((sum, item) => sum + Number(item.success || 0), 0);
    const failure = summaries.reduce((sum, item) => sum + Number(item.failure || 0), 0);
    const evaluated = success + failure;
    return {
        jobs: summaries.length,
        episodes: summaries.reduce((sum, item) => sum + Number(item.total || 0), 0),
        success,
        failure,
        successRate: evaluated ? success / evaluated : null,
        ...wilsonInterval(success, failure),
    };
}
function evaluateReleaseGate(modelId, store) {
    const evaluation = aggregateModelEvaluation(modelId);
    const evaluated = evaluation.success + evaluation.failure;
    const config = store.releaseGate;
    const severities = config.blockOpenSeverity === "none" ? [] : config.blockOpenSeverity === "critical" ? ["critical"] : ["error", "critical"];
    const openIncidents = store.incidents.filter((incident) => incident.modelId === modelId && incident.status === "open" && severities.includes(incident.severity)).length;
    const checks = [
        { id: "evaluatedEpisodes", label: "有效评估 Episodes", passed: evaluated >= config.minEvaluatedEpisodes, actual: evaluated, threshold: config.minEvaluatedEpisodes },
        { id: "successRate", label: "评估成功率", passed: evaluation.successRate !== null && evaluation.successRate >= config.minSuccessRate, actual: evaluation.successRate ?? 0, threshold: config.minSuccessRate },
        { id: "confidenceLow", label: "95% 置信区间下界", passed: evaluation.confidenceLow !== null && evaluation.confidenceLow >= config.minConfidenceLow, actual: evaluation.confidenceLow ?? 0, threshold: config.minConfidenceLow },
        { id: "openIncidents", label: "未关闭阻断异常", passed: openIncidents === 0, actual: openIncidents, threshold: 0 },
    ];
    return { ready: checks.every((check) => check.passed), checkedAt: new Date().toISOString(), checks, config: { ...config } };
}
function readRegisteredModels() {
    try {
        const value = JSON.parse(fs_1.default.readFileSync(modelRegistryFile(), "utf-8"));
        return Array.isArray(value.models) ? value.models : [];
    }
    catch {
        return [];
    }
}
function writeRegisteredModels(models) {
    fs_1.default.mkdirSync(TRAINING_ROOT, { recursive: true });
    const target = modelRegistryFile();
    const temporary = `${target}.${process.pid}.tmp`;
    fs_1.default.writeFileSync(temporary, JSON.stringify({ models }, null, 2) + "\n", "utf-8");
    fs_1.default.renameSync(temporary, target);
}
function readTrainingJobs() {
    try {
        const value = JSON.parse(fs_1.default.readFileSync(trainingJobsFile(), "utf-8"));
        return Array.isArray(value.jobs) ? value.jobs : [];
    }
    catch {
        return [];
    }
}
function writeTrainingJobs(jobs) {
    fs_1.default.mkdirSync(TRAINING_ROOT, { recursive: true });
    const target = trainingJobsFile();
    const temporary = `${target}.${process.pid}.tmp`;
    fs_1.default.writeFileSync(temporary, JSON.stringify({ jobs }, null, 2) + "\n", "utf-8");
    fs_1.default.renameSync(temporary, target);
}
function updateTrainingJob(id, update) {
    const jobs = readTrainingJobs();
    const job = jobs.find((item) => item.id === id);
    if (!job)
        return null;
    update(job);
    writeTrainingJobs(jobs);
    return job;
}
function parseCompactNumber(value) {
    if (!value)
        return null;
    const match = value.match(/^([\d.]+)([KMB])?$/i);
    if (!match)
        return null;
    const scale = { K: 1e3, M: 1e6, B: 1e9 }[(match[2] || "").toUpperCase()] || 1;
    const parsed = Number(match[1]) * scale;
    return Number.isFinite(parsed) ? parsed : null;
}
function parseMetricValue(line, key) {
    const match = line.match(new RegExp(`${key}:([+-]?[\\d.]+(?:e[+-]?\\d+)?)`, "i"));
    if (!match)
        return null;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : null;
}
function trainingMetrics(job) {
    const metrics = [];
    for (const line of job.logs) {
        const stepMatch = line.match(/step:([\d.]+[KMB]?)/i);
        if (!stepMatch)
            continue;
        const step = parseCompactNumber(stepMatch[1]);
        if (step === null)
            continue;
        const samplesMatch = line.match(/smpl:([\d.]+[KMB]?)/i);
        metrics.push({
            step,
            samples: parseCompactNumber(samplesMatch?.[1]),
            epochs: parseMetricValue(line, "epch"),
            loss: parseMetricValue(line, "loss"),
            gradNorm: parseMetricValue(line, "grdn"),
            learningRate: parseMetricValue(line, "lr"),
            updateSeconds: parseMetricValue(line, "updt_s"),
            dataSeconds: parseMetricValue(line, "data_s"),
        });
    }
    return metrics;
}
function jobOutputPath(job) {
    const outputs = path_1.default.resolve(TRAINING_ROOT, "outputs");
    const output = path_1.default.resolve(job.outputDir);
    return output.startsWith(outputs + path_1.default.sep) ? output : null;
}
function directorySize(directory) {
    let size = 0;
    for (const entry of fs_1.default.readdirSync(directory, { withFileTypes: true })) {
        const target = path_1.default.join(directory, entry.name);
        if (entry.isDirectory())
            size += directorySize(target);
        else if (entry.isFile())
            size += fs_1.default.statSync(target).size;
    }
    return size;
}
function trainingCheckpoints(job) {
    const output = jobOutputPath(job);
    if (!output)
        return [];
    const directory = path_1.default.join(output, "checkpoints");
    try {
        return fs_1.default.readdirSync(directory, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
            .map((entry) => {
            const checkpointPath = path_1.default.join(directory, entry.name);
            const configPath = path_1.default.join(checkpointPath, "pretrained_model", "train_config.json");
            const modelPath = path_1.default.join(checkpointPath, "pretrained_model", "model.safetensors");
            if (!fs_1.default.existsSync(configPath))
                return null;
            return { step: Number(entry.name), name: entry.name, path: checkpointPath, configPath, modelPath: fs_1.default.existsSync(modelPath) ? modelPath : null, sizeBytes: directorySize(checkpointPath), modifiedAt: fs_1.default.statSync(checkpointPath).mtime.toISOString() };
        })
            .filter((item) => item !== null)
            .sort((a, b) => b.step - a.step);
    }
    catch {
        return [];
    }
}
function runPythonCheck(script) {
    return new Promise((resolve) => (0, child_process_1.execFile)(PYTHON_PATH, ["-c", script], { timeout: 15000 }, (error, stdout, stderr) => {
        resolve({ ok: !error, output: (stdout || stderr || error?.message || "").trim() });
    }));
}
function analyzeJpegFrame(frame) {
    const script = "import sys,json,cv2,numpy as np; a=np.frombuffer(sys.stdin.buffer.read(),np.uint8); im=cv2.imdecode(a,cv2.IMREAD_GRAYSCALE); print(json.dumps({'mean':round(float(im.mean()),1),'blackRatio':round(float((im<8).mean()),3)})) if im is not None else sys.exit(2)";
    return new Promise((resolve) => {
        const child = (0, child_process_1.spawn)(PYTHON_PATH, ["-c", script], { stdio: ["pipe", "pipe", "ignore"] });
        let output = "";
        let settled = false;
        const finish = (value) => { if (!settled) {
            settled = true;
            resolve(value);
        } };
        const timer = setTimeout(() => { child.kill("SIGKILL"); finish(null); }, 5000);
        timer.unref();
        child.stdout?.on("data", (chunk) => { output += chunk.toString("utf-8"); });
        child.on("exit", (code) => { clearTimeout(timer); if (code !== 0) {
            finish(null);
            return;
        } try {
            finish(JSON.parse(output));
        }
        catch {
            finish(null);
        } });
        child.on("error", () => { clearTimeout(timer); finish(null); });
        child.stdin?.end(frame);
    });
}
function estimateTrainingResources(job) {
    const baseGpu = { act: 1.8, diffusion: 3.2, tdmpc: 2.4, vqbet: 3, smolvla: 4.5, pi0: 8, "pi0-fast": 6.5, sac: 1.8, reward_classifier: 1.8 };
    const perBatch = { act: .12, diffusion: .16, tdmpc: .14, vqbet: .16, smolvla: .2, pi0: .3, "pi0-fast": .25, sac: .1, reward_classifier: .1 };
    const gpuMemoryGb = job.device === "cuda" ? +(baseGpu[job.policy] + perBatch[job.policy] * job.batchSize).toFixed(1) : 0;
    const systemMemoryGb = +(2 + job.batchSize * .06 + (job.numWorkers || 0) * .2).toFixed(1);
    return { gpuMemoryGb, systemMemoryGb, basis: "保守估算：策略基础占用 + batch/workers 增量，实际以启动后监控为准" };
}
async function trainingPreflight(job) {
    const checks = [];
    const datasetRoot = datasetPath(job.dataset);
    const collectionPath = path_1.default.join(collectionsDirectory(datasetRoot), `${job.collection}.json`);
    const datasetReady = fs_1.default.existsSync(datasetRoot) && fs_1.default.existsSync(collectionPath);
    checks.push({ id: "dataset", label: "训练数据", status: datasetReady ? "pass" : "fail", detail: datasetReady ? `${job.episodes.length} 个已发布 Episode 可用` : "数据集或训练选集已不存在" });
    if (datasetReady) {
        try {
            const quality = await runDatasetCatalog("quality", job.dataset);
            const selected = (quality.episodes || []).filter((episode) => job.episodes.includes(episode.episode));
            const errors = selected.reduce((sum, episode) => sum + (episode.flags || []).filter((flag) => flag.level === "error").length, 0);
            const warnings = selected.reduce((sum, episode) => sum + (episode.flags || []).filter((flag) => flag.level === "warning").length, 0);
            checks.push({ id: "dataset_quality", label: "数据质量扫描", status: errors ? "fail" : warnings ? "warning" : "pass", detail: errors ? `${errors} 个错误风险，已阻止训练` : warnings ? `${warnings} 个警告风险，请确认后继续` : "黑屏、冻结、轨迹突变和重复风险均未发现" });
        }
        catch (error) {
            checks.push({ id: "dataset_quality", label: "数据质量扫描", status: "fail", detail: error instanceof Error ? error.message : "质量扫描失败" });
        }
    }
    const python = await runPythonCheck("import lerobot,torch; print(torch.__version__)");
    checks.push({ id: "runtime", label: "LeRobot 运行环境", status: python.ok ? "pass" : "fail", detail: python.ok ? `PyTorch ${python.output}` : python.output || "无法导入 lerobot/torch" });
    const cuda = await runPythonCheck("import torch; print(torch.cuda.is_available())");
    const cudaAvailable = cuda.ok && cuda.output.split(/\s+/).pop() === "True";
    checks.push({ id: "device", label: "计算设备", status: job.device === "cpu" || cudaAvailable ? "pass" : "fail", detail: job.device === "cpu" ? "使用 CPU（适合流程验证）" : cudaAvailable ? "CUDA 可用" : "任务要求 CUDA，但当前 PyTorch 无 CUDA" });
    if (["pi0", "pi0-fast"].includes(job.policy)) {
        const dependency = await runPythonCheck("import transformers,peft; print('lerobot[pi] ready')");
        checks.push({ id: "policy_dependency", label: "Pi0 依赖", status: dependency.ok ? "pass" : "fail", detail: dependency.ok ? dependency.output : "缺少 Pi0 依赖，请安装 lerobot[pi]" });
    }
    else if (job.policy === "smolvla") {
        const dependency = await runPythonCheck("import transformers; print('SmolVLA ready')");
        checks.push({ id: "policy_dependency", label: "SmolVLA 依赖", status: dependency.ok ? "pass" : "fail", detail: dependency.ok ? dependency.output : "缺少 SmolVLA 依赖，请安装 lerobot[smolvla]" });
    }
    const resources = resourceSample();
    const memoryFreeGb = os_1.default.freemem() / 1024 ** 3;
    const estimate = estimateTrainingResources(job);
    checks.push({ id: "disk", label: "磁盘空间", status: resources.diskFreeGb >= 5 ? "pass" : resources.diskFreeGb >= 2 ? "warning" : "fail", detail: `可用 ${resources.diskFreeGb} GB，建议至少保留 5 GB` });
    checks.push({ id: "memory", label: "可用内存", status: memoryFreeGb >= estimate.systemMemoryGb ? "pass" : memoryFreeGb >= estimate.systemMemoryGb * .75 ? "warning" : "fail", detail: `可用 ${memoryFreeGb.toFixed(1)} GB · 预计需要 ${estimate.systemMemoryGb} GB` });
    const profile = await hostProfile();
    const gpu = profile.gpu;
    const gpuCapacity = Number(gpu.memoryGb || 0);
    const gpuStatus = job.device === "cpu" ? "pass" : !gpu.available ? "fail" : estimate.gpuMemoryGb > gpuCapacity ? "fail" : estimate.gpuMemoryGb > gpuCapacity * .85 ? "warning" : "pass";
    checks.push({ id: "resource_estimate", label: "训练资源估算", status: gpuStatus, detail: job.device === "cpu" ? `${estimate.systemMemoryGb} GB 系统内存需求 · ${estimate.basis}` : `预计显存 ${estimate.gpuMemoryGb} GB / 实机 ${gpuCapacity || "未检测到"} GB · ${estimate.basis}` });
    checks.push({ id: "exclusive", label: "设备占用", status: evaluationProcesses.size === 0 ? "pass" : "fail", detail: evaluationProcesses.size === 0 ? "没有评估任务占用设备" : "评估任务正在运行" });
    return { ready: !checks.some((check) => check.status === "fail"), checks, checkedAt: new Date().toISOString() };
}
function fileSha256(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto_1.default.createHash("sha256");
        const stream = fs_1.default.createReadStream(file);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(hash.digest("hex")));
    });
}
async function verifyDeploymentArtifact(model) {
    const outputsRoot = path_1.default.resolve(TRAINING_ROOT, "outputs");
    const modelFile = fs_1.default.realpathSync(model.modelPath);
    if (!modelFile.startsWith(outputsRoot + path_1.default.sep) || path_1.default.basename(modelFile) !== "model.safetensors")
        throw new Error("模型产物不在受管理的训练输出目录中");
    const artifactPath = path_1.default.dirname(modelFile);
    if (!fs_1.default.existsSync(path_1.default.join(artifactPath, "config.json")))
        throw new Error("模型目录缺少 config.json");
    const hash = await fileSha256(modelFile);
    if (hash !== model.sha256)
        throw new Error("模型 SHA-256 与登记记录不一致，已阻止部署");
    return { modelFile, artifactPath };
}
function switchDeploymentLink(targetId, artifactPath) {
    const directory = deploymentDirectory(targetId);
    fs_1.default.mkdirSync(directory, { recursive: true });
    const current = path_1.default.join(directory, "current");
    const temporary = path_1.default.join(directory, `.current.${process.pid}.${Date.now()}`);
    fs_1.default.symlinkSync(artifactPath, temporary, "dir");
    try {
        fs_1.default.renameSync(temporary, current);
    }
    catch (error) {
        try {
            fs_1.default.unlinkSync(temporary);
        }
        catch { /* already renamed */ }
        throw error;
    }
    return current;
}
async function activateDeployment(targetId, model, input) {
    if (targetId !== "local-robot")
        throw new Error("未知部署目标");
    const { artifactPath } = await verifyDeploymentArtifact(model);
    const store = readDeploymentStore();
    const target = store.targets.find((item) => item.id === targetId);
    if (!target)
        throw new Error("找不到部署目标");
    const now = new Date().toISOString();
    for (const revision of target.revisions)
        if (revision.status === "active")
            revision.status = "superseded";
    const revision = {
        id: `deploy-${Date.now().toString(36)}`, targetId, modelId: model.id, modelName: model.name, modelVersion: model.version,
        artifactPath, sha256: model.sha256, action: input.action, rollbackOf: input.rollbackOf || null, status: "active",
        deployedAt: now, deployedBy: input.actor || "本地用户", notes: input.notes,
        releaseGate: input.releaseGate || null, overrideReason: input.overrideReason || "",
    };
    switchDeploymentLink(targetId, artifactPath);
    target.revisions.unshift(revision);
    target.currentRevisionId = revision.id;
    target.updatedAt = now;
    writeDeploymentStore(store);
    const models = readRegisteredModels();
    for (const item of models)
        if (item.name === model.name && item.stage === "production") {
            item.stage = "candidate";
            item.updatedAt = now;
        }
    const deployed = models.find((item) => item.id === model.id);
    if (deployed) {
        deployed.stage = "production";
        deployed.updatedAt = now;
    }
    writeRegisteredModels(models);
    return revision;
}
function deploymentRuntimeView(runtime) {
    const stale = !runtime.lastHeartbeat || Date.now() - Date.parse(runtime.lastHeartbeat) > 30000;
    return { ...runtime, status: stale ? "offline" : runtime.status, recentLatencies: runtime.recentLatencies.slice(-100) };
}
function enrichDeploymentTarget(target, incidents) {
    const current = target.revisions.find((item) => item.id === target.currentRevisionId) || null;
    const linkPath = path_1.default.join(deploymentDirectory(target.id), "current");
    let healthy = false;
    if (current) {
        try {
            healthy = fs_1.default.realpathSync(linkPath) === fs_1.default.realpathSync(current.artifactPath);
        }
        catch {
            healthy = false;
        }
    }
    return { ...target, runtime: deploymentRuntimeView(target.runtime), current, linkPath, healthy, openIncidents: incidents.filter((item) => item.targetId === target.id && item.status === "open").length };
}
function enrichTrainingJob(job) {
    const metrics = trainingMetrics(job);
    const checkpoints = trainingCheckpoints(job);
    const latestStep = metrics[metrics.length - 1]?.step || checkpoints[0]?.step || 0;
    return { ...job, metrics, progress: Math.min(100, Math.round(latestStep / Math.max(1, job.steps) * 1000) / 10), checkpoints };
}
function readNumberFile(file) {
    try {
        const value = Number(fs_1.default.readFileSync(file, "utf-8").trim());
        return Number.isFinite(value) ? value : null;
    }
    catch {
        return null;
    }
}
function resourceSample() {
    const disk = fs_1.default.statfsSync(DATASET_ROOT);
    const gpuLoadRaw = readNumberFile("/sys/devices/platform/bus@0/17000000.gpu/load") ?? readNumberFile("/sys/devices/gpu.0/load");
    const thermalRoot = "/sys/class/thermal";
    let temperatureC = null;
    try {
        for (const entry of fs_1.default.readdirSync(thermalRoot).filter((name) => name.startsWith("thermal_zone"))) {
            const type = fs_1.default.readFileSync(path_1.default.join(thermalRoot, entry, "type"), "utf-8").trim().toLowerCase();
            if (type.includes("gpu") || type.includes("cpu")) {
                const raw = readNumberFile(path_1.default.join(thermalRoot, entry, "temp"));
                if (raw !== null)
                    temperatureC = Math.max(temperatureC || 0, raw > 1000 ? raw / 1000 : raw);
            }
        }
    }
    catch { /* thermal data unavailable */ }
    return {
        sampledAt: new Date().toISOString(),
        cpuLoadPercent: Math.min(100, Math.round(os_1.default.loadavg()[0] / Math.max(1, os_1.default.cpus().length) * 1000) / 10),
        memoryUsedGb: +((os_1.default.totalmem() - os_1.default.freemem()) / 1024 ** 3).toFixed(1),
        memoryPercent: Math.round((os_1.default.totalmem() - os_1.default.freemem()) / os_1.default.totalmem() * 1000) / 10,
        diskFreeGb: +(disk.bavail * disk.bsize / 1024 ** 3).toFixed(1),
        gpuLoadPercent: gpuLoadRaw === null ? null : Math.round((gpuLoadRaw > 100 ? gpuLoadRaw / 10 : gpuLoadRaw) * 10) / 10,
        temperatureC,
    };
}
function startTrainingJob(job) {
    if (trainingProcesses.size > 0 || evaluationProcesses.size > 0)
        throw new Error("已有训练或评估任务正在运行");
    fs_1.default.mkdirSync(path_1.default.dirname(job.outputDir), { recursive: true });
    job.state = "running";
    job.startedAt = new Date().toISOString();
    job.finishedAt = null;
    job.error = null;
    job.attempts = (job.attempts || 0) + 1;
    writeTrainingJobs(readTrainingJobs().map((item) => item.id === job.id ? job : item));
    const child = (0, child_process_1.spawn)(PYTHON_PATH, job.command, { cwd: path_1.default.join(__dirname, "../.."), env: { ...process.env, PYTHONUNBUFFERED: "1" } });
    trainingProcesses.set(job.id, child);
    let logBuffer = "";
    const consume = (chunk) => {
        logBuffer += chunk.toString("utf-8").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "\n");
        const lines = logBuffer.split(/\r?\n/);
        logBuffer = lines.pop() || "";
        if (!lines.length)
            return;
        updateTrainingJob(job.id, (current) => { current.logs.push(...lines.map((line) => line.trimEnd()).filter((line) => line && !line.includes("%|") && !line.includes("it/s]"))); current.logs = current.logs.slice(-500); });
    };
    child.stdout?.on("data", consume);
    child.stderr?.on("data", consume);
    child.on("error", (error) => {
        trainingProcesses.delete(job.id);
        updateTrainingJob(job.id, (current) => { current.state = "failed"; current.error = error.message; current.finishedAt = new Date().toISOString(); });
    });
    child.on("exit", (code, signal) => {
        trainingProcesses.delete(job.id);
        updateTrainingJob(job.id, (current) => {
            if (logBuffer.trim())
                current.logs.push(logBuffer.trim());
            current.exitCode = code;
            current.finishedAt = new Date().toISOString();
            const wasStopping = current.state === "stopping";
            current.state = code === 0 ? "completed" : wasStopping ? "cancelled" : "failed";
            if (code !== 0 && !wasStopping && !current.error)
                current.error = signal ? `训练进程被 ${signal} 终止` : `训练进程退出码 ${code}`;
        });
    });
}
function buildEvaluationCommand(job, model) {
    const cameras = {
        wrist: { type: "opencv", index_or_path: job.cameraIndices[0], width: CAMERA_WIDTH, height: CAMERA_HEIGHT, fps: CAMERA_FPS },
        front: { type: "opencv", index_or_path: job.cameraIndices[1], width: CAMERA_WIDTH, height: CAMERA_HEIGHT, fps: CAMERA_FPS },
    };
    const command = [
        "-m", "lerobot.scripts.lerobot_record",
        "--robot.type=so101_follower", `--robot.port=${job.followerPort}`, `--robot.id=${job.followerId}`,
        "--robot.disable_torque_on_disconnect=true", `--robot.cameras=${JSON.stringify(cameras)}`,
        "--teleop.type=so101_leader", `--teleop.port=${job.leaderPort}`, `--teleop.id=${job.leaderId}`,
        "--display_data=false", `--dataset.single_task=${job.task}`,
        `--policy.path=${path_1.default.dirname(model.modelPath)}`, `--policy.device=${job.device}`,
        `--dataset.repo_id=local/${job.evalDataset}`, `--dataset.root=${job.outputDatasetPath}`,
        "--dataset.push_to_hub=false", `--dataset.num_episodes=${job.numEpisodes}`,
        `--dataset.episode_time_s=${job.episodeTime}`, `--dataset.reset_time_s=${job.resetTime}`,
    ];
    if (job.attempts > 0)
        command.push("--resume=true");
    return command;
}
async function evaluationPreflight(job) {
    const checks = [];
    const model = readRegisteredModels().find((item) => item.id === job.modelId);
    const modelReady = Boolean(model && fs_1.default.existsSync(model.modelPath) && fs_1.default.existsSync(path_1.default.join(path_1.default.dirname(model.modelPath), "config.json")));
    checks.push({ id: "model", label: "模型产物", status: modelReady ? "pass" : "fail", detail: modelReady ? `${model.name} v${model.version} · ${model.stage}` : "模型文件或 config.json 不存在" });
    const trainingDatasetConflict = model?.dataset === job.evalDataset;
    const datasetExists = fs_1.default.existsSync(path_1.default.join(job.outputDatasetPath, "meta", "info.json"));
    const datasetAllowed = !trainingDatasetConflict && (!datasetExists || job.attempts > 0);
    checks.push({ id: "dataset", label: "评估数据集", status: datasetAllowed ? "pass" : "fail", detail: trainingDatasetConflict ? "评估 Dataset 不能与训练 Dataset 同名" : datasetExists && job.attempts === 0 ? "Dataset 已存在，请使用新名称" : `${job.evalDataset} 与训练数据隔离` });
    const portsReady = job.followerPort !== job.leaderPort && fs_1.default.existsSync(job.followerPort) && fs_1.default.existsSync(job.leaderPort);
    checks.push({ id: "serial", label: "机械臂串口", status: portsReady ? "pass" : "fail", detail: portsReady ? `${job.followerPort} / ${job.leaderPort}` : "Follower、Leader 串口必须存在且不能相同" });
    const now = Date.now();
    const cameraStreamsReady = job.cameraIndices[0] !== job.cameraIndices[1]
        && job.cameraIndices[0] === activeCameraIndex && job.cameraIndices[1] === activeCameraIndex2
        && now - cameraLastFrameAt < 2000 && now - camera2LastFrameAt < 2000;
    let cameraDetail = "两路摄像头必须映射正确并持续产生实时帧";
    let camerasReady = cameraStreamsReady;
    if (cameraStreamsReady && latestCameraFrame && latestCamera2Frame) {
        const [first, second] = await Promise.all([analyzeJpegFrame(latestCameraFrame), analyzeJpegFrame(latestCamera2Frame)]);
        camerasReady = Boolean(first && second && first.mean >= 5 && second.mean >= 5 && first.blackRatio < .98 && second.blackRatio < .98);
        cameraDetail = first && second
            ? `/dev/video${job.cameraIndices[0]} 亮度 ${first.mean} / /dev/video${job.cameraIndices[1]} 亮度 ${second.mean}${camerasReady ? ` · MJPG ${CAMERA_WIDTH}x${CAMERA_HEIGHT}@${CAMERA_FPS}` : " · 检测到黑屏"}`
            : "无法解析摄像头画面";
    }
    checks.push({ id: "cameras", label: "双摄像头画面", status: camerasReady ? "pass" : "fail", detail: cameraDetail });
    const runtime = await runPythonCheck("import lerobot,torch; print(torch.__version__)");
    checks.push({ id: "runtime", label: "推理环境", status: runtime.ok ? "pass" : "fail", detail: runtime.ok ? `PyTorch ${runtime.output}` : runtime.output || "无法导入 lerobot/torch" });
    if (job.device === "cuda") {
        const cuda = await runPythonCheck("import torch; print(torch.cuda.is_available())");
        const available = cuda.ok && cuda.output.split(/\s+/).pop() === "True";
        checks.push({ id: "device", label: "推理设备", status: available ? "pass" : "fail", detail: available ? "CUDA 可用" : "任务要求 CUDA，但当前 PyTorch 无 CUDA" });
    }
    else {
        checks.push({ id: "device", label: "推理设备", status: "warning", detail: "使用 CPU 推理，动作频率可能不足" });
    }
    const idle = evaluationProcesses.size === 0 && trainingProcesses.size === 0 && !bridge?.isRunning() && !recordingIsActive();
    checks.push({ id: "exclusive", label: "设备独占", status: idle ? "pass" : "fail", detail: idle ? "遥操作、录制和训练均已停止" : "请先停止遥操作、录制、训练或其他评估任务" });
    const resources = resourceSample();
    checks.push({ id: "disk", label: "磁盘空间", status: resources.diskFreeGb >= 2 ? "pass" : "fail", detail: `可用 ${resources.diskFreeGb} GB` });
    return { ready: !checks.some((check) => check.status === "fail"), checks, checkedAt: new Date().toISOString() };
}
function restoreCameraStreams(indices) {
    setTimeout(() => {
        if (evaluationProcesses.size > 0 || !ENABLE_CAMERA)
            return;
        startCamera(indices[0]);
        startCamera2(indices[1]);
    }, 1000).unref();
}
async function startEvaluationJob(job) {
    if (evaluationProcesses.size > 0 || trainingProcesses.size > 0)
        throw new Error("已有训练或评估任务正在运行");
    const model = readRegisteredModels().find((item) => item.id === job.modelId);
    if (!model)
        throw new Error("已登记模型不存在");
    job.command = buildEvaluationCommand(job, model);
    job.state = "running";
    job.startedAt = new Date().toISOString();
    job.finishedAt = null;
    job.error = null;
    job.attempts += 1;
    writeEvaluationJobs(readEvaluationJobs().map((item) => item.id === job.id ? job : item));
    cameraBridge?.stop();
    cameraBridge2?.stop();
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const child = (0, child_process_1.spawn)(PYTHON_PATH, job.command, { cwd: path_1.default.join(__dirname, "../.."), env: { ...process.env, PYTHONUNBUFFERED: "1" } });
    evaluationProcesses.set(job.id, child);
    let logBuffer = "";
    const consume = (chunk) => {
        logBuffer += chunk.toString("utf-8").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "\n");
        const lines = logBuffer.split(/\r?\n/);
        logBuffer = lines.pop() || "";
        if (lines.length)
            updateEvaluationJob(job.id, (current) => { current.logs.push(...lines.map((line) => line.trimEnd()).filter(Boolean)); current.logs = current.logs.slice(-500); });
    };
    child.stdout?.on("data", consume);
    child.stderr?.on("data", consume);
    child.on("error", (error) => {
        evaluationProcesses.delete(job.id);
        restoreCameraStreams(job.cameraIndices);
        updateEvaluationJob(job.id, (current) => { current.state = "failed"; current.error = error.message; current.finishedAt = new Date().toISOString(); });
    });
    child.on("exit", (code, signal) => {
        evaluationProcesses.delete(job.id);
        restoreCameraStreams(job.cameraIndices);
        updateEvaluationJob(job.id, (current) => {
            if (logBuffer.trim())
                current.logs.push(logBuffer.trim());
            current.exitCode = code;
            current.finishedAt = new Date().toISOString();
            const wasStopping = current.state === "stopping";
            current.state = code === 0 ? "completed" : wasStopping ? "cancelled" : "failed";
            if (code !== 0 && !wasStopping && !current.error)
                current.error = signal ? `评估进程被 ${signal} 终止` : `评估进程退出码 ${code}`;
        });
    });
}
function hostProfile() {
    const disk = fs_1.default.statfsSync(DATASET_ROOT);
    const base = {
        cpu: { model: os_1.default.cpus()[0]?.model || "Unknown", cores: os_1.default.cpus().length, load: os_1.default.loadavg()[0] },
        memory: { totalGb: +(os_1.default.totalmem() / 1024 ** 3).toFixed(1), freeGb: +(os_1.default.freemem() / 1024 ** 3).toFixed(1) },
        disk: { totalGb: +(disk.blocks * disk.bsize / 1024 ** 3).toFixed(1), freeGb: +(disk.bavail * disk.bsize / 1024 ** 3).toFixed(1) },
        platform: `${os_1.default.platform()} ${os_1.default.arch()}`,
    };
    const script = "import json,torch; c=torch.cuda.is_available(); p=torch.cuda.get_device_properties(0) if c else None; print(json.dumps({'available':c,'name':torch.cuda.get_device_name(0) if c else None,'memoryGb':round(p.total_memory/1024**3,1) if p else None,'torch':torch.__version__}))";
    return new Promise((resolve) => (0, child_process_1.execFile)(PYTHON_PATH, ["-c", script], { timeout: 15000 }, (error, stdout) => {
        let gpu = { available: false, name: null, memoryGb: null };
        if (!error) {
            try {
                gpu = JSON.parse(stdout);
            }
            catch { /* keep fallback */ }
        }
        if (!gpu.name) {
            try {
                const name = (0, child_process_1.execSync)("nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null", { encoding: "utf-8" }).trim().split("\n")[0];
                if (name)
                    gpu = { ...gpu, name, hardwareDetected: true, unifiedMemory: name.toLowerCase().includes("nvgpu") };
            }
            catch { /* no NVIDIA hardware */ }
        }
        else {
            gpu.hardwareDetected = true;
        }
        const gpuMemory = Number(gpu.memoryGb || 0);
        const recommendation = gpu.available
            ? { device: "cuda", cameraResolution: gpuMemory >= 12 ? "1280x720" : "640x360", actBatchSize: gpuMemory >= 12 ? 64 : gpuMemory >= 8 ? 28 : 8 }
            : { device: "cpu", cameraResolution: "640x360", actBatchSize: 4 };
        resolve({ ...base, gpu, recommendation, checkedAt: new Date().toISOString() });
    }));
}
function cleanShortText(value, maxLength) {
    return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}
function cleanStringList(value, maxItems, maxLength) {
    const result = [];
    if (!Array.isArray(value))
        return result;
    for (const item of value) {
        if (typeof item !== "string")
            continue;
        const cleaned = item.trim();
        if (cleaned && cleaned.length <= maxLength && !result.includes(cleaned))
            result.push(cleaned);
        if (result.length >= maxItems)
            break;
    }
    return result;
}
function datasetEpisodeNumbers(root) {
    const infoPath = path_1.default.join(root, "meta", "info.json");
    if (fs_1.default.existsSync(infoPath)) {
        const info = JSON.parse(fs_1.default.readFileSync(infoPath, "utf-8"));
        const total = Math.max(0, Number(info.total_episodes || 0));
        return Array.from({ length: total }, (_, episode) => episode);
    }
    return fs_1.default.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^episode_\d+$/.test(entry.name))
        .map((entry) => Number(entry.name.slice("episode_".length)))
        .filter((episode) => Number.isInteger(episode) && episode >= 0)
        .sort((a, b) => a - b);
}
function datasetSourceModifiedAt(root) {
    const infoPath = path_1.default.join(root, "meta", "info.json");
    return fs_1.default.statSync(fs_1.default.existsSync(infoPath) ? infoPath : root).mtime.toISOString();
}
function ensureEpisodeExists(root, episode) {
    if (!datasetEpisodeNumbers(root).includes(episode))
        throw new Error(`找不到 Episode ${episode}`);
}
function buildReview(body, previous) {
    const status = body.status;
    if (!["unreviewed", "approved", "rejected"].includes(String(status)))
        throw new Error("审核状态无效");
    const now = new Date().toISOString();
    return {
        status: status,
        notes: cleanShortText(body.notes, 2000),
        tags: cleanStringList(body.tags, 20, 40),
        assignee: cleanShortText(body.assignee, 80),
        reviewer: cleanShortText(body.reviewer, 80),
        qualityFlags: cleanStringList(body.qualityFlags, 20, 60),
        createdAt: previous?.createdAt || now,
        updatedAt: now,
    };
}
function isCompleteJointPayload(value) {
    if (typeof value !== "object" || value === null)
        return false;
    const payload = value;
    if (Object.keys(payload).length !== RECORDER_JOINT_NAMES.length)
        return false;
    return RECORDER_JOINT_NAMES.every((name) => typeof payload[name] === "number" && Number.isFinite(payload[name]));
}
function hasCompleteCaptureJoints(message) {
    return isCompleteJointPayload(message.leader) && isCompleteJointPayload(message.follower);
}
app.get("/api/recording/status", (req, res) => {
    res.json({ ok: true, ...recordingStatus, root: DATASET_ROOT });
});
app.get("/api/playback/status", (_req, res) => res.json({ ok: true, ...playbackStatus }));
app.post("/api/playback/start", async (req, res) => {
    if (!bridge?.isRunning() || activeControlSource !== "web" || stopping)
        return res.status(409).json({ ok: false, error: "当前不是网页控制模式" });
    if (recordingIsActive() || playbackIsActive() || evaluationProcesses.size > 0)
        return res.status(409).json({ ok: false, error: "当前机械臂正被其他任务占用" });
    const dataset = cleanDatasetName(req.body?.dataset);
    const episode = Number(req.body?.episode);
    const speed = Number(req.body?.speed ?? 1);
    if (!dataset || !Number.isInteger(episode) || episode < 0 || !Number.isFinite(speed) || speed < 0.25 || speed > 2)
        return res.status(400).json({ ok: false, error: "数据集、片段或播放速度无效" });
    const root = datasetPath(dataset);
    const episodeDir = path_1.default.join(root, `episode_${String(episode).padStart(4, "0")}`);
    const rosbag = fs_1.default.existsSync(episodeDir) && fs_1.default.readdirSync(episodeDir).some((name) => name.endsWith(".mcap"));
    if (!rosbag && !fs_1.default.existsSync(path_1.default.join(root, "meta", "info.json")))
        return res.status(404).json({ ok: false, error: "找不到数据集" });
    let fps = 0;
    if (!rosbag) {
        try {
            fps = Number(JSON.parse(fs_1.default.readFileSync(path_1.default.join(root, "meta", "info.json"), "utf8")).fps);
        }
        catch { /* child reports the detailed error */ }
        if (!Number.isFinite(fps) || fps <= 0)
            return res.status(400).json({ ok: false, error: "数据集 FPS 无效" });
    }
    const started = rosbag
        ? new robotBridge_1.RobotBridge(ROSBAG_PLAYBACK_SCRIPT, ["--bag-dir", episodeDir, "--speed", String(speed)], ROS_PYTHON_PATH)
        : new robotBridge_1.RobotBridge(PLAYBACK_SCRIPT, ["--dataset-root", root, "--episode", String(episode), "--fps", String(fps), "--speed", String(speed)], PYTHON_PATH);
    playback = started;
    playbackStatus = { state: "preparing", dataset, episode, frame: 0, frames: 0, fps, speed, error: null };
    started.on("message", (msg) => {
        if (playback !== started)
            return;
        if (msg.type === "playback_ready")
            playbackStatus = { ...playbackStatus, state: "playing", frames: Number(msg.frames) || 0 };
        if (msg.type === "playback_action" && msg.joints && isCompleteJointPayload(msg.joints)) {
            bridge?.send({ type: "action", joints: msg.joints, seq: Date.now() });
            playbackStatus = { ...playbackStatus, frame: Number(msg.frame) || 0, frames: Number(msg.frames) || playbackStatus.frames };
        }
        if (msg.type === "playback_done") {
            playbackStatus = { ...playbackStatus, state: "idle", frame: playbackStatus.frames };
            publishPlaybackStatus();
        }
        if (msg.type === "playback_error") {
            playbackStatus = { ...playbackStatus, state: "error", error: String(msg.error || "回放失败") };
            publishPlaybackStatus();
        }
        if (msg.type !== "playback_action")
            publishPlaybackStatus();
    });
    started.on("exit", (code, errorLine) => {
        if (playback !== started)
            return;
        playback = null;
        if (playbackStatus.state === "stopping")
            playbackStatus = { ...playbackStatus, state: "idle", error: null };
        else if (playbackStatus.state === "preparing" || playbackStatus.state === "playing")
            playbackStatus = { ...playbackStatus, state: code === 0 ? "idle" : "error", error: code === 0 ? null : errorLine || "回放进程异常退出" };
        publishPlaybackStatus();
    });
    started.on("error", (error) => { playbackStatus = { ...playbackStatus, state: "error", error: error.message }; publishPlaybackStatus(); });
    started.start();
    publishPlaybackStatus();
    res.json({ ok: true, ...playbackStatus });
});
app.post("/api/playback/stop", (_req, res) => {
    if (!stopPlayback())
        return res.json({ ok: true, ...playbackStatus });
    res.json({ ok: true, ...playbackStatus });
});
app.post("/api/logs/latency", (req, res) => {
    const fields = ["controlLatencyMs", "cameraLatencyMs", "camera2LatencyMs", "controlFps", "cameraFps", "camera2Fps"];
    const metrics = {};
    for (const field of fields) {
        const value = req.body?.[field];
        if (value === null || value === undefined) {
            metrics[field] = null;
        }
        else if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 600000) {
            metrics[field] = Math.round(value * 10) / 10;
        }
        else {
            res.status(400).json({ ok: false, error: `${field} 必须是有效的非负数或 null` });
            return;
        }
    }
    persistControlLatency(metrics);
    res.status(202).json({ ok: true });
});
app.get("/api/logs", (_req, res) => {
    try {
        fs_1.default.mkdirSync(RUNTIME_LOG_ROOT, { recursive: true });
        const files = fs_1.default.readdirSync(RUNTIME_LOG_ROOT)
            .filter((name) => /^\d{4}-\d{2}-\d{2}(?:_\d{2}-\d{2}-\d{2}_\d+)?\.jsonl$/.test(name))
            .map((name) => {
            const file = path_1.default.join(RUNTIME_LOG_ROOT, name);
            const content = fs_1.default.readFileSync(file, "utf-8");
            const id = name.slice(0, -".jsonl".length);
            const firstEntry = content.split("\n").find(Boolean);
            let startedAt = fs_1.default.statSync(file).birthtime.toISOString();
            try {
                const parsed = firstEntry ? JSON.parse(firstEntry) : null;
                if (typeof parsed?.timestamp === "string")
                    startedAt = parsed.timestamp;
            }
            catch { /* retain filesystem timestamp for legacy files */ }
            return {
                id,
                date: name.slice(0, 10),
                startedAt,
                current: id === RUNTIME_LOG_SESSION_ID,
                legacy: /^\d{4}-\d{2}-\d{2}$/.test(id),
                lines: content.split("\n").filter(Boolean).length,
                bytes: fs_1.default.statSync(file).size,
            };
        })
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        res.json({ ok: true, root: RUNTIME_LOG_ROOT, currentSession: RUNTIME_LOG_SESSION_ID, files });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.get("/api/logs/:session", (req, res) => {
    const session = String(req.params.session || "");
    if (!/^\d{4}-\d{2}-\d{2}(?:_\d{2}-\d{2}-\d{2}_\d+)?$/.test(session)) {
        res.status(400).json({ ok: false, error: "日志会话无效" });
        return;
    }
    const file = path_1.default.join(RUNTIME_LOG_ROOT, `${session}.jsonl`);
    if (!fs_1.default.existsSync(file)) {
        res.status(404).json({ ok: false, error: "该日期没有日志" });
        return;
    }
    try {
        const entries = fs_1.default.readFileSync(file, "utf-8").split("\n").filter(Boolean).flatMap((line) => {
            try {
                return [JSON.parse(line)];
            }
            catch {
                return [];
            }
        }).reverse();
        res.json({ ok: true, session, entries });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.get("/api/datasets", async (req, res) => {
    try {
        res.json({ ok: true, ...await runDatasetCatalog("list", undefined, req.query.refresh === "1") });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.delete("/api/datasets/:dataset", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    if (!dataset) {
        res.status(400).json({ ok: false, error: "数据集名称无效" });
        return;
    }
    if (recordingStatus.dataset === dataset && recordingStatus.state !== "idle" && recordingStatus.state !== "error") {
        res.status(409).json({ ok: false, error: "该数据集正在录制，请先停止录制" });
        return;
    }
    try {
        const source = fs_1.default.realpathSync(datasetPath(dataset));
        if (path_1.default.dirname(source) !== fs_1.default.realpathSync(DATASET_ROOT))
            throw new Error("数据集路径无效");
        fs_1.default.mkdirSync(DATASET_TRASH_ROOT, { recursive: true });
        const suffix = new Date().toISOString().replace(/[:.]/g, "-");
        const destination = path_1.default.join(DATASET_TRASH_ROOT, `${dataset}-${suffix}`);
        fs_1.default.renameSync(source, destination);
        clearDatasetCatalogCache(dataset);
        persistRuntimeLog("system", "warn", `数据集 ${dataset} 已移入回收目录: ${destination}`);
        res.json({ ok: true, dataset, recoverable: true, trashPath: destination });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.status(message.includes("ENOENT") ? 404 : 400).json({ ok: false, error: message });
    }
});
app.delete("/api/datasets/:dataset/episodes/:episode", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    const episode = Number(req.params.episode);
    if (!dataset || !Number.isInteger(episode) || episode < 0) {
        res.status(400).json({ ok: false, error: "数据集或片段无效" });
        return;
    }
    if (recordingIsActive() || playbackIsActive())
        return res.status(409).json({ ok: false, error: "录制或回放正在运行，请先停止" });
    const root = datasetPath(dataset);
    const episodeName = `episode_${String(episode).padStart(4, "0")}`;
    try {
        const source = fs_1.default.realpathSync(path_1.default.join(root, episodeName));
        if (path_1.default.dirname(source) !== fs_1.default.realpathSync(root))
            throw new Error("片段路径无效");
        fs_1.default.mkdirSync(DATASET_TRASH_ROOT, { recursive: true });
        const suffix = new Date().toISOString().replace(/[:.]/g, "-");
        const destination = path_1.default.join(DATASET_TRASH_ROOT, `${dataset}-${episodeName}-${suffix}`);
        fs_1.default.renameSync(source, destination);
        const sidecar = path_1.default.join(root, `${episodeName}.json`);
        if (fs_1.default.existsSync(sidecar))
            fs_1.default.renameSync(sidecar, `${destination}.json`);
        clearDatasetCatalogCache(dataset);
        appendAudit(root, { action: "episode.delete", actor: cleanShortText(req.body?.actor, 80) || "本地用户", dataset, episodes: [episode] });
        res.json({ ok: true, dataset, episode, recoverable: true, trashPath: destination });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.status(message.includes("ENOENT") ? 404 : 400).json({ ok: false, error: message });
    }
});
app.get("/api/datasets/:dataset", async (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    if (!dataset) {
        res.status(400).json({ ok: false, error: "无效的数据集名称" });
        return;
    }
    try {
        const detail = await runDatasetCatalog("detail", dataset, req.query.refresh === "1");
        const episodes = Array.isArray(detail.episodes) ? detail.episodes.map((episode) => {
            const item = episode;
            const ranges = item.videoRanges && typeof item.videoRanges === "object" ? item.videoRanges : {};
            const videos = item.videos && typeof item.videos === "object" ? Object.fromEntries(Object.entries(item.videos).map(([key, relative]) => [
                key,
                `/api/datasets/${encodeURIComponent(dataset)}/video?file=${Buffer.from(relative).toString("base64url")}${Number.isFinite(ranges[key]?.start) && Number.isFinite(ranges[key]?.end) ? `#t=${Number(ranges[key].start)},${Number(ranges[key].end)}` : ""}`,
            ])) : {};
            return { ...item, videos };
        }) : [];
        res.json({ ok: true, ...detail, episodes });
    }
    catch (error) {
        res.status(404).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.get("/api/datasets/:dataset/quality", async (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    if (!dataset) {
        res.status(400).json({ ok: false, error: "无效的数据集名称" });
        return;
    }
    try {
        res.json({ ok: true, ...(await runDatasetCatalog("quality", dataset)) });
    }
    catch (error) {
        res.status(404).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.get("/api/datasets/:dataset/video", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    const token = typeof req.query.file === "string" ? req.query.file : "";
    if (!dataset || !token) {
        res.status(400).json({ ok: false, error: "视频参数无效" });
        return;
    }
    try {
        const root = fs_1.default.realpathSync(datasetPath(dataset));
        const relative = Buffer.from(token, "base64url").toString("utf-8");
        const requested = fs_1.default.realpathSync(path_1.default.resolve(root, relative));
        if (!requested.startsWith(root + path_1.default.sep) || path_1.default.extname(requested).toLowerCase() !== ".mp4") {
            throw new Error("视频路径无效");
        }
        // Explicitly preserve browser video seeking semantics. This is important
        // for local review: browsers issue byte-range requests before rendering
        // the first frame and may request the same range repeatedly while scrubbing.
        sendVideoFile(requested, req, res);
    }
    catch (error) {
        res.status(404).json({ ok: false, error: error instanceof Error ? error.message : "找不到视频" });
    }
});
function sendVideoFile(file, req, res) {
    const stat = fs_1.default.statSync(file);
    const size = stat.size;
    const range = req.headers.range;
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.type("video/mp4");
    if (!range) {
        res.setHeader("Content-Length", size);
        fs_1.default.createReadStream(file).pipe(res);
        return;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
        res.status(416).setHeader("Content-Range", `bytes */${size}`).end();
        return;
    }
    let start;
    let end;
    if (!match[1]) {
        const suffixLength = Number(match[2]);
        if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
            res.status(416).setHeader("Content-Range", `bytes */${size}`).end();
            return;
        }
        start = Math.max(0, size - suffixLength);
        end = size - 1;
    }
    else {
        start = Number(match[1]);
        end = match[2] ? Number(match[2]) : size - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) {
        res.status(416).setHeader("Content-Range", `bytes */${size}`).end();
        return;
    }
    const boundedEnd = Math.min(end, size - 1);
    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${boundedEnd}/${size}`);
    res.setHeader("Content-Length", boundedEnd - start + 1);
    fs_1.default.createReadStream(file, { start, end: boundedEnd }).pipe(res);
}
// ===================== LeRobot Studio（数据模块内嵌查看器） =====================
const STUDIO_CONTENT_TYPES = {
    ".json": "application/json",
    ".parquet": "application/octet-stream",
    ".mp4": "video/mp4",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".txt": "text/plain",
    ".csv": "text/csv",
};
const studioRosbagPreview = new studioRosbag_1.StudioRosbagPreview(PYTHON_PATH, path_1.default.join(BRIDGE_DIR, "rosbag_studio_preview.py"));
// 返回数据集的文件清单，供 LeRobot Studio 按需流式加载（视频走 HTTP Range，无需整包下载）。
app.get("/api/datasets/:dataset/studio-manifest", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    if (!dataset) {
        res.status(400).json({ ok: false, error: "无效的数据集名称" });
        return;
    }
    const root = datasetPath(dataset);
    if (!fs_1.default.existsSync(root)) {
        res.status(404).json({ ok: false, error: "找不到数据集" });
        return;
    }
    try {
        let viewRoot = fs_1.default.realpathSync(root);
        let previewVersion = "";
        let previewIssues = [];
        // Raw rosbag mode: list the original .mcap files so Studio can decode
        // them natively via RosbagDataSource - no Python conversion, no 25G cache.
        if (req.query.raw === "1" && !fs_1.default.existsSync(path_1.default.join(root, "meta/info.json")) && studioRosbagPreview.isBag(root)) {
            const rawFiles = [];
            const walkRaw = (dir, prefix) => {
                for (const entry of fs_1.default.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
                    if (entry.name.startsWith("."))
                        continue;
                    const abs = path_1.default.join(dir, entry.name);
                    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                    if (entry.isDirectory())
                        walkRaw(abs, rel);
                    else if (entry.isFile() && /\.(mcap|db3|yaml)$/i.test(entry.name)) {
                        rawFiles.push({
                            logicalPath: rel,
                            url: `/studio-files/${encodeURIComponent(dataset)}/${rel.split("/").map(encodeURIComponent).join("/")}`,
                            sizeBytes: fs_1.default.statSync(abs).size,
                            contentType: "application/octet-stream",
                        });
                    }
                }
            };
            walkRaw(root, "");
            res.json({ ok: true, name: dataset, sourceFormat: "rosbag2", raw: true, files: rawFiles });
            return;
        }
        if (!fs_1.default.existsSync(path_1.default.join(root, "meta/info.json")) && studioRosbagPreview.isBag(root)) {
            if (recordingStatus.dataset === dataset && ["preparing", "recording", "saving"].includes(recordingStatus.state)) {
                res.status(409).json({ ok: false, error: "请结束当前录制后再打开 ROS bag 预览" });
                return;
            }
            const preview = studioRosbagPreview.ensure(viewRoot, req.query.retry === "1");
            if (preview.state === "error") {
                res.status(422).json({ ok: false, error: preview.message });
                return;
            }
            if (preview.state !== "ready" || !preview.root) {
                res.status(202).setHeader("Retry-After", "1");
                res.json({ ok: true, status: "preparing", sourceFormat: "rosbag2", message: preview.message });
                return;
            }
            viewRoot = preview.root;
            previewVersion = preview.fingerprint;
            previewIssues = preview.issues ?? [];
        }
        const files = [];
        const walk = (dir, prefix) => {
            for (const entry of fs_1.default.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
                // 跳过 .lerobot-web / .clips 等平台内部目录
                if (entry.name.startsWith("."))
                    continue;
                const abs = path_1.default.join(dir, entry.name);
                const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    walk(abs, rel);
                }
                else if (entry.isFile()) {
                    const size = fs_1.default.statSync(abs).size;
                    const ext = path_1.default.extname(entry.name).toLowerCase();
                    files.push({
                        logicalPath: rel,
                        url: `/studio-files/${encodeURIComponent(dataset)}/${rel.split("/").map(encodeURIComponent).join("/")}${previewVersion ? `?preview=${previewVersion}` : ""}`,
                        sizeBytes: size,
                        ...(STUDIO_CONTENT_TYPES[ext] ? { contentType: STUDIO_CONTENT_TYPES[ext] } : {}),
                    });
                }
            }
        };
        walk(viewRoot, "");
        res.json({
            ok: true, name: dataset,
            ...(previewVersion ? { sourceFormat: "rosbag2", previewOnly: true } : {}),
            files,
            // 无法生成预览或存在数据质量问题的 Episode，供页面提示。
            ...(previewIssues.length ? { issues: previewIssues } : {}),
        });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : "读取数据集失败" });
    }
});
// Studio 按清单逐文件拉取数据集内容。sendFile 自带 HTTP Range 支持，
// 浏览器可直接流式播放视频，与 /api/datasets/:dataset/video 语义一致。
app.get("/studio-files/:dataset/*splat", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    const rawSplat = req.params.splat;
    const splat = Array.isArray(rawSplat) ? rawSplat.join("/") : (rawSplat ?? "");
    if (!dataset || !splat) {
        res.status(400).json({ ok: false, error: "文件路径无效" });
        return;
    }
    // 清单不包含点前缀路径，这里同样拒绝，避免直接访问平台内部数据
    if (splat.split("/").some((segment) => segment.startsWith("."))) {
        res.status(404).json({ ok: false, error: "找不到文件" });
        return;
    }
    try {
        const datasetRoot = fs_1.default.realpathSync(datasetPath(dataset));
        const root = typeof req.query.preview === "string"
            ? studioRosbagPreview.cachedRoot(datasetRoot, req.query.preview)
            : datasetRoot;
        const requested = fs_1.default.realpathSync(path_1.default.resolve(root, splat));
        if (!requested.startsWith(root + path_1.default.sep))
            throw new Error("文件路径越界");
        res.setHeader("Cache-Control", "private, max-age=3600");
        res.sendFile(requested, { dotfiles: "allow" }, (error) => {
            if (!error || res.headersSent)
                return;
            res.status(404).json({ ok: false, error: "找不到文件" });
        });
    }
    catch {
        res.status(404).json({ ok: false, error: "找不到文件" });
    }
});
// ---------------------------------------------------------------------------
// Studio 导出回传：把清洗结果直接写进平台数据目录，免掉浏览器落盘再上传。
// 前端 RemoteExportAdapter 先建会话，再按分片 PUT 写入 .lerobot-web 下的暂存
// 目录（点前缀，天然被数据清单忽略），最后 commit 校验元数据并 rename 成正式
// 数据集。未提交的会话按 TTL 清理，服务重启遗留的目录同样会被回收。
// ---------------------------------------------------------------------------
const STUDIO_EXPORT_ROOT = path_1.default.join(DATASET_ROOT, ".lerobot-web", "studio-export");
const STUDIO_EXPORT_TTL_MS = 6 * 60 * 60 * 1000;
const STUDIO_EXPORT_CHUNK_BYTES = 8 * 1024 * 1024;
const STUDIO_EXPORT_MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const STUDIO_EXPORT_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024;
const STUDIO_EXPORT_MAX_TOTAL_BYTES = 48 * 1024 * 1024 * 1024;
const STUDIO_EXPORT_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
const STUDIO_EXPORT_ALLOWED_EXTENSIONS = new Set([
    ".json", ".jsonl", ".parquet", ".mp4", ".png", ".jpg", ".jpeg", ".webp", ".txt", ".csv",
]);
const studioExportSessions = new Map();
function studioExportSessionRoot(id) {
    return path_1.default.join(STUDIO_EXPORT_ROOT, id);
}
function studioExportFilesRoot(id) {
    return path_1.default.join(studioExportSessionRoot(id), "files");
}
function studioExportTotalBytes(session) {
    let total = 0;
    for (const size of session.files.values())
        total += size;
    return total;
}
function cleanStudioExportSessionId(value) {
    return typeof value === "string" && /^ses-[0-9a-z]+-[0-9a-f]{12}$/.test(value) ? value : null;
}
/** 导出产物相对路径：必须至少两级、禁止绝对路径 / .. / 点前缀段，扩展名在白名单内。 */
function cleanStudioExportPath(value) {
    if (typeof value !== "string")
        return null;
    const raw = value.trim().replace(/\\/g, "/");
    if (!raw || raw.length > 400 || raw.startsWith("/"))
        return null;
    const segments = raw.split("/");
    if (segments.length < 2 || segments.length > 6)
        return null;
    for (const segment of segments) {
        if (segment === "." || segment === ".." || segment.startsWith("."))
            return null;
        if (!/^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,127}$/u.test(segment))
            return null;
    }
    if (!STUDIO_EXPORT_ALLOWED_EXTENSIONS.has(path_1.default.extname(segments[segments.length - 1]).toLowerCase()))
        return null;
    return segments.join("/");
}
function freeDiskBytes() {
    try {
        const stat = fs_1.default.statfsSync(DATASET_ROOT);
        return Number(stat.bavail) * Number(stat.bsize);
    }
    catch {
        return null;
    }
}
function dropStudioExportSession(id) {
    studioExportSessions.delete(id);
    try {
        fs_1.default.rmSync(studioExportSessionRoot(id), { recursive: true, force: true });
    }
    catch { /* 暂存目录可能已不存在 */ }
}
function sweepStudioExportSessions() {
    const now = Date.now();
    for (const [id, session] of [...studioExportSessions]) {
        if (now - session.touchedAt <= STUDIO_EXPORT_TTL_MS)
            continue;
        dropStudioExportSession(id);
    }
    try {
        for (const entry of fs_1.default.readdirSync(STUDIO_EXPORT_ROOT, { withFileTypes: true })) {
            if (!entry.isDirectory() || studioExportSessions.has(entry.name))
                continue;
            const abs = path_1.default.join(STUDIO_EXPORT_ROOT, entry.name);
            if (now - fs_1.default.statSync(abs).mtimeMs > STUDIO_EXPORT_TTL_MS)
                dropStudioExportSession(entry.name);
        }
    }
    catch { /* 尚未创建过暂存目录 */ }
}
setInterval(sweepStudioExportSessions, 10 * 60 * 1000).unref();
/** 把请求体流式写入 target 的 offset 处，避免大视频整体进内存。 */
function writeStudioExportChunk(target, offset, req, limit) {
    return new Promise((resolve, reject) => {
        const out = fs_1.default.createWriteStream(target, offset > 0 ? { flags: "r+", start: offset } : { flags: "w" });
        let received = 0;
        let settled = false;
        const fail = (error) => {
            if (settled)
                return;
            settled = true;
            out.destroy();
            req.destroy();
            reject(error);
        };
        out.on("error", (error) => fail(error instanceof Error ? error : new Error("写入暂存文件失败")));
        req.on("error", (error) => fail(error instanceof Error ? error : new Error("上传中断")));
        req.on("data", (chunk) => {
            received += chunk.length;
            if (received > limit)
                fail(new Error(`分片超过 ${Math.floor(limit / (1024 * 1024))}MB 限制`));
        });
        out.on("finish", () => {
            if (settled)
                return;
            settled = true;
            resolve(offset + received);
        });
        req.pipe(out);
    });
}
app.post("/api/studio-export/sessions", (req, res) => {
    const source = cleanDatasetName(req.body?.source);
    const target = cleanDatasetName(req.body?.target);
    const overwrite = req.body?.overwrite === true;
    if (!source || !target) {
        res.status(400).json({ ok: false, error: "数据集名称无效（仅支持字母、数字、点、下划线和中划线）" });
        return;
    }
    if (target === source) {
        res.status(400).json({ ok: false, error: "目标数据集不能与源数据集同名（清洗结果会另存为新数据集）" });
        return;
    }
    if (!fs_1.default.existsSync(datasetPath(source))) {
        res.status(404).json({ ok: false, error: `找不到源数据集: ${source}` });
        return;
    }
    if (fs_1.default.existsSync(datasetPath(target)) && !overwrite) {
        res.status(409).json({ ok: false, error: `目标数据集已存在: ${target}，请换一个名称` });
        return;
    }
    if (recordingIsActive() || playbackIsActive()) {
        res.status(409).json({ ok: false, error: "录制或回放正在运行，请先停止" });
        return;
    }
    sweepStudioExportSessions();
    const free = freeDiskBytes();
    if (free !== null && free < STUDIO_EXPORT_MIN_FREE_BYTES) {
        res.status(507).json({ ok: false, error: `磁盘剩余空间不足（${Math.floor(free / (1024 * 1024))}MB）` });
        return;
    }
    const id = `ses-${Date.now().toString(36)}-${crypto_1.default.randomBytes(6).toString("hex")}`;
    try {
        fs_1.default.mkdirSync(studioExportFilesRoot(id), { recursive: true });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : "创建暂存目录失败" });
        return;
    }
    studioExportSessions.set(id, {
        id,
        source,
        target,
        actor: cleanShortText(req.body?.actor, 80) || "本地用户",
        overwrite,
        createdAt: Date.now(),
        touchedAt: Date.now(),
        files: new Map(),
    });
    res.status(201).json({ ok: true, sessionId: id, target, chunkSizeBytes: STUDIO_EXPORT_CHUNK_BYTES });
});
app.put("/api/studio-export/sessions/:id/file", async (req, res) => {
    const id = cleanStudioExportSessionId(req.params.id);
    const session = id ? studioExportSessions.get(id) : null;
    if (!session) {
        res.status(404).json({ ok: false, error: "导出会话已过期，请重新导出" });
        return;
    }
    const relative = cleanStudioExportPath(req.query.path);
    const offset = Number(req.query.offset);
    if (!relative || !Number.isInteger(offset) || offset < 0) {
        res.status(400).json({ ok: false, error: "导出路径或偏移无效" });
        return;
    }
    const written = session.files.get(relative) ?? 0;
    if (offset !== written) {
        res.status(409).json({ ok: false, error: `偏移不连续: ${relative} 期望 ${written}，实际 ${offset}` });
        return;
    }
    const declared = Number(req.headers["x-file-size"]);
    if (offset === 0 && Number.isFinite(declared) && declared > STUDIO_EXPORT_MAX_FILE_BYTES) {
        res.status(413).json({ ok: false, error: `单个文件超过 ${Math.floor(STUDIO_EXPORT_MAX_FILE_BYTES / (1024 * 1024 * 1024))}GB 限制` });
        return;
    }
    if (written > STUDIO_EXPORT_MAX_FILE_BYTES) {
        res.status(413).json({ ok: false, error: `单个文件超过 ${Math.floor(STUDIO_EXPORT_MAX_FILE_BYTES / (1024 * 1024 * 1024))}GB 限制` });
        return;
    }
    const filesRoot = studioExportFilesRoot(session.id);
    const absolute = path_1.default.resolve(filesRoot, relative);
    if (!absolute.startsWith(filesRoot + path_1.default.sep)) {
        res.status(400).json({ ok: false, error: "导出路径越界" });
        return;
    }
    try {
        fs_1.default.mkdirSync(path_1.default.dirname(absolute), { recursive: true });
        const finalSize = await writeStudioExportChunk(absolute, offset, req, STUDIO_EXPORT_MAX_CHUNK_BYTES);
        session.files.set(relative, finalSize);
        session.touchedAt = Date.now();
        const total = studioExportTotalBytes(session);
        if (total > STUDIO_EXPORT_MAX_TOTAL_BYTES) {
            dropStudioExportSession(session.id);
            res.status(507).json({ ok: false, error: `导出总大小超过 ${Math.floor(STUDIO_EXPORT_MAX_TOTAL_BYTES / (1024 * 1024 * 1024))}GB 限制` });
            return;
        }
        res.json({ ok: true, path: relative, size: finalSize });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.status(message.includes("ENOSPC") ? 507 : 500).json({ ok: false, error: message });
    }
});
app.delete("/api/studio-export/sessions/:id", (req, res) => {
    const id = cleanStudioExportSessionId(req.params.id);
    if (id)
        dropStudioExportSession(id);
    res.json({ ok: true });
});
app.post("/api/studio-export/sessions/:id/commit", (req, res) => {
    const id = cleanStudioExportSessionId(req.params.id);
    const session = id ? studioExportSessions.get(id) : null;
    if (!session) {
        res.status(404).json({ ok: false, error: "导出会话已过期，请重新导出" });
        return;
    }
    session.touchedAt = Date.now();
    const filesRoot = studioExportFilesRoot(session.id);
    const targetRoot = datasetPath(session.target);
    try {
        if (!session.files.size)
            throw new Error("暂存目录为空，没有可提交的文件");
        if (recordingIsActive() || playbackIsActive())
            throw new Error("录制或回放正在运行，请先停止");
        if (!fs_1.default.existsSync(datasetPath(session.source)))
            throw new Error(`找不到源数据集: ${session.source}`);
        for (const [relative, declared] of session.files) {
            const stat = fs_1.default.statSync(path_1.default.join(filesRoot, relative));
            if (stat.size !== declared)
                throw new Error(`文件上传不完整: ${relative}（${stat.size}/${declared} 字节）`);
        }
        const infoPath = path_1.default.join(filesRoot, "meta", "info.json");
        if (!fs_1.default.existsSync(infoPath))
            throw new Error("缺少 meta/info.json，无法识别数据集版本");
        const infoJson = JSON.parse(fs_1.default.readFileSync(infoPath, "utf-8"));
        if (typeof infoJson.codebase_version !== "string" || !infoJson.codebase_version)
            throw new Error("meta/info.json 缺少 codebase_version");
        let backup = null;
        if (fs_1.default.existsSync(targetRoot)) {
            if (!session.overwrite)
                throw new Error(`目标数据集已存在: ${session.target}`);
            fs_1.default.mkdirSync(DATASET_TRASH_ROOT, { recursive: true });
            backup = path_1.default.join(DATASET_TRASH_ROOT, `${session.target}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
            fs_1.default.renameSync(targetRoot, backup);
        }
        try {
            fs_1.default.mkdirSync(path_1.default.dirname(targetRoot), { recursive: true });
            fs_1.default.renameSync(filesRoot, targetRoot);
        }
        catch (error) {
            if (backup && !fs_1.default.existsSync(targetRoot) && fs_1.default.existsSync(backup))
                fs_1.default.renameSync(backup, targetRoot);
            throw error;
        }
        dropStudioExportSession(session.id);
        clearDatasetCatalogCache();
        appendAudit(targetRoot, {
            action: "studio.export_commit",
            actor: session.actor,
            dataset: session.source,
            target: session.target,
            codebaseVersion: infoJson.codebase_version,
            episodes: Number.isFinite(Number(infoJson.total_episodes)) ? Number(infoJson.total_episodes) : session.files.size,
            files: session.files.size,
            bytes: studioExportTotalBytes(session),
        });
        persistRuntimeLog("system", "info", `Studio 清洗结果已入库: ${session.source} → ${session.target}`);
        res.status(201).json({ ok: true, dataset: session.target, source: session.source });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = message.includes("已存在") || message.includes("正在运行") ? 409
            : message.includes("不完整") || message.includes("缺少") || message.includes("无法识别") ? 422
                : 500;
        res.status(code).json({ ok: false, error: message });
    }
});
app.patch("/api/datasets/:dataset/episodes/:episode/review", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    const episode = Number(req.params.episode);
    if (!dataset || !Number.isInteger(episode) || episode < 0) {
        res.status(400).json({ ok: false, error: "数据集或 episode 无效" });
        return;
    }
    const root = datasetPath(dataset);
    try {
        ensureEpisodeExists(root, episode);
        const reviews = readReviews(root);
        const review = buildReview(req.body, reviews.episodes[String(episode)]);
        reviews.episodes[String(episode)] = review;
        writeReviews(root, reviews);
        clearDatasetCatalogCache(dataset);
        appendAudit(root, { action: "review.update", actor: review.reviewer || "本地用户", dataset, episodes: [episode], status: review.status, tags: review.tags });
        res.json({ ok: true, review });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.status(message.startsWith("找不到") ? 404 : 400).json({ ok: false, error: message });
    }
});
app.patch("/api/datasets/:dataset/reviews/batch", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    const episodeIds = Array.isArray(req.body.episodes)
        ? [...new Set(req.body.episodes.filter((value) => Number.isInteger(value) && Number(value) >= 0).map(Number))]
        : [];
    if (!dataset || episodeIds.length === 0 || episodeIds.length > 500) {
        res.status(400).json({ ok: false, error: "请选择 1-500 个有效 Episode" });
        return;
    }
    const root = datasetPath(dataset);
    try {
        episodeIds.forEach((episode) => ensureEpisodeExists(root, episode));
        const reviews = readReviews(root);
        const saved = {};
        for (const episode of episodeIds) {
            const previous = reviews.episodes[String(episode)];
            const merged = {
                status: req.body.status,
                notes: req.body.keepExisting ? previous?.notes || "" : req.body.notes,
                tags: req.body.appendTags ? [...(previous?.tags || []), ...cleanStringList(req.body.tags, 20, 40)] : req.body.tags,
                assignee: req.body.assignee ?? previous?.assignee,
                reviewer: req.body.reviewer,
                qualityFlags: previous?.qualityFlags || [],
            };
            saved[String(episode)] = buildReview(merged, previous);
            reviews.episodes[String(episode)] = saved[String(episode)];
        }
        writeReviews(root, reviews);
        clearDatasetCatalogCache(dataset);
        appendAudit(root, { action: "review.batch", actor: cleanShortText(req.body.reviewer, 80) || "本地用户", dataset, episodes: episodeIds, status: req.body.status, tags: cleanStringList(req.body.tags, 20, 40) });
        res.json({ ok: true, count: episodeIds.length, reviews: saved });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.status(message.startsWith("找不到") ? 404 : 400).json({ ok: false, error: message });
    }
});
app.get("/api/datasets/:dataset/collections", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    if (!dataset) {
        res.status(400).json({ ok: false, error: "无效的数据集名称" });
        return;
    }
    try {
        const root = fs_1.default.realpathSync(datasetPath(dataset));
        let collections = readCollections(root);
        if (!collections.length) {
            const episodes = datasetEpisodeNumbers(root);
            if (episodes.length > 0) {
                const generated = { schemaVersion: 1, id: "v001", name: "全量数据（自动生成）", dataset, createdAt: new Date().toISOString(), sourceModifiedAt: datasetSourceModifiedAt(root), episodes: episodes.map((episode) => ({ episode, tags: [], reviewUpdatedAt: new Date().toISOString() })) };
                fs_1.default.mkdirSync(collectionsDirectory(root), { recursive: true });
                fs_1.default.writeFileSync(path_1.default.join(collectionsDirectory(root), "v001.json"), JSON.stringify(generated, null, 2) + "\n", "utf-8");
                collections = [generated];
            }
        }
        res.json({ ok: true, collections });
    }
    catch {
        res.status(404).json({ ok: false, error: `找不到数据集: ${dataset}` });
    }
});
app.delete("/api/datasets/:dataset/collections/:collection", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    const collection = cleanShortText(req.params.collection, 80);
    if (!dataset || !/^[A-Za-z0-9_-]+$/.test(collection)) {
        res.status(400).json({ ok: false, error: "数据集或训练选集无效" });
        return;
    }
    try {
        const root = fs_1.default.realpathSync(datasetPath(dataset));
        const directory = collectionsDirectory(root);
        const file = fs_1.default.realpathSync(path_1.default.join(directory, `${collection}.json`));
        if (path_1.default.dirname(file) !== fs_1.default.realpathSync(directory))
            throw new Error("训练选集路径无效");
        fs_1.default.unlinkSync(file);
        appendAudit(root, { action: "collection.delete", actor: cleanShortText(req.body?.actor, 80) || "本地用户", dataset, collection });
        res.json({ ok: true, deleted: collection });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.status(message.includes("ENOENT") ? 404 : 400).json({ ok: false, error: message });
    }
});
app.post("/api/datasets/:dataset/collections", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    const name = cleanShortText(req.body.name, 80);
    const requested = Array.isArray(req.body.episodes)
        ? [...new Set(req.body.episodes.filter((value) => Number.isInteger(value) && Number(value) >= 0).map(Number))]
        : [];
    if (!dataset || !name) {
        res.status(400).json({ ok: false, error: "数据集与训练选集名称不能为空" });
        return;
    }
    const root = datasetPath(dataset);
    try {
        const reviews = readReviews(root);
        const approved = Object.entries(reviews.episodes)
            .filter(([, review]) => review.status === "approved")
            .map(([episode]) => Number(episode));
        const episodeIds = (requested.length ? requested : approved).sort((a, b) => a - b);
        if (!episodeIds.length)
            throw new Error("没有已通过审核的 Episode");
        const notApproved = episodeIds.filter((episode) => reviews.episodes[String(episode)]?.status !== "approved");
        if (notApproved.length)
            throw new Error(`包含未通过审核的 Episode: ${notApproved.join(", ")}`);
        episodeIds.forEach((episode) => ensureEpisodeExists(root, episode));
        const existing = readCollections(root);
        const id = `v${String(existing.length + 1).padStart(3, "0")}`;
        const collection = {
            schemaVersion: 1,
            id,
            name,
            dataset,
            createdAt: new Date().toISOString(),
            sourceModifiedAt: datasetSourceModifiedAt(root),
            episodes: episodeIds.map((episode) => {
                const review = reviews.episodes[String(episode)];
                return { episode, tags: review.tags || [], reviewUpdatedAt: review.updatedAt || "" };
            }),
        };
        const directory = collectionsDirectory(root);
        fs_1.default.mkdirSync(directory, { recursive: true });
        const target = path_1.default.join(directory, `${id}.json`);
        const temporary = `${target}.${process.pid}.tmp`;
        fs_1.default.writeFileSync(temporary, JSON.stringify(collection, null, 2) + "\n", "utf-8");
        fs_1.default.renameSync(temporary, target);
        clearDatasetCatalogCache(dataset);
        appendAudit(root, { action: "collection.publish", actor: cleanShortText(req.body.actor, 80) || "本地用户", dataset, collection: id, episodes: episodeIds });
        res.status(201).json({ ok: true, collection, path: path_1.default.relative(root, target) });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.status(message.startsWith("没有") || message.startsWith("包含") ? 409 : 400).json({ ok: false, error: message });
    }
});
// 把指定 Episode（默认全部审核通过）导出为一个新的 LeRobot v3 数据集副本。
app.post("/api/datasets/:dataset/export-reviewed", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    const target = cleanDatasetName(req.body?.target);
    const requested = Array.isArray(req.body?.episodes)
        ? [...new Set(req.body.episodes.filter((value) => Number.isInteger(value) && Number(value) >= 0).map(Number))]
        : [];
    if (!dataset || !target) {
        res.status(400).json({ ok: false, error: "数据集名称无效（仅支持字母、数字、点、下划线和中划线）" });
        return;
    }
    if (target === dataset) {
        res.status(400).json({ ok: false, error: "目标数据集不能与源数据集同名" });
        return;
    }
    let sourceRoot;
    let existingTargetBackup = null;
    try {
        sourceRoot = fs_1.default.realpathSync(datasetPath(dataset));
        if (fs_1.default.existsSync(datasetPath(target))) {
            if (req.body?.refreshExisting !== true)
                throw new Error(`目标数据集已存在: ${target}`);
            existingTargetBackup = path_1.default.join(DATASET_ROOT, `.${target}.previous-${process.pid}-${Date.now()}`);
            fs_1.default.renameSync(datasetPath(target), existingTargetBackup);
        }
    }
    catch (error) {
        res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
        return;
    }
    const restoreExistingTarget = () => {
        if (existingTargetBackup && !fs_1.default.existsSync(datasetPath(target)) && fs_1.default.existsSync(existingTargetBackup)) {
            fs_1.default.renameSync(existingTargetBackup, datasetPath(target));
        }
    };
    let episodes = requested;
    if (!episodes.length) {
        const reviews = readReviews(sourceRoot);
        episodes = Object.entries(reviews.episodes)
            .filter(([, review]) => review.status === "approved")
            .map(([episode]) => Number(episode))
            .filter((episode) => Number.isInteger(episode) && episode >= 0)
            .sort((a, b) => a - b);
    }
    if (!episodes.length) {
        restoreExistingTarget();
        res.status(409).json({ ok: false, error: "没有可导出的 Episode（请先通过审核）" });
        return;
    }
    const args = [DATASET_EXPORT_SCRIPT, "--root", DATASET_ROOT, "--source", dataset, "--target", target, "--episodes", ...episodes.map(String)];
    (0, child_process_1.execFile)(PYTHON_PATH, args, { timeout: 30 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
            restoreExistingTarget();
            const detail = stderr.trim().split("\n").filter(Boolean).pop();
            let message = detail || error.message;
            try {
                message = JSON.parse(detail || "{}").error || message;
            }
            catch { /* 非 JSON 错误输出 */ }
            res.status(message.startsWith("缺少") || message.startsWith("没有") ? 409 : 500).json({ ok: false, error: message });
            return;
        }
        let result = {};
        try {
            result = JSON.parse(stdout);
        }
        catch {
            restoreExistingTarget();
            res.status(500).json({ ok: false, error: "导出脚本返回了无效结果" });
            return;
        }
        clearDatasetCatalogCache();
        if (existingTargetBackup && fs_1.default.existsSync(existingTargetBackup))
            fs_1.default.rmSync(existingTargetBackup, { recursive: true, force: true });
        appendAudit(sourceRoot, { action: "dataset.export", actor: cleanShortText(req.body?.actor, 80) || "本地用户", dataset, target, episodes });
        res.status(201).json({ ok: true, dataset: result });
    });
});
app.get("/api/datasets/:dataset/collections/:collection/manifest", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    const collection = /^v\d{3}$/.test(req.params.collection) ? req.params.collection : null;
    if (!dataset || !collection) {
        res.status(400).json({ ok: false, error: "训练选集参数无效" });
        return;
    }
    try {
        const file = fs_1.default.realpathSync(path_1.default.join(collectionsDirectory(fs_1.default.realpathSync(datasetPath(dataset))), `${collection}.json`));
        res.setHeader("Content-Disposition", `attachment; filename="${dataset}-${collection}.json"`);
        res.sendFile(file, { dotfiles: "allow" });
    }
    catch {
        res.status(404).json({ ok: false, error: "找不到训练选集" });
    }
});
app.get("/api/datasets/:dataset/collections/:collection/snapshot", async (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    const collectionId = /^v\d{3}$/.test(req.params.collection) ? req.params.collection : null;
    if (!dataset || !collectionId) {
        res.status(400).json({ ok: false, error: "训练快照参数无效" });
        return;
    }
    try {
        const root = fs_1.default.realpathSync(datasetPath(dataset));
        const collection = readCollections(root).find((item) => item.id === collectionId);
        if (!collection) {
            res.status(404).json({ ok: false, error: "找不到训练选集" });
            return;
        }
        const sourceFiles = await Promise.all(listDatasetFiles(root).sort().map(async (relativePath) => {
            const absolute = path_1.default.join(root, relativePath);
            const stat = fs_1.default.statSync(absolute);
            return { relativePath, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString(), sha256: await fileSha256(absolute) };
        }));
        const fingerprint = crypto_1.default.createHash("sha256").update(JSON.stringify({ dataset, collection, sourceFiles })).digest("hex");
        const snapshot = { schemaVersion: 1, generatedAt: new Date().toISOString(), dataset, collection, sourceFiles, fingerprint };
        res.json({ ok: true, snapshot });
    }
    catch (error) {
        res.status(404).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.get("/api/datasets/:dataset/audit", (req, res) => {
    const dataset = cleanDatasetName(req.params.dataset);
    if (!dataset) {
        res.status(400).json({ ok: false, error: "无效的数据集名称" });
        return;
    }
    try {
        const root = fs_1.default.realpathSync(datasetPath(dataset));
        res.json({ ok: true, entries: readAudit(root) });
    }
    catch {
        res.status(404).json({ ok: false, error: `找不到数据集: ${dataset}` });
    }
});
// ---------------------------------------------------------------------------
// Training and model deployment were removed from this data-collection platform.
// Keep the legacy implementation below unreachable so old clients fail clearly
// instead of starting a training or evaluation process.
app.use("/api/training", (_req, res) => {
    res.status(404).json({ ok: false, error: "训练与模型评估功能已移除" });
});
app.get("/api/training/host", async (req, res) => {
    try {
        res.json({ ok: true, ...await hostProfile() });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.get("/api/training/resources", (req, res) => {
    try {
        res.json({ ok: true, ...resourceSample() });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.post("/api/training/resources/estimate", async (req, res) => {
    const policies = ["act", "diffusion", "tdmpc", "vqbet", "smolvla", "pi0", "pi0-fast", "sac", "reward_classifier"];
    const policy = typeof req.body?.policy === "string" && policies.includes(req.body.policy) ? req.body.policy : null;
    const device = req.body?.device === "cpu" ? "cpu" : req.body?.device === "cuda" ? "cuda" : null;
    const batchSize = Number(req.body?.batchSize);
    const numWorkers = Number(req.body?.numWorkers ?? 4);
    if (!policy || !device || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1024 || !Number.isInteger(numWorkers) || numWorkers < 0 || numWorkers > 64) {
        res.status(400).json({ ok: false, error: "资源估算参数无效" });
        return;
    }
    const job = { policy, device, batchSize, numWorkers };
    const estimate = estimateTrainingResources(job);
    const profile = await hostProfile();
    const gpu = profile.gpu;
    const capacity = Number(gpu.memoryGb || 0);
    const ready = device === "cpu" ? Number(profile.memory && profile.memory.freeGb || 0) >= estimate.systemMemoryGb * .75 : Boolean(gpu.available) && estimate.gpuMemoryGb <= capacity;
    res.json({ ok: true, ready, estimate, host: { gpuAvailable: Boolean(gpu.available), gpuMemoryGb: capacity || null, memoryFreeGb: profile.memory.freeGb || null } });
});
app.get("/api/training/jobs", (req, res) => {
    const jobs = readTrainingJobs();
    let changed = false;
    for (const job of jobs) {
        if ((job.state === "running" || job.state === "stopping") && !trainingProcesses.has(job.id)) {
            job.state = "failed";
            job.finishedAt = new Date().toISOString();
            job.error = "服务重启，训练进程状态已丢失";
            changed = true;
        }
    }
    if (changed)
        writeTrainingJobs(jobs);
    const includeArchived = req.query.archived === "true";
    res.json({ ok: true, jobs: jobs.filter((job) => includeArchived || !job.archivedAt).map(enrichTrainingJob) });
});
app.post("/api/training/hosts/check", async (req, res) => {
    const address = typeof req.body.address === "string" ? req.body.address.trim() : "";
    const port = Number(req.body.port);
    if (!/^(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*|(?:\d{1,3}\.){3}\d{1,3})$/.test(address) || !Number.isInteger(port) || port < 1 || port > 65535) {
        res.status(400).json({ ok: false, error: "训练主机地址或端口无效" });
        return;
    }
    try {
        const response = await fetch(`http://${address}:${port}/health`, { signal: AbortSignal.timeout(3000) });
        const health = await response.json();
        if (!response.ok || health.ok !== true)
            throw new Error(`Agent 返回 HTTP ${response.status}`);
        res.json({ ok: true, health });
    }
    catch (cause) {
        res.status(502).json({ ok: false, error: cause instanceof Error ? cause.message : "无法连接训练 Agent" });
    }
});
app.post("/api/training/hosts/resources", async (req, res) => {
    const address = typeof req.body.address === "string" ? req.body.address.trim() : "";
    const port = Number(req.body.port);
    if (!/^(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*|(?:\d{1,3}\.){3}\d{1,3})$/.test(address) || !Number.isInteger(port))
        return res.status(400).json({ ok: false, error: "训练主机地址无效" });
    try {
        const response = await fetch(`http://${address}:${port}/resources`, { headers: process.env.TRAINING_AGENT_TOKEN ? { Authorization: `Bearer ${process.env.TRAINING_AGENT_TOKEN}` } : {}, signal: AbortSignal.timeout(4000) });
        const data = await response.json();
        if (!response.ok)
            throw new Error(data.detail || `Agent 返回 HTTP ${response.status}`);
        res.json({ ok: true, resources: data });
    }
    catch (cause) {
        res.status(502).json({ ok: false, error: cause instanceof Error ? cause.message : "无法读取训练主机资源" });
    }
});
async function agentRequest(address, port, endpoint, init = {}) {
    if (!/^(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*|(?:\d{1,3}\.){3}\d{1,3})$/.test(address) || !Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error("训练主机地址或端口无效");
    const headers = new Headers(init.headers);
    if (process.env.TRAINING_AGENT_TOKEN)
        headers.set("Authorization", `Bearer ${process.env.TRAINING_AGENT_TOKEN}`);
    if (init.body && !headers.has("Content-Type"))
        headers.set("Content-Type", "application/json");
    const response = await fetch(`http://${address}:${port}${endpoint}`, { ...init, headers, signal: AbortSignal.timeout(10000) });
    const data = await response.json();
    if (!response.ok)
        throw new Error(data.detail || data.error || `Agent 返回 HTTP ${response.status}`);
    return data;
}
app.post("/api/training/hosts/agent/jobs", async (req, res) => {
    const { address, port, job } = req.body || {};
    try {
        const data = await agentRequest(String(address || ""), Number(port), "/jobs", { method: "POST", body: JSON.stringify(job || {}) });
        res.json({ ok: true, data });
    }
    catch (cause) {
        res.status(502).json({ ok: false, error: cause instanceof Error ? cause.message : "Agent 任务提交失败" });
    }
});
app.post("/api/training/hosts/agent/datasets/prepare", async (req, res) => {
    const { address, port, snapshot } = req.body || {};
    try {
        const data = await agentRequest(String(address || ""), Number(port), "/datasets/prepare", { method: "POST", body: JSON.stringify(snapshot || {}) });
        res.json({ ok: true, data });
    }
    catch (cause) {
        res.status(502).json({ ok: false, error: cause instanceof Error ? cause.message : "Agent 数据准备失败" });
    }
});
app.get("/api/training/hosts/agent/jobs/:id", async (req, res) => {
    const { address, port } = req.query;
    try {
        const data = await agentRequest(String(address || ""), Number(port), `/jobs/${encodeURIComponent(req.params.id)}`);
        res.json({ ok: true, data });
    }
    catch (cause) {
        res.status(502).json({ ok: false, error: cause instanceof Error ? cause.message : "Agent 任务查询失败" });
    }
});
app.get("/api/training/hosts/agent/jobs/:id/logs", async (req, res) => {
    const { address, port, cursor = "0" } = req.query;
    try {
        const data = await agentRequest(String(address || ""), Number(port), `/jobs/${encodeURIComponent(req.params.id)}/logs?cursor=${encodeURIComponent(String(cursor))}`);
        res.json({ ok: true, data });
    }
    catch (cause) {
        res.status(502).json({ ok: false, error: cause instanceof Error ? cause.message : "Agent 日志读取失败" });
    }
});
app.post("/api/training/hosts/agent/jobs/:id/stop", async (req, res) => {
    const { address, port } = req.body || {};
    try {
        const data = await agentRequest(String(address || ""), Number(port), `/jobs/${encodeURIComponent(req.params.id)}/stop`, { method: "POST", body: "{}" });
        res.json({ ok: true, data });
    }
    catch (cause) {
        res.status(502).json({ ok: false, error: cause instanceof Error ? cause.message : "Agent 停止任务失败" });
    }
});
app.get("/api/training/hosts/agent/jobs/:id/artifacts", async (req, res) => {
    const { address, port } = req.query;
    try {
        const data = await agentRequest(String(address || ""), Number(port), `/jobs/${encodeURIComponent(req.params.id)}/artifacts`);
        res.json({ ok: true, data });
    }
    catch (cause) {
        res.status(502).json({ ok: false, error: cause instanceof Error ? cause.message : "Agent 产物读取失败" });
    }
});
app.get("/api/training/models", (req, res) => {
    const store = readDeploymentStore();
    const models = readRegisteredModels().map((model) => ({ ...model, evaluation: aggregateModelEvaluation(model.id), deploymentGate: evaluateReleaseGate(model.id, store) }));
    res.json({ ok: true, models });
});
app.get("/api/training/deployments", (req, res) => {
    const store = readDeploymentStore();
    res.json({ ok: true, targets: store.targets.map((target) => enrichDeploymentTarget(target, store.incidents)), incidents: store.incidents, releaseGate: store.releaseGate });
});
app.post("/api/training/deployments/:target/heartbeat", async (req, res) => {
    const targetId = req.params.target;
    const store = readDeploymentStore();
    const target = store.targets.find((item) => item.id === targetId);
    const latencyMs = req.body?.latencyMs;
    const success = req.body?.success;
    const error = cleanShortText(req.body?.error, 500);
    if (!target || !target.currentRevisionId) {
        res.status(409).json({ ok: false, error: "部署目标当前没有活动修订" });
        return;
    }
    if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || latencyMs < 0 || latencyMs > 600000 || typeof success !== "boolean") {
        res.status(400).json({ ok: false, error: "心跳必须包含有效 latencyMs 和 success" });
        return;
    }
    try {
        const runtime = await enqueueDeploymentRuntime(targetId, () => {
            const latestStore = readDeploymentStore();
            const latestTarget = latestStore.targets.find((item) => item.id === targetId);
            if (!latestTarget || !latestTarget.currentRevisionId)
                throw new Error("部署目标当前没有活动修订");
            const next = { ...defaultDeploymentRuntime(), ...(latestTarget.runtime || {}) };
            const now = new Date().toISOString();
            next.lastHeartbeat = now;
            next.updatedAt = now;
            next.startedAt = next.startedAt || now;
            next.processId = cleanShortText(req.body?.processId, 120) || next.processId;
            next.inferenceCount += 1;
            if (success)
                next.successCount += 1;
            else {
                next.errorCount += 1;
                if (error)
                    next.lastError = error;
            }
            next.recentLatencies = [...next.recentLatencies, latencyMs].slice(-100);
            const sorted = [...next.recentLatencies].sort((a, b) => a - b);
            const p95Index = Math.max(0, Math.ceil(sorted.length * .95) - 1);
            next.avgLatencyMs = Math.round(next.recentLatencies.reduce((sum, value) => sum + value, 0) / next.recentLatencies.length * 10) / 10;
            next.p95LatencyMs = Math.round(sorted[p95Index] * 10) / 10;
            const errorRate = next.inferenceCount ? next.errorCount / next.inferenceCount : 0;
            next.status = !success || errorRate >= .1 || (next.p95LatencyMs || 0) > 1000 ? "degraded" : "healthy";
            latestTarget.runtime = next;
            writeDeploymentStore(latestStore);
            return deploymentRuntimeView(next);
        });
        res.status(200).json({ ok: true, runtime });
    }
    catch (error) {
        res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.patch("/api/training/deployment-gate", (req, res) => {
    const minEvaluatedEpisodes = req.body?.minEvaluatedEpisodes;
    const minSuccessRate = req.body?.minSuccessRate;
    const minConfidenceLow = req.body?.minConfidenceLow;
    const blockOpenSeverity = req.body?.blockOpenSeverity;
    const validRate = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
    if (!Number.isInteger(minEvaluatedEpisodes) || minEvaluatedEpisodes < 0 || minEvaluatedEpisodes > 10000 || !validRate(minSuccessRate) || !validRate(minConfidenceLow) || !["none", "critical", "error"].includes(blockOpenSeverity)) {
        res.status(400).json({ ok: false, error: "发布门禁参数无效" });
        return;
    }
    const store = readDeploymentStore();
    store.releaseGate = {
        minEvaluatedEpisodes, minSuccessRate, minConfidenceLow, blockOpenSeverity,
        updatedAt: new Date().toISOString(), updatedBy: cleanShortText(req.body?.actor, 80) || "本地用户",
    };
    writeDeploymentStore(store);
    res.json({ ok: true, releaseGate: store.releaseGate });
});
app.post("/api/training/deployments/:target/deploy", async (req, res) => {
    const model = readRegisteredModels().find((item) => item.id === req.body?.modelId);
    if (!model) {
        res.status(404).json({ ok: false, error: "找不到已登记模型" });
        return;
    }
    if (model.stage !== "production") {
        res.status(409).json({ ok: false, error: "只有 production 模型可以部署" });
        return;
    }
    const store = readDeploymentStore();
    const target = store.targets.find((item) => item.id === req.params.target);
    if (!target) {
        res.status(404).json({ ok: false, error: "找不到部署目标" });
        return;
    }
    const current = target.revisions.find((item) => item.id === target.currentRevisionId);
    if (current?.modelId === model.id) {
        res.status(409).json({ ok: false, error: "该模型已经是当前部署版本" });
        return;
    }
    const releaseGate = evaluateReleaseGate(model.id, store);
    const overrideReason = cleanShortText(req.body?.overrideReason, 500);
    if (!releaseGate.ready && overrideReason.length < 10) {
        res.status(412).json({ ok: false, error: "模型未通过发布门禁，受控放行必须填写至少 10 个字符的理由", releaseGate });
        return;
    }
    try {
        const revision = await activateDeployment(target.id, model, { actor: cleanShortText(req.body?.actor, 80), notes: cleanShortText(req.body?.notes, 500), action: "deploy", releaseGate, overrideReason });
        res.status(201).json({ ok: true, revision });
    }
    catch (error) {
        res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.post("/api/training/deployments/:target/rollback", async (req, res) => {
    const store = readDeploymentStore();
    const target = store.targets.find((item) => item.id === req.params.target);
    const source = target?.revisions.find((item) => item.id === req.body?.revisionId);
    if (!target || !source) {
        res.status(404).json({ ok: false, error: "找不到部署目标或历史修订" });
        return;
    }
    if (source.id === target.currentRevisionId) {
        res.status(409).json({ ok: false, error: "所选修订已经是当前版本" });
        return;
    }
    const model = readRegisteredModels().find((item) => item.id === source.modelId);
    if (!model) {
        res.status(409).json({ ok: false, error: "历史修订关联的模型已不存在" });
        return;
    }
    try {
        const revision = await activateDeployment(target.id, model, { actor: cleanShortText(req.body?.actor, 80), notes: cleanShortText(req.body?.notes, 500), action: "rollback", rollbackOf: target.currentRevisionId });
        res.status(201).json({ ok: true, revision });
    }
    catch (error) {
        res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.post("/api/training/deployments/:target/incidents", (req, res) => {
    const store = readDeploymentStore();
    const target = store.targets.find((item) => item.id === req.params.target);
    const severities = ["warning", "error", "critical"];
    const categories = ["jitter", "action_offset", "collision", "camera", "latency", "hardware", "other"];
    const severity = typeof req.body?.severity === "string" && severities.includes(req.body.severity) ? req.body.severity : null;
    const category = typeof req.body?.category === "string" && categories.includes(req.body.category) ? req.body.category : null;
    const description = cleanShortText(req.body?.description, 1000);
    const current = target?.revisions.find((item) => item.id === target.currentRevisionId) || null;
    if (!target || !current || !severity || !category || !description) {
        res.status(400).json({ ok: false, error: "部署目标、严重程度、异常类型或描述无效" });
        return;
    }
    const incident = {
        id: `incident-${Date.now().toString(36)}`, targetId: target.id, revisionId: current.id, modelId: current.modelId,
        severity, category, description, status: "open", reportedAt: new Date().toISOString(), reportedBy: cleanShortText(req.body?.actor, 80) || "本地用户", resolvedAt: null, resolution: "",
    };
    store.incidents.unshift(incident);
    writeDeploymentStore(store);
    res.status(201).json({ ok: true, incident });
});
app.patch("/api/training/incidents/:incident/resolve", (req, res) => {
    const store = readDeploymentStore();
    const incident = store.incidents.find((item) => item.id === req.params.incident);
    const resolution = cleanShortText(req.body?.resolution, 1000);
    if (!incident) {
        res.status(404).json({ ok: false, error: "找不到推理异常" });
        return;
    }
    if (incident.status === "resolved") {
        res.status(409).json({ ok: false, error: "异常已经关闭" });
        return;
    }
    if (!resolution) {
        res.status(400).json({ ok: false, error: "关闭异常时必须填写处理结论" });
        return;
    }
    incident.status = "resolved";
    incident.resolvedAt = new Date().toISOString();
    incident.resolution = resolution;
    writeDeploymentStore(store);
    res.json({ ok: true, incident });
});
app.get("/api/training/evaluations", (req, res) => {
    const jobs = readEvaluationJobs();
    let changed = false;
    for (const job of jobs) {
        if ((job.state === "running" || job.state === "stopping") && !evaluationProcesses.has(job.id)) {
            job.state = "failed";
            job.finishedAt = new Date().toISOString();
            job.error = "服务重启，评估进程状态已丢失";
            changed = true;
        }
        else if (job.state === "draft" && evaluationEpisodeCount(job) >= job.numEpisodes) {
            job.state = "completed";
            job.attempts = Math.max(1, job.attempts);
            job.startedAt || (job.startedAt = job.createdAt);
            try {
                job.finishedAt = fs_1.default.statSync(path_1.default.join(job.outputDatasetPath, "meta", "info.json")).mtime.toISOString();
            }
            catch {
                job.finishedAt = new Date().toISOString();
            }
            job.error = null;
            changed = true;
        }
    }
    if (changed)
        writeEvaluationJobs(jobs);
    res.json({ ok: true, jobs: jobs.map((job) => ({ ...job, summary: summarizeEvaluation(job) })) });
});
app.post("/api/training/evaluations", (req, res) => {
    const model = readRegisteredModels().find((item) => item.id === req.body?.modelId);
    const name = cleanShortText(req.body?.name, 80);
    const evalDataset = cleanDatasetName(req.body?.evalDataset);
    const task = cleanShortText(req.body?.task, 200);
    const followerPort = typeof req.body?.followerPort === "string" && /^\/dev\/[A-Za-z0-9._-]+$/.test(req.body.followerPort) ? req.body.followerPort : null;
    const leaderPort = typeof req.body?.leaderPort === "string" && /^\/dev\/[A-Za-z0-9._-]+$/.test(req.body.leaderPort) ? req.body.leaderPort : null;
    const followerId = typeof req.body?.followerId === "string" && /^[A-Za-z0-9_-]+$/.test(req.body.followerId) ? req.body.followerId : null;
    const leaderId = typeof req.body?.leaderId === "string" && /^[A-Za-z0-9_-]+$/.test(req.body.leaderId) ? req.body.leaderId : null;
    const firstCamera = Number(req.body?.cameraIndices?.[0]);
    const secondCamera = Number(req.body?.cameraIndices?.[1]);
    const device = req.body?.device === "cuda" ? "cuda" : "cpu";
    const numEpisodes = Number(req.body?.numEpisodes);
    const episodeTime = Number(req.body?.episodeTime);
    const resetTime = Number(req.body?.resetTime);
    if (!model || !name || !evalDataset || !task || !followerPort || !leaderPort || !followerId || !leaderId
        || followerPort === leaderPort || model.dataset === evalDataset
        || !Number.isInteger(firstCamera) || !Number.isInteger(secondCamera) || firstCamera < 0 || secondCamera < 0 || firstCamera === secondCamera
        || !Number.isInteger(numEpisodes) || numEpisodes < 1 || numEpisodes > 1000
        || !Number.isInteger(episodeTime) || episodeTime < 1 || episodeTime > 3600
        || !Number.isInteger(resetTime) || resetTime < 0 || resetTime > 3600) {
        res.status(400).json({ ok: false, error: "评估任务参数无效，评估 Dataset 必须与训练 Dataset 不同" });
        return;
    }
    const outputDatasetPath = datasetPath(evalDataset);
    if (readEvaluationJobs().some((job) => job.evalDataset === evalDataset)) {
        res.status(409).json({ ok: false, error: "评估 Dataset 已被其他任务使用，请使用新的名称" });
        return;
    }
    if (fs_1.default.existsSync(path_1.default.join(outputDatasetPath, "meta", "info.json"))) {
        res.status(409).json({ ok: false, error: "评估 Dataset 已存在，请使用新的名称" });
        return;
    }
    const id = `eval-${Date.now().toString(36)}`;
    const job = {
        id, name, modelId: model.id, modelName: model.name, modelVersion: model.version, evalDataset, task,
        followerPort, followerId, leaderPort, leaderId, cameraIndices: [firstCamera, secondCamera], device,
        numEpisodes, episodeTime, resetTime, state: "draft", attempts: 0, createdAt: new Date().toISOString(),
        startedAt: null, finishedAt: null, outputDatasetPath, command: [], exitCode: null, error: null, logs: [],
    };
    job.command = buildEvaluationCommand(job, model);
    const jobs = readEvaluationJobs();
    jobs.unshift(job);
    writeEvaluationJobs(jobs);
    res.status(201).json({ ok: true, job });
});
app.get("/api/training/evaluations/:job/preflight", async (req, res) => {
    const job = readEvaluationJobs().find((item) => item.id === req.params.job);
    if (!job) {
        res.status(404).json({ ok: false, error: "找不到评估任务" });
        return;
    }
    try {
        res.json({ ok: true, ...await evaluationPreflight(job) });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.post("/api/training/evaluations/:job/start", async (req, res) => {
    const job = readEvaluationJobs().find((item) => item.id === req.params.job);
    if (!job) {
        res.status(404).json({ ok: false, error: "找不到评估任务" });
        return;
    }
    if (!["draft", "failed", "cancelled"].includes(job.state)) {
        res.status(409).json({ ok: false, error: "只有草稿、失败或已停止任务可以启动" });
        return;
    }
    try {
        const preflight = await evaluationPreflight(job);
        if (!preflight.ready) {
            res.status(409).json({ ok: false, error: "评估启动前检查未通过", preflight });
            return;
        }
        await startEvaluationJob(job);
        res.json({ ok: true, job, preflight });
    }
    catch (error) {
        res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.post("/api/training/evaluations/:job/stop", (req, res) => {
    const child = evaluationProcesses.get(req.params.job);
    if (!child) {
        res.status(409).json({ ok: false, error: "评估任务未运行" });
        return;
    }
    const job = updateEvaluationJob(req.params.job, (current) => { current.state = "stopping"; });
    child.kill("SIGTERM");
    res.json({ ok: true, job });
});
app.delete("/api/training/evaluations/:job", (req, res) => {
    const jobs = readEvaluationJobs();
    const job = jobs.find((item) => item.id === req.params.job);
    if (!job) {
        res.status(404).json({ ok: false, error: "找不到评估任务" });
        return;
    }
    if (job.state !== "draft" || job.attempts > 0 || fs_1.default.existsSync(job.outputDatasetPath)) {
        res.status(409).json({ ok: false, error: "只能删除从未启动且没有输出数据的草稿" });
        return;
    }
    writeEvaluationJobs(jobs.filter((item) => item.id !== job.id));
    res.json({ ok: true, deleted: job.id });
});
app.get("/api/training/evaluations/:job/results", async (req, res) => {
    const job = readEvaluationJobs().find((item) => item.id === req.params.job);
    if (!job) {
        res.status(404).json({ ok: false, error: "找不到评估任务" });
        return;
    }
    if (!fs_1.default.existsSync(path_1.default.join(job.outputDatasetPath, "meta", "info.json"))) {
        res.json({ ok: true, available: false, summary: summarizeEvaluation(job), episodes: [] });
        return;
    }
    try {
        const detail = await runDatasetCatalog("detail", job.evalDataset);
        const results = readEvaluationResults(job);
        const reviews = readReviews(job.outputDatasetPath);
        const episodes = Array.isArray(detail.episodes) ? detail.episodes.map((episode) => {
            const item = episode;
            const index = Number(item.episode);
            const videos = item.videos && typeof item.videos === "object" ? Object.fromEntries(Object.entries(item.videos).map(([key, relative]) => [key, `/api/datasets/${encodeURIComponent(job.evalDataset)}/video?file=${Buffer.from(relative).toString("base64url")}`])) : {};
            return { ...item, videos, dataReview: reviews.episodes[String(index)] || { status: "unreviewed" }, outcome: results.episodes[String(index)] || { status: "unreviewed", failureReason: "", notes: "", reviewer: "" } };
        }) : [];
        res.json({ ok: true, available: true, summary: summarizeEvaluation(job), episodes });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.patch("/api/training/evaluations/:job/results/:episode", (req, res) => {
    const job = readEvaluationJobs().find((item) => item.id === req.params.job);
    const episode = Number(req.params.episode);
    if (!job || !Number.isInteger(episode) || episode < 0) {
        res.status(404).json({ ok: false, error: "找不到评估任务或 Episode" });
        return;
    }
    const statuses = ["unreviewed", "success", "failure", "invalid"];
    const status = typeof req.body?.status === "string" && statuses.includes(req.body.status) ? req.body.status : null;
    const failureReasons = ["", "object_missed", "grasp_failed", "placement_failed", "collision", "timeout", "unstable", "camera_occlusion", "action_offset", "other"];
    const failureReason = typeof req.body?.failureReason === "string" && failureReasons.includes(req.body.failureReason) ? req.body.failureReason : null;
    if (!status || failureReason === null || (status === "failure" && !failureReason)) {
        res.status(400).json({ ok: false, error: "评估结果无效；失败结果必须选择失败原因" });
        return;
    }
    try {
        ensureEpisodeExists(job.outputDatasetPath, episode);
        const results = readEvaluationResults(job);
        const previous = results.episodes[String(episode)];
        const now = new Date().toISOString();
        const outcome = { status, failureReason: status === "failure" || status === "invalid" ? failureReason : "", notes: cleanShortText(req.body?.notes, 2000), reviewer: cleanShortText(req.body?.reviewer, 80), createdAt: previous?.createdAt || now, updatedAt: now };
        results.episodes[String(episode)] = outcome;
        writeEvaluationResults(job, results);
        appendAudit(job.outputDatasetPath, { action: "evaluation.outcome", actor: outcome.reviewer || "本地用户", dataset: job.evalDataset, episodes: [episode], evaluationJob: job.id, model: job.modelId, outcome: status, failureReason: outcome.failureReason });
        res.json({ ok: true, outcome, summary: summarizeEvaluation(job) });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.status(message.startsWith("找不到") ? 404 : 400).json({ ok: false, error: message });
    }
});
app.post("/api/training/jobs", (req, res) => {
    const dataset = cleanDatasetName(req.body.dataset);
    const collectionId = typeof req.body.collection === "string" && /^v\d{3}$/.test(req.body.collection) ? req.body.collection : null;
    const policies = ["act", "diffusion", "tdmpc", "vqbet", "smolvla", "pi0", "pi0-fast", "sac", "reward_classifier"];
    const policy = typeof req.body.policy === "string" && policies.includes(req.body.policy) ? req.body.policy : null;
    const device = req.body.device === "cpu" ? "cpu" : "cuda";
    const batchSize = Number(req.body.batchSize);
    const steps = Number(req.body.steps);
    const logFreq = Number(req.body.logFreq ?? 200);
    const saveFreq = Number(req.body.saveFreq ?? Math.min(20000, steps));
    const numWorkers = Number(req.body.numWorkers ?? 4);
    const seed = Number(req.body.seed ?? 1000);
    const hostId = typeof req.body.hostId === "string" && (req.body.hostId === "local" || /^host-[a-z0-9-]+$/.test(req.body.hostId)) ? req.body.hostId : "local";
    const name = cleanShortText(req.body.name, 80);
    if (!dataset || !collectionId || !policy || !name || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1024 || !Number.isInteger(steps) || steps < 1 || steps > 10000000 || !Number.isInteger(logFreq) || logFreq < 1 || logFreq > steps || !Number.isInteger(saveFreq) || saveFreq < 1 || saveFreq > steps || !Number.isInteger(numWorkers) || numWorkers < 0 || numWorkers > 64 || !Number.isInteger(seed) || seed < 0) {
        res.status(400).json({ ok: false, error: "训练任务参数无效" });
        return;
    }
    try {
        const root = fs_1.default.realpathSync(datasetPath(dataset));
        const collection = JSON.parse(fs_1.default.readFileSync(path_1.default.join(collectionsDirectory(root), `${collectionId}.json`), "utf-8"));
        const episodes = collection.episodes.map((item) => item.episode);
        if (!episodes.length)
            throw new Error("训练选集没有 Episode");
        const id = `train-${Date.now().toString(36)}`;
        const outputDir = path_1.default.join(TRAINING_ROOT, "outputs", id);
        const command = [
            "-m", "lerobot.scripts.lerobot_train",
            `--dataset.repo_id=local/${dataset}`,
            `--dataset.root=${root}`,
            `--dataset.episodes=[${episodes.join(",")}]`,
            `--policy.type=${policy}`,
            `--output_dir=${outputDir}`,
            `--job_name=${name}`,
            `--policy.device=${device}`,
            "--policy.push_to_hub=false",
            "--wandb.enable=false",
            `--batch_size=${batchSize}`,
            `--steps=${steps}`,
            `--log_freq=${logFreq}`,
            `--save_freq=${saveFreq}`,
            `--num_workers=${numWorkers}`,
            `--seed=${seed}`,
        ];
        const job = {
            id, name, dataset, collection: collectionId, episodes, policy, device, batchSize, steps, logFreq, saveFreq, numWorkers, seed, attempts: 0,
            hostId, state: "draft", createdAt: new Date().toISOString(), startedAt: null, finishedAt: null,
            outputDir, command, exitCode: null, error: null, logs: [],
        };
        const jobs = readTrainingJobs();
        jobs.unshift(job);
        writeTrainingJobs(jobs);
        res.status(201).json({ ok: true, job });
    }
    catch (error) {
        res.status(404).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.post("/api/training/jobs/:job/start", (req, res) => {
    const jobs = readTrainingJobs();
    const job = jobs.find((item) => item.id === req.params.job);
    if (!job) {
        res.status(404).json({ ok: false, error: "找不到训练任务" });
        return;
    }
    if (job.state !== "draft" && job.state !== "failed") {
        res.status(409).json({ ok: false, error: "只有草稿或失败任务可以启动" });
        return;
    }
    if (job.state === "failed" && fs_1.default.existsSync(job.outputDir)) {
        res.status(409).json({ ok: false, error: "失败任务已有输出，请新建任务或使用 Checkpoint 续训" });
        return;
    }
    void trainingPreflight(job).then((preflight) => {
        if (!preflight.ready) {
            res.status(409).json({ ok: false, error: "启动前检查未通过", preflight });
            return;
        }
        try {
            startTrainingJob(job);
            res.json({ ok: true, job, preflight });
        }
        catch (error) {
            res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error), preflight });
        }
    }).catch((error) => res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) }));
});
app.get("/api/training/jobs/:job/preflight", async (req, res) => {
    const job = readTrainingJobs().find((item) => item.id === req.params.job);
    if (!job) {
        res.status(404).json({ ok: false, error: "找不到训练任务" });
        return;
    }
    try {
        res.json({ ok: true, ...await trainingPreflight(job) });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.get("/api/training/jobs/:job/cloud-spec", (req, res) => {
    const job = readTrainingJobs().find((item) => item.id === req.params.job);
    if (!job) {
        res.status(404).json({ ok: false, error: "找不到训练任务" });
        return;
    }
    const remoteRoot = `/data/lerobot/${job.dataset}`;
    const remoteOutput = `outputs/${job.id}`;
    const remoteCommand = job.command.map((argument) => argument.replace(`--dataset.root=${datasetPath(job.dataset)}`, `--dataset.root=${remoteRoot}`).replace(`--output_dir=${job.outputDir}`, `--output_dir=${remoteOutput}`));
    const spec = {
        schemaVersion: 1,
        provider: "generic-ssh",
        generatedAt: new Date().toISOString(),
        job: { id: job.id, name: job.name, policy: job.policy, device: job.device, batchSize: job.batchSize, steps: job.steps, numWorkers: job.numWorkers ?? 4, seed: job.seed ?? 1000 },
        dataset: { name: job.dataset, collection: job.collection, episodes: job.episodes, localRoot: datasetPath(job.dataset), remoteRoot, manifestUrl: `/api/datasets/${encodeURIComponent(job.dataset)}/collections/${encodeURIComponent(job.collection)}/snapshot` },
        resourceEstimate: estimateTrainingResources(job),
        sync: { exclude: [".lerobot-web"], command: ["rsync", "-a", "--exclude=.lerobot-web", `${datasetPath(job.dataset)}/`, `user@cloud-host:${remoteRoot}/`] },
        remote: { workingDirectory: remoteOutput, trainCommand: ["python3", ...remoteCommand], installHint: "在云主机安装与本地一致的 lerobot 版本及策略依赖；默认不上传 Hugging Face/WandB。" },
        notes: ["这是可审计的命令方案，不会连接云主机或上传数据。", "上传前请在云端校验 snapshot manifest fingerprint。"],
    };
    res.json({ ok: true, spec });
});
app.post("/api/training/jobs/:job/clone", (req, res) => {
    const source = readTrainingJobs().find((item) => item.id === req.params.job);
    if (!source) {
        res.status(404).json({ ok: false, error: "找不到训练任务" });
        return;
    }
    const id = `train-${Date.now().toString(36)}`;
    const outputDir = path_1.default.join(TRAINING_ROOT, "outputs", id);
    const command = [
        "-m", "lerobot.scripts.lerobot_train",
        `--dataset.repo_id=local/${source.dataset}`,
        `--dataset.root=${datasetPath(source.dataset)}`,
        `--dataset.episodes=[${source.episodes.join(",")}]`,
        `--policy.type=${source.policy}`,
        `--output_dir=${outputDir}`,
        `--job_name=${source.name} copy`,
        `--policy.device=${source.device}`,
        "--policy.push_to_hub=false", "--wandb.enable=false",
        `--batch_size=${source.batchSize}`, `--steps=${source.steps}`,
        `--log_freq=${source.logFreq ?? 200}`, `--save_freq=${source.saveFreq ?? Math.min(20000, source.steps)}`,
        `--num_workers=${source.numWorkers ?? 4}`, `--seed=${source.seed ?? 1000}`,
    ];
    const cloned = { ...source, id, name: `${source.name} copy`, state: "draft", createdAt: new Date().toISOString(), startedAt: null, finishedAt: null, outputDir, command, exitCode: null, error: null, logs: [], attempts: 0, archivedAt: null, bestAt: null };
    const jobs = readTrainingJobs();
    jobs.unshift(cloned);
    writeTrainingJobs(jobs);
    res.status(201).json({ ok: true, job: enrichTrainingJob(cloned) });
});
app.post("/api/training/jobs/:job/archive", (req, res) => {
    const job = readTrainingJobs().find((item) => item.id === req.params.job);
    if (!job) {
        res.status(404).json({ ok: false, error: "找不到训练任务" });
        return;
    }
    if (["running", "stopping"].includes(job.state)) {
        res.status(409).json({ ok: false, error: "运行中的任务不能归档" });
        return;
    }
    const archived = req.body?.archived !== false;
    const updated = updateTrainingJob(job.id, (current) => { current.archivedAt = archived ? new Date().toISOString() : null; });
    res.json({ ok: true, job: updated ? enrichTrainingJob(updated) : null });
});
app.post("/api/training/jobs/:job/best", (req, res) => {
    const jobs = readTrainingJobs();
    const job = jobs.find((item) => item.id === req.params.job);
    if (!job) {
        res.status(404).json({ ok: false, error: "找不到训练任务" });
        return;
    }
    if (job.state !== "completed") {
        res.status(409).json({ ok: false, error: "只有已完成任务可以标记为最佳 Run" });
        return;
    }
    const best = req.body?.best !== false;
    const now = new Date().toISOString();
    for (const item of jobs) {
        if (best && item.dataset === job.dataset && item.collection === job.collection && item.policy === job.policy)
            item.bestAt = null;
    }
    job.bestAt = best ? now : null;
    writeTrainingJobs(jobs);
    res.json({ ok: true, job: enrichTrainingJob(job) });
});
app.get("/api/training/jobs/:job/checkpoints/:checkpoint/integrity", async (req, res) => {
    const job = readTrainingJobs().find((item) => item.id === req.params.job);
    const checkpoint = job && trainingCheckpoints(job).find((item) => item.name === req.params.checkpoint);
    if (!job || !checkpoint) {
        res.status(404).json({ ok: false, error: "找不到 Checkpoint" });
        return;
    }
    if (!checkpoint.modelPath) {
        res.status(404).json({ ok: false, error: "Checkpoint 中没有 model.safetensors" });
        return;
    }
    try {
        res.json({ ok: true, algorithm: "sha256", hash: await fileSha256(checkpoint.modelPath), file: path_1.default.basename(checkpoint.modelPath), sizeBytes: fs_1.default.statSync(checkpoint.modelPath).size });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.post("/api/training/jobs/:job/checkpoints/:checkpoint/register", async (req, res) => {
    const job = readTrainingJobs().find((item) => item.id === req.params.job);
    const checkpoint = job && trainingCheckpoints(job).find((item) => item.name === req.params.checkpoint);
    if (!job || !checkpoint) {
        res.status(404).json({ ok: false, error: "找不到 Checkpoint" });
        return;
    }
    if (!checkpoint.modelPath) {
        res.status(409).json({ ok: false, error: "Checkpoint 中没有可登记的 model.safetensors" });
        return;
    }
    const models = readRegisteredModels();
    const existing = models.find((model) => model.jobId === job.id && model.checkpoint === checkpoint.name);
    if (existing) {
        res.status(409).json({ ok: false, error: `该 Checkpoint 已登记为 ${existing.name} v${existing.version}` });
        return;
    }
    const name = cleanShortText(req.body?.name, 80) || job.name;
    const notes = cleanShortText(req.body?.notes, 500);
    const version = Math.max(0, ...models.filter((model) => model.name === name).map((model) => model.version)) + 1;
    try {
        const now = new Date().toISOString();
        const model = {
            id: `model-${Date.now().toString(36)}`, name, version, jobId: job.id, checkpoint: checkpoint.name,
            step: checkpoint.step, policy: job.policy, dataset: job.dataset, collection: job.collection,
            modelPath: checkpoint.modelPath, sizeBytes: fs_1.default.statSync(checkpoint.modelPath).size,
            sha256: await fileSha256(checkpoint.modelPath), stage: "candidate", notes, createdAt: now, updatedAt: now,
        };
        models.unshift(model);
        writeRegisteredModels(models);
        res.status(201).json({ ok: true, model });
    }
    catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.patch("/api/training/models/:model", (req, res) => {
    const models = readRegisteredModels();
    const model = models.find((item) => item.id === req.params.model);
    if (!model) {
        res.status(404).json({ ok: false, error: "找不到已登记模型" });
        return;
    }
    const stages = ["candidate", "production", "archived"];
    const stage = typeof req.body?.stage === "string" && stages.includes(req.body.stage) ? req.body.stage : null;
    if (!stage) {
        res.status(400).json({ ok: false, error: "模型阶段无效" });
        return;
    }
    if (stage === "production") {
        for (const item of models)
            if (item.name === model.name && item.stage === "production") {
                item.stage = "candidate";
                item.updatedAt = new Date().toISOString();
            }
    }
    model.stage = stage;
    model.updatedAt = new Date().toISOString();
    writeRegisteredModels(models);
    res.json({ ok: true, model });
});
app.post("/api/training/jobs/:job/stop", (req, res) => {
    const child = trainingProcesses.get(req.params.job);
    if (!child) {
        res.status(409).json({ ok: false, error: "训练任务未运行" });
        return;
    }
    const job = updateTrainingJob(req.params.job, (current) => { current.state = "stopping"; });
    child.kill("SIGTERM");
    res.json({ ok: true, job });
});
app.post("/api/training/jobs/:job/resume", (req, res) => {
    const jobs = readTrainingJobs();
    const job = jobs.find((item) => item.id === req.params.job);
    if (!job) {
        res.status(404).json({ ok: false, error: "找不到训练任务" });
        return;
    }
    if (!["failed", "cancelled"].includes(job.state)) {
        res.status(409).json({ ok: false, error: "只有失败或已停止的任务可以续训" });
        return;
    }
    const checkpoint = trainingCheckpoints(job)[0];
    if (!checkpoint) {
        res.status(409).json({ ok: false, error: "没有可用 Checkpoint，无法续训" });
        return;
    }
    void trainingPreflight(job).then((preflight) => {
        if (!preflight.ready) {
            res.status(409).json({ ok: false, error: "启动前检查未通过", preflight });
            return;
        }
        try {
            job.command = ["-m", "lerobot.scripts.lerobot_train", `--config_path=${checkpoint.configPath}`, "--resume=true"];
            startTrainingJob(job);
            res.json({ ok: true, job: enrichTrainingJob(job), preflight });
        }
        catch (error) {
            res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error), preflight });
        }
    }).catch((error) => res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) }));
});
// Topic discovery is separate from a shared, continuously sampled one-second rate window.
const topicRateMonitor = new topicRateMonitor_1.TopicRateMonitor(ROS_PYTHON_PATH, path_1.default.join(BRIDGE_DIR, "topic_rates.py"));
const ROS_TOPIC_IGNORE = new Set(["/parameter_events", "/rosout", "/rosout_agg", "/tf_static", "/clock"]);
const isTopicName = (topic) => topic.startsWith("/")
    && [...topic].every((character) => character === "/" || /[0-9A-Za-z_]/.test(character));
app.get("/api/ros/topics", (_req, res) => {
    (0, child_process_1.execFile)("ros2", ["topic", "list", "-t"], { timeout: 10000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
            res.status(503).json({ ok: false, error: stderr.trim().split("\n").pop() || error.message });
            return;
        }
        const topics = stdout.split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => {
            const [name, type] = line.split(/\s+/);
            return { name, type: (type || "").replace(/^\[|\]$/g, "") };
        })
            .filter((topic) => topic.name.startsWith("/") && !ROS_TOPIC_IGNORE.has(topic.name))
            .sort((left, right) => left.name.localeCompare(right.name));
        res.json({ ok: true, topics });
    });
});
app.get("/api/ros/topic-rates", (req, res) => {
    const topics = String(req.query.topics || "").split(",")
        .map((topic) => topic.trim())
        .filter((topic) => /^\/[A-Za-z0-9_/]+$/.test(topic))
        .slice(0, 32);
    if (topics.length === 0) {
        res.status(400).json({ ok: false, error: "需要 topics 参数" });
        return;
    }
    try {
        res.setHeader("Cache-Control", "no-store");
        res.json({ ok: true, ...topicRateMonitor.read(topics) });
    }
    catch (error) {
        res.status(503).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
});
app.post("/api/recording/start", (req, res) => {
    if (recordingIsActive() || recorder?.isRunning()) {
        res.status(409).json({ ok: false, error: "录制任务已在运行" });
        return;
    }
    const dataset = cleanDatasetName(req.body.dataset);
    const task = typeof req.body.task === "string" ? req.body.task.trim() : "";
    const requestedTopics = Array.isArray(req.body.topics) ? req.body.topics : [];
    const recordTopics = [...new Set(requestedTopics
            .filter((topic) => typeof topic === "string" && isTopicName(topic)))];
    if (requestedTopics.length > 0 && recordTopics.length === 0) {
        res.status(400).json({ ok: false, error: "录制话题无效" });
        return;
    }
    if (recordTopics.length > 32) {
        res.status(400).json({ ok: false, error: "录制话题过多（最多 32 个）" });
        return;
    }
    const plannedEpisodes = Number(req.body.plannedEpisodes ?? 1);
    const requestedEpisodeTime = Number(req.body.episodeTime ?? 20);
    const episodeTime = Number.isInteger(requestedEpisodeTime) && requestedEpisodeTime > 0 ? requestedEpisodeTime : 20;
    const continuous = req.body.continuous === true;
    const resume = true;
    if (!dataset) {
        res.status(400).json({ ok: false, error: "数据集名称仅支持字母、数字、点、下划线和连字符（最多 64 字符）" });
        return;
    }
    if (!task || task.length > 200) {
        res.status(400).json({ ok: false, error: "任务描述不能为空且不能超过 200 字符" });
        return;
    }
    if (!Number.isInteger(plannedEpisodes) || plannedEpisodes < 1 || plannedEpisodes > 1000 || (!continuous && (!Number.isInteger(requestedEpisodeTime) || requestedEpisodeTime < 1 || requestedEpisodeTime > 3600))) {
        res.status(400).json({ ok: false, error: "计划轮数或单轮时长无效" });
        return;
    }
    const datasetDir = path_1.default.join(DATASET_ROOT, dataset);
    let existingEpisodes = [];
    try {
        existingEpisodes = fs_1.default.readdirSync(datasetDir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && /^episode_\d+$/.test(entry.name))
            .map((entry) => entry.name);
    }
    catch {
        existingEpisodes = [];
    }
    const nextIndex = existingEpisodes.reduce((max, name) => {
        const match = /^episode_(\d+)$/.exec(name);
        return match ? Math.max(max, parseInt(match[1], 10) + 1) : max;
    }, 0);
    const session = {
        dataset, task, nextEpisode: nextIndex, completedEpisodes: 0,
        plannedEpisodes, episodeTime, continuous, active: true,
        topics: recordTopics.length > 0 ? recordTopics : BAG_RECORD_TOPICS,
    };
    recordingSession = session;
    recordingStatus = {
        state: "preparing", dataset, task, startedAt: null,
        episode: nextIndex, path: null, error: null, plannedEpisodes,
        completedEpisodes: 0, episodeTime, continuous,
        resume, lastResult: null,
    };
    if (!startRecordingEpisode(session)) {
        res.status(409).json({ ok: false, error: recordingStatus.error || "无法启动录制" });
        return;
    }
    res.json({ ok: true, ...recordingStatus });
});
app.post("/api/recording/stop", (req, res) => {
    if (!requestRecordingSave()) {
        res.status(409).json({ ok: false, error: "当前没有可停止的录制任务" });
        return;
    }
    res.json({ ok: true, ...recordingStatus });
});
app.post("/api/recording/cancel", (req, res) => {
    if (!requestRecordingCancel()) {
        res.status(409).json({ ok: false, error: "当前没有可取消的录制任务" });
        return;
    }
    res.json({ ok: true, ...recordingStatus });
});
app.post("/api/recording/next", (req, res) => {
    if (!recordingSession?.active || !requestRecordingSave(true)) {
        res.status(409).json({ ok: false, error: "当前没有可结束并进入下一轮的录制" });
        return;
    }
    res.json({ ok: true, ...recordingStatus });
});
app.post("/api/recording/begin", (req, res) => {
    if (!requestRecordingBeginNext()) {
        res.status(409).json({ ok: false, error: "当前还不能开始下一轮，请等待复位完成" });
        return;
    }
    res.json({ ok: true, ...recordingStatus });
});
app.post("/api/recording/retry", (req, res) => {
    if (!requestRecordingRetry()) {
        res.status(409).json({ ok: false, error: "当前没有可重录的轮次" });
        return;
    }
    res.json({ ok: true, ...recordingStatus });
});
app.post("/api/recording/finish", (req, res) => {
    if (!requestRecordingFinish()) {
        res.status(409).json({ ok: false, error: "当前没有可结束的录制任务" });
        return;
    }
    res.json({ ok: true, ...recordingStatus });
});
// ===================== API =====================
// 串口检测
app.get("/api/ports", (req, res) => {
    try {
        // 分别检测 ACM 和 USB，避免某个 glob 无匹配导致 ls 返回非零
        const ports = [];
        try {
            const acm = (0, child_process_1.execSync)("ls -1 /dev/ttyACM* 2>/dev/null", { encoding: "utf-8" }).trim();
            if (acm)
                ports.push(...acm.split("\n").filter((p) => p.trim() !== ""));
        }
        catch { /* no ACM */ }
        try {
            const usb = (0, child_process_1.execSync)("ls -1 /dev/ttyUSB* 2>/dev/null", { encoding: "utf-8" }).trim();
            if (usb)
                ports.push(...usb.split("\n").filter((p) => p.trim() !== ""));
        }
        catch { /* no USB */ }
        ports.sort();
        res.json({ ports });
    }
    catch {
        res.json({ ports: [] });
    }
});
app.get("/api/cameras", (req, res) => {
    try {
        const detected = [...new Set([
                ...detectUsbCameraIndices(),
                activeCameraIndex,
                activeCameraIndex2,
            ].filter((index) => Number.isInteger(index) && index >= 0))].sort((a, b) => a - b);
        const cameras = fs_1.default.readdirSync("/dev").filter((name) => /^video\d+$/.test(name)).sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
            .map((name) => ({ index: Number(name.slice(5)), path: `/dev/${name}` }));
        res.json({
            cameras,
            active: {
                camera: activeCameraIndex,
                camera2: activeCameraIndex2,
                camera3: -1,
                camera4: -1,
            },
            detected,
            source: USE_ROS_CAMERA ? "ros" : "usb",
            switchable: !USE_ROS_CAMERA,
            capture: USE_ROS_CAMERA ? {
                topics: ["/camera1/preview/compressed", "/camera2/preview/compressed"],
                previewTopics: ["/camera1/preview/compressed", "/camera2/preview/compressed"],
                recordingTopics: BAG_CAMERA_RECORD_TOPICS,
            } : null,
            stream: { width: CAMERA_WIDTH, height: CAMERA_HEIGHT, fps: CAMERA_FPS, codec: "MJPG" },
        });
    }
    catch {
        res.json({
            cameras: [],
            active: { camera: -1, camera2: -1, camera3: -1, camera4: -1 },
            detected: [],
            switchable: false,
        });
    }
});
app.get("/api/self-check", (req, res) => {
    const followerId = typeof req.query.follower_id === "string" ? req.query.follower_id : "R12253102";
    const now = Date.now();
    const detected = [...new Set([
            ...detectUsbCameraIndices(),
            activeCameraIndex,
            activeCameraIndex2,
        ].filter((index) => Number.isInteger(index) && index >= 0))].sort((a, b) => a - b);
    let serialPorts = [];
    try {
        serialPorts = fs_1.default.readdirSync("/dev")
            .filter((name) => /^tty(?:ACM|USB)\d+$/.test(name))
            .sort()
            .map((name) => `/dev/${name}`);
    }
    catch { /* /dev unavailable */ }
    const legacyCalibrationPath = /^[A-Za-z0-9_-]+$/.test(followerId)
        ? path_1.default.join(process.env.HOME || "/root", ".lerobot", "calibration", "so101_follower", `${followerId}.json`)
        : "";
    const calibrationPath = fs_1.default.existsSync(FOLLOWER_CALIBRATION_FILE)
        ? FOLLOWER_CALIBRATION_FILE
        : legacyCalibrationPath;
    let calibrationValid = false;
    if (calibrationPath) {
        try {
            const calibration = JSON.parse(fs_1.default.readFileSync(calibrationPath, "utf-8"));
            const names = ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"];
            calibrationValid = names.every((name, index) => {
                const entry = calibration[name] || calibration[String(index + 1)];
                return Number.isInteger(entry?.id) && Number.isFinite(entry?.homing_offset)
                    && Number.isFinite(entry?.range_min) && Number.isFinite(entry?.range_max);
            });
        }
        catch { /* invalid or missing calibration */ }
    }
    const cameraStatus = (index, child, lastFrameAt, error, metrics) => ({
        index,
        detected: index >= 0 && detected.includes(index),
        processRunning: USE_ROS_CAMERA ? index >= 0 : Boolean(child?.isRunning()),
        frameFresh: lastFrameAt > 0 && now - lastFrameAt < 2000,
        lastFrameAgeMs: lastFrameAt > 0 ? now - lastFrameAt : null,
        error,
        metrics,
    });
    res.json({
        checkedAt: new Date(now).toISOString(),
        server: { ok: true, running: bridge ? bridge.isRunning() && !stopping : false, dataOnly: DATA_ONLY },
        capture: {
            storage: "lerobot-dataset",
        },
        follower: {
            ports: serialPorts,
            portPresent: serialPorts.length > 0,
            id: followerId,
            calibrationValid,
        },
        camerasDetected: detected,
        cameras: [
            cameraStatus(activeCameraIndex, cameraBridge, cameraLastFrameAt, cameraError, cameraMetrics),
            cameraStatus(activeCameraIndex2, cameraBridge2, camera2LastFrameAt, camera2Error, camera2Metrics),
        ],
    });
});
// 仅向已打开控制台的浏览器提供指定 Leader 的公开标定数据；ID 限制防止路径穿越。
app.get("/api/calibration/leader/:id", (req, res) => {
    const id = req.params.id;
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
        res.status(400).json({ ok: false, error: "无效的 Leader ID" });
        return;
    }
    const home = process.env.HOME || "/root";
    const files = [
        path_1.default.join(ROBOT_DRIVER_CALIBRATION_ROOT, "leader", `${id}.json`),
        path_1.default.join(home, ".cache", "huggingface", "lerobot", "calibration", "teleoperators", "so101_leader", `${id}.json`),
        path_1.default.join(home, ".lerobot", "calibration", "so101_leader", `${id}.json`),
    ];
    const file = files.find((candidate) => fs_1.default.existsSync(candidate));
    try {
        if (!file)
            throw new Error("calibration not found");
        res.json({ ok: true, calibration: JSON.parse(fs_1.default.readFileSync(file, "utf-8")) });
    }
    catch {
        res.status(404).json({ ok: false, error: `找不到 Leader 标定文件: ${id}` });
    }
});
app.get("/api/calibration/follower", (_req, res) => {
    try {
        const calibration = JSON.parse(fs_1.default.readFileSync(FOLLOWER_CALIBRATION_FILE, "utf-8"));
        res.json({ ok: true, calibration });
    }
    catch {
        res.status(404).json({ ok: false, error: "找不到 Follower 标定文件" });
    }
});
// 启动遥操作
app.post("/api/start", async (req, res) => {
    if (DATA_ONLY) {
        res.status(409).json({ ok: false, error: "当前为仅数据平台模式（DATA_ONLY=1），未连接机械臂；遥操作不可用" });
        return;
    }
    if (evaluationProcesses.size > 0) {
        res.status(409).json({ ok: false, error: "模型评估正在占用机械臂和摄像头" });
        return;
    }
    if (bridge && bridge.isRunning()) {
        res.status(400).json({ ok: false, error: stopping ? "正在停止，请稍候" : "已在运行中" });
        return;
    }
    const { follower_port = "/dev/ttyACM0", follower_id = "", leader_port = "/dev/ttyACM1", leader_id = "", 
    // 控制链路默认 60 FPS；状态观测仍由 CONTROL_OBSERVATION_FPS 独立限频。
    fps = 60, remote_leader = false, camera_index = -1, camera_fps = 15, } = req.body;
    if (remote_leader !== true) {
        res.status(400).json({ ok: false, error: "当前仅支持网页串口控制，请先在浏览器连接 Leader" });
        return;
    }
    const commandSource = "web";
    const requiresFollowerSerial = true;
    const requiresLeaderSerial = false;
    if (requiresFollowerSerial && (typeof follower_port !== "string" || !follower_port.startsWith("/dev/tty"))) {
        res.status(400).json({ ok: false, error: "Follower 串口无效" });
        return;
    }
    if (requiresFollowerSerial && (typeof follower_id !== "string" || !/^[A-Za-z0-9_-]+$/.test(follower_id))) {
        res.status(400).json({ ok: false, error: "Follower ID 无效" });
        return;
    }
    if (requiresLeaderSerial && (typeof leader_port !== "string" || !leader_port.startsWith("/dev/tty"))) {
        res.status(400).json({ ok: false, error: "Leader 串口无效" });
        return;
    }
    if (requiresLeaderSerial && (typeof leader_id !== "string" || !/^[A-Za-z0-9_-]+$/.test(leader_id))) {
        res.status(400).json({ ok: false, error: "Leader ID 无效" });
        return;
    }
    if (!Number.isInteger(fps) || fps < 1 || fps > 60) {
        res.status(400).json({ ok: false, error: "FPS 必须是 1-60 之间的整数" });
        return;
    }
    if (!USE_ROS2_CONTROL) {
        // 驱动侧的急停是锁存的：开始控制前先显式解除，避免上一次急停后无法动作。
        await releaseDriverTorque(false).catch((error) => {
            console.warn("[Control] 解除驱动急停失败:", error instanceof Error ? error.message : String(error));
        });
    }
    if (hardwareReleased) {
        try {
            if (USE_ROS2_CONTROL) {
                if (hardwareNeedsActivation)
                    await setHardwareComponentState("active");
                await setManualControllersActive();
            }
            hardwareReleased = false;
            hardwareNeedsActivation = false;
        }
        catch (error) {
            res.status(503).json({ ok: false, error: `无法恢复电机扭矩: ${error instanceof Error ? error.message : String(error)}` });
            return;
        }
    }
    if (ENABLE_CAMERA && Number.isInteger(camera_index) && camera_index >= 0 && camera_index !== activeCameraIndex) {
        startCamera(camera_index);
    }
    const manualSlewScale = WEB_MANUAL_SLEW_SCALE;
    const controlBridgeArgs = [
        ...ROS_BRIDGE_ARGS,
        "--ros-args", "-p", `manual_slew_scale:=${manualSlewScale.toFixed(1)}`,
        "-p", `command_timeout:=${WEB_CONTROL_COMMAND_TIMEOUT.toFixed(1)}`,
    ];
    console.log(`[Server] 启动 ROS2 控制桥 (${commandSource}, slew=${manualSlewScale}x, timeout=${WEB_CONTROL_COMMAND_TIMEOUT.toFixed(1)}s): ${ROS_BRIDGE_COMMAND} ${controlBridgeArgs.join(" ")}`);
    if (telemetryBridge?.isRunning())
        telemetryBridge.stop();
    telemetryBridge = null;
    const startedBridge = new robotBridge_1.RobotBridge(ROS_BRIDGE_COMMAND, controlBridgeArgs, CONTROL_PYTHON_PATH, true);
    startedBridge.on("log", ({ level, message }) => {
        const normalizedLevel = level === "error" || level === "stderr" ? "error" : level === "warn" ? "warn" : "info";
        persistRuntimeLog("teleop", normalizedLevel, message);
        broadcastControl({ type: "bridge_log", source: "teleop", level: normalizedLevel, message });
    });
    bridge = startedBridge;
    stopping = false;
    remoteLeaderActive = commandSource === "web";
    activeControlSource = "web";
    latestObservation = null;
    latestObservationAt = 0;
    startedBridge.on("message", (msg) => {
        if (handleRosCameraFrame(msg))
            return;
        switch (msg.type) {
            case "teleop_observation":
                latestObservation = msg;
                latestObservationAt = Date.now();
                broadcastControl(msg);
                break;
            case "control_timeout":
                // bridge 超时后已卸载位置控制器（扭矩断开），这里同步结束控制会话，
                // 让前端回到停止态，而不是继续显示"控制中"。
                console.warn("[Server] 控制指令超时，结束本次控制会话");
                broadcastControl({ type: "control_timeout", timeout_s: msg.timeout_s });
                stopTeleop("bridge指令超时");
                break;
            case "capture_sample":
                break;
            default:
                console.log(`[Server] 未知消息类型: ${msg.type}`);
        }
    });
    startedBridge.on("exit", (code, errorLine) => {
        console.log(`[Server] 遥操作进程退出 (code=${code})`);
        // 旧进程的退出不能影响之后启动的新进程。
        if (bridge === startedBridge) {
            const wasRequested = stopping;
            bridge = null;
            stopping = false;
            remoteLeaderActive = false;
            activeControlSource = null;
            // 非用户主动停止且带非零退出码，说明 Python 侧崩溃；把报错原因推给前端弹窗提示。
            const crashError = !wasRequested && code !== 0 ? errorLine || `进程异常退出 (code=${code})` : null;
            broadcastControl({ type: "stopped", error: crashError });
            setTimeout(startTelemetryBridge, 500).unref();
        }
    });
    startedBridge.on("error", (err) => {
        console.error(`[Server] 桥接错误:`, err);
    });
    startedBridge.start();
    broadcastControl({ type: "status", running: true });
    res.json({ ok: true, msg: "遥操作已启动" });
});
// Motor workspace fallback: send one complete pose over HTTP when a browser
// cannot keep its control WebSocket open. The real-time path remains the C++
// ROS2 bridge managed by RobotBridge.
app.post("/api/action", (req, res) => {
    if (!bridge?.isRunning() || activeControlSource !== "web" || stopping) {
        res.status(409).json({ ok: false, error: "手动控制链路未启用" });
        return;
    }
    const joints = req.body?.joints;
    const names = ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"];
    if (!joints || typeof joints !== "object" || names.some((name) => typeof joints[name] !== "number" || !Number.isFinite(joints[name]))) {
        res.status(400).json({ ok: false, error: "需要六个有效的关节目标值" });
        return;
    }
    bridge.send({ type: "action", joints, seq: Date.now() });
    const user = req.authUser;
    const audit = {
        active: false, startedAt: 0, lastActionAt: 0, timer: null,
        channel: "HTTP", user: auditUserLabel(user), ip: requestClientIp(req),
    };
    recordMotion(audit);
    res.json({ ok: true });
});
// 停止遥操作
app.post("/api/stop", (req, res) => {
    if (!stopTeleop()) {
        res.json({ ok: true, alreadyStopped: true });
        return;
    }
    res.json({ ok: true });
});
function releaseDriverTorque(engage = true) {
    return new Promise((resolve, reject) => {
        (0, child_process_1.execFile)("ros2", ["topic", "pub", "--once", "/so101/estop", "std_msgs/msg/Bool", `{data: ${engage}}`], { timeout: 5000, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
            if (error) {
                reject(new Error(stderr.trim().split("\n").pop() || error.message));
                return;
            }
            resolve();
        });
    });
}
app.post("/api/emergency-release", async (_req, res) => {
    stopTeleop("用户急停释力");
    if (!USE_ROS2_CONTROL) {
        try {
            await releaseDriverTorque();
            hardwareReleased = true;
            hardwareNeedsActivation = false;
            broadcastControl({ type: "status", running: false });
            res.json({ ok: true, released: true, method: "driver_estop" });
        }
        catch (error) {
            res.status(503).json({
                ok: false,
                error: "急停失败: " + (error instanceof Error ? error.message : String(error)),
            });
        }
        return;
    }
    let directError = null;
    try {
        // The direct command is the emergency action. Do it before asking ROS to
        // transition lifecycle state, because ROS discovery may be unavailable.
        disableFollowerTorqueDirectly();
        hardwareReleased = true;
        hardwareNeedsActivation = true;
        broadcastControl({ type: "status", running: false });
        res.json({ ok: true, released: true, method: "direct_serial" });
    }
    catch (error) {
        directError = error instanceof Error ? error : new Error(String(error));
    }
    if (directError) {
        try {
            await setHardwareComponentState("inactive");
            hardwareReleased = true;
            hardwareNeedsActivation = true;
            broadcastControl({ type: "status", running: false });
            res.json({ ok: true, released: true, method: "ros_fallback" });
        }
        catch (rosError) {
            res.status(503).json({ ok: false, error: `直接串口释力失败: ${directError.message}; ROS 兜底也失败: ${rosError instanceof Error ? rosError.message : String(rosError)}` });
        }
        return;
    }
    // Release has already been sent. Keep ROS cleanup asynchronous so service
    // discovery delays can never delay the emergency-stop response.
    if (USE_ROS2_CONTROL) {
        void setHardwareComponentState("inactive").catch((error) => {
            console.warn(`[Emergency] ROS lifecycle cleanup failed after direct release: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
});
// 状态查询
app.get("/api/status", (req, res) => {
    res.json({
        running: bridge ? bridge.isRunning() && !stopping : false,
        clients: clients.size,
        controlBackend: "ros2",
        commandSource: activeControlSource === "web" ? "web" : "com",
        rtc: { enabled: rtcGateway.isEnabled(), peers: rtcGateway.peerCount() },
    });
});
app.get("/api/rtc/config", (_req, res) => {
    res.json({
        enabled: rtcGateway.isEnabled(),
        videoEnabled: rtcGateway.isVideoEnabled(),
        iceServers: RTC_ICE_SERVERS,
        channels: {
            control: "robot-control-v1",
            state: "robot-state-v1",
            video: "robot-video-v1",
            safety: "robot-safety-v1",
        },
    });
});
app.post("/api/rtc/offer", async (req, res) => {
    try {
        const user = req.authUser;
        rtcMotionAudit = {
            active: false, startedAt: 0, lastActionAt: 0, timer: null,
            channel: "WebRTC", user: auditUserLabel(user), ip: requestClientIp(req),
        };
        const answer = await rtcGateway.acceptOffer(req.body);
        res.json(answer);
    }
    catch (error) {
        res.status(rtcGateway.isEnabled() ? 400 : 503).json({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
        });
    }
});
// 切换摄像头
app.post("/api/camera/switch", (req, res) => {
    if (evaluationProcesses.size > 0) {
        res.status(409).json({ ok: false, error: "模型评估期间不能切换摄像头" });
        return;
    }
    if (recordingIsActive()) {
        res.status(409).json({ ok: false, error: "录制期间不能切换摄像头" });
        return;
    }
    if (USE_ROS_CAMERA) {
        res.status(409).json({ ok: false, error: "ROS 相机模式下设备映射由启动参数决定，请修改 ROS_CAMERA1_DEVICE/ROS_CAMERA2_DEVICE 后重启" });
        return;
    }
    const { view, index } = req.body;
    if (view !== "camera" && view !== "camera2") {
        res.status(400).json({ ok: false, error: "view 必须是 camera 或 camera2" });
        return;
    }
    if (!Number.isInteger(index) || index < 0) {
        res.status(400).json({ ok: false, error: "index 必须是正整数" });
        return;
    }
    if (view === "camera") {
        startCamera(index);
    }
    else {
        startCamera2(index);
    }
    res.json({ ok: true, view, index, active: view === "camera" ? activeCameraIndex : activeCameraIndex2 });
});
// MJPEG 流端点
app.get("/video/camera", (req, res) => {
    streamManager.handleStream("camera", req, res);
});
app.get("/video/camera2", (req, res) => {
    streamManager.handleStream("camera2", req, res);
});
app.get("/video/camera3", (req, res) => {
    streamManager.handleStream("camera3", req, res);
});
app.get("/video/camera4", (req, res) => {
    streamManager.handleStream("camera4", req, res);
});
// 健康检查
app.get("/health", (req, res) => {
    res.json({
        status: "ok",
        bridge_running: bridge ? bridge.isRunning() && !stopping : false,
        clients_connected: clients.size,
        has_observation: latestObservation !== null,
    });
});
// 未知 API 必须返回 JSON 404，不能落入 SPA fallback 后返回 index.html。
app.use("/api", (req, res) => {
    res.status(404).json({ ok: false, error: `API 不存在: ${req.method} ${req.originalUrl}` });
});
// Studio 作为独立页面托管；它通过 ?manifest= 同源读取平台数据。
app.use("/studio", express_1.default.static(STUDIO_DIST, {
    index: "index.html",
    setHeaders: (res, filePath) => {
        if (filePath.endsWith("index.html"))
            res.setHeader("Cache-Control", "no-store, must-revalidate");
    },
}));
app.get("/studio/*splat", (_req, res) => {
    const indexFile = path_1.default.join(STUDIO_DIST, "index.html");
    if (fs_1.default.existsSync(indexFile)) {
        res.setHeader("Cache-Control", "no-store, must-revalidate");
        res.sendFile(indexFile);
    }
    else {
        res.status(503).json({ ok: false, error: "Studio 尚未构建" });
    }
});
// serve 前端静态文件 (生产模式)。index.html 禁止缓存，避免浏览器一直加载旧的 bundle；
// 带内容哈希的 assets 才能长期缓存。
app.use(express_1.default.static(FRONTEND_DIST, {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith("index.html")) {
            res.setHeader("Cache-Control", "no-store, must-revalidate");
        }
        else if (/assets[\\/].+-\w{8,}\.(?:js|css)$/.test(filePath)) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        }
    },
}));
// SPA fallback (前端未构建时返回提示，不报 404)
app.use((req, res) => {
    const indexFile = path_1.default.join(FRONTEND_DIST, "index.html");
    if (require("fs").existsSync(indexFile)) {
        res.setHeader("Cache-Control", "no-store, must-revalidate");
        res.sendFile(indexFile);
    }
    else {
        res.json({
            status: "ok",
            message: "前端未构建，开发模式请访问 http://localhost:5173",
            api: ["/api/ports", "/api/start", "/api/stop", "/api/status", "/health", "/ws/control", "/ws/stream"],
        });
    }
});
// ===================== WebSocket =====================
controlWss.on("connection", async (ws, request) => {
    const session = await authSession(request);
    if (!session) {
        ws.close(1008, "Unauthorized");
        return;
    }
    const user = auditUserLabel(session.user);
    const ip = requestClientIp(request);
    const connectedAt = Date.now();
    const motionAudit = {
        active: false, startedAt: 0, lastActionAt: 0, timer: null,
        channel: "WebSocket", user, ip,
    };
    // One account owns one control console. Revoking the previous browser's
    // session prevents its automatic WebSocket reconnect from taking control
    // back after a second LAN computer signs in.
    const revokedSessions = robotAuth?.revokeOtherSessions(session.user.id, session.session.id) || 0;
    for (const [existing, userId] of controlClientUsers) {
        if (userId === session.user.id)
            existing.close(1008, "该账号已在另一台设备登录");
    }
    if (revokedSessions > 0)
        rtcGateway.disconnectAllPeers();
    console.log("[Server] 新控制客户端连接");
    persistAuditLog(`用户连接控制台；用户=${user}；角色=${session.user.role || "viewer"}；IP=${ip}；已撤销会话=${revokedSessions}`);
    clients.add(ws);
    controlClientUsers.set(ws, session.user.id);
    if (controlDisconnectTimer) {
        clearTimeout(controlDisconnectTimer);
        controlDisconnectTimer = null;
    }
    // 发送当前状态
    ws.send(JSON.stringify({ type: "status", running: bridge ? bridge.isRunning() && !stopping : false }));
    ws.send(JSON.stringify({ type: "recording_status", ...recordingStatus }));
    // 发送最新 observation
    if (latestObservation) {
        ws.send(JSON.stringify(latestObservation));
    }
    ws.on("message", (data) => {
        try {
            const msg = JSON.parse(data.toString());
            if (msg.type === "action" && bridge?.isRunning() && activeControlSource === "web" && !stopping) {
                bridge.send(msg);
                recordMotion(motionAudit);
            }
            else if (msg.type === "ping") {
                // 用于前端估算浏览器与本机时钟偏差，从而修正跨进程时间戳算出的延迟显示。
                ws.send(JSON.stringify({ type: "pong", clientTs: msg.ts, serverTs: Date.now() }));
            }
        }
        catch (err) {
            console.error("[Server] 解析客户端消息失败:", err);
        }
    });
    ws.on("close", () => {
        console.log("[Server] 控制客户端断开");
        finishMotionAudit(motionAudit);
        persistAuditLog(`用户断开控制台；用户=${user}；IP=${ip}；在线=${Math.max(0, Math.round((Date.now() - connectedAt) / 1000))}秒`);
        clients.delete(ws);
        controlClientUsers.delete(ws);
        if (activeControlSource === "web" && clients.size === 0 && rtcGateway.peerCount() === 0 && !controlDisconnectTimer) {
            // 页面刷新和 Wi-Fi 瞬断会很快重连；给短暂宽限期，持续断开才安全停机。
            controlDisconnectTimer = setTimeout(() => {
                controlDisconnectTimer = null;
                if (activeControlSource === "web" && clients.size === 0 && rtcGateway.peerCount() === 0 && stopTeleop()) {
                    console.warn("[Server] 远程 Leader 控制连接持续断开，已自动停止遥操作");
                }
            }, CONTROL_DISCONNECT_GRACE_MS);
            controlDisconnectTimer.unref();
        }
    });
});
streamWss.on("connection", (ws) => {
    console.log("[Server] 新推流客户端连接");
    const state = { ws, pending: new Map() };
    streamClients.set(ws, state);
    ws.on("message", (data) => {
        try {
            const message = JSON.parse(data.toString());
            if (message.type === "frame_ack" && Number.isInteger(message.camera)) {
                const pending = state.pending.get(message.camera);
                if (!pending)
                    return;
                if (pending.count <= 1)
                    state.pending.delete(message.camera);
                else
                    pending.count -= 1;
            }
        }
        catch {
            // Ignore non-control messages on the binary video socket.
        }
    });
    ws.on("close", () => streamClients.delete(ws));
});
function broadcastControl(msg) {
    const data = JSON.stringify(msg);
    rtcGateway.broadcastControl(msg);
    for (const client of clients) {
        if (client.readyState === ws_1.WebSocket.OPEN) {
            client.send(data);
        }
    }
}
// 二进制推流帧格式: [1 字节类型][8 字节 timestamp(float64, 秒)][JPEG 字节]。
// 避免 base64 + JSON 包装：既减少 ~33% 体积，也省去客户端 JSON.parse/base64 解码开销。
const STREAM_TYPE_CAMERA = 1;
const STREAM_TYPE_CAMERA2 = 2;
function broadcastBinaryFrame(streamType, ts, jpeg) {
    const header = Buffer.alloc(9);
    header.writeUInt8(streamType, 0);
    header.writeDoubleLE(ts, 1);
    const frame = Buffer.concat([header, jpeg]);
    rtcGateway.broadcastFrame(frame);
    const now = Date.now();
    for (const state of streamClients.values()) {
        const client = state.ws;
        if (client.readyState === ws_1.WebSocket.OPEN) {
            // 每路最多保留一个未确认帧。慢客户端降低帧率，但不会播放旧画面。
            const pending = state.pending.get(streamType);
            if (pending && now - pending.lastSentAt >= 2000)
                state.pending.delete(streamType);
            else if (pending && pending.count >= 1)
                continue;
            if (client.bufferedAmount > 32 * 1024)
                continue;
            if (pending) {
                pending.count += 1;
                pending.lastSentAt = now;
            }
            else {
                state.pending.set(streamType, { count: 1, lastSentAt: now });
            }
            try {
                client.send(frame, { binary: true, compress: false });
            }
            catch {
                const failed = state.pending.get(streamType);
                if (failed && failed.count <= 1)
                    state.pending.delete(streamType);
                else if (failed)
                    failed.count -= 1;
            }
        }
    }
}
// ===================== 启动 =====================
void (0, auth_1.initializeRobotAuth)(DATASET_ROOT, PORT).then((auth) => {
    robotAuth = auth;
    server.listen(PORT, "0.0.0.0", () => {
        const scheme = USE_HTTPS ? "https" : "http";
        const websocketScheme = USE_HTTPS ? "wss" : "ws";
        console.log(`[Robot Server] 监听在 ${scheme}://0.0.0.0:${PORT}`);
        console.log(`[Robot Server] 控制 WebSocket: ${websocketScheme}://0.0.0.0:${PORT}/ws/control`);
        console.log(`[Robot Server] 推流 WebSocket: ${websocketScheme}://0.0.0.0:${PORT}/ws/stream`);
        console.log(`[Robot Server] 摄像头1: ${scheme}://0.0.0.0:${PORT}/video/camera`);
        console.log(`[Robot Server] 摄像头2: ${scheme}://0.0.0.0:${PORT}/video/camera2`);
        console.log(`[Robot Server] API: /api/ports /api/start /api/stop /api/status`);
        startTelemetryBridge();
    });
}).catch((error) => {
    console.error("[Auth] 初始化失败，服务未启动:", error);
    process.exitCode = 1;
});
function shutdown() {
    if (shuttingDown)
        return;
    shuttingDown = true;
    console.log("[Robot Server] 退出中...");
    if (bridge)
        bridge.stop();
    if (telemetryBridge)
        telemetryBridge.stop();
    void rtcGateway.close();
    if (cameraBridge)
        cameraBridge.stop();
    if (cameraBridge2)
        cameraBridge2.stop();
    if (recorder)
        recorder.stop();
    for (const child of trainingProcesses.values())
        child.kill("SIGTERM");
    for (const child of evaluationProcesses.values())
        child.kill("SIGTERM");
    topicRateMonitor.close();
    if (controlDisconnectTimer)
        clearTimeout(controlDisconnectTimer);
    for (const client of clients)
        client.close();
    controlClientUsers.clear();
    server.close();
    process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
