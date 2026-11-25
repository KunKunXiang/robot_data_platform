<template>
  <div class="recording-panel">
    <div class="heading">
      <div><h2>数据录制</h2><small>按任务组织多轮数据采集</small></div>
      <span class="state" :class="recording.state"><i></i>{{ stateText }}</span>
    </div>

    <template v-if="!active">
      <label>数据集名称<input v-model.trim="form.dataset" :disabled="busy" placeholder="so101_pick_cube" maxlength="64" /></label>
      <label>任务描述<input v-model.trim="form.task" :disabled="busy" placeholder="抓取方块并放入盒中" maxlength="200" /></label>
      <div class="row-fields">
        <label>计划轮数<input v-model.number="form.plannedEpisodes" :disabled="busy" type="number" min="1" max="1000" /></label>
        <label>每轮上限（秒）<input v-model.number="form.episodeTime" :disabled="busy || form.continuous" type="number" min="1" max="3600" /></label>
      </div>
      <label class="continuous-option"><input v-model="form.continuous" type="checkbox" :disabled="busy" />单轮不限时</label>

      <section class="topic-block" aria-label="录制话题选择">
        <div class="topic-head">
          <div class="topic-heading"><span>录制话题</span><span class="topic-count">已选 {{ selectedTopics.length }}</span></div>
          <span class="topic-auto"><i aria-hidden="true"></i>每秒更新</span>
        </div>
        <div class="topic-search">
          <Search aria-hidden="true" />
          <input v-model="topicQuery" type="search" placeholder="搜索话题名称或用途" aria-label="搜索录制话题" />
        </div>
        <div v-if="topicGroups.length" class="topic-list">
          <section v-for="group in topicGroups" :key="group.id" class="topic-group" :aria-label="group.label">
            <div class="topic-group-heading"><h3>{{ group.label }}</h3><span>{{ group.selected }} / {{ group.rows.length }} 已选</span></div>
            <div class="topic-options">
              <label v-for="topic in group.rows" :key="topic.name" class="topic-option" :class="{ selected: selectedTopics.includes(topic.name) }">
                <input v-model="selectedTopics" type="checkbox" :value="topic.name" :disabled="busy" :aria-label="topic.name" />
                <span class="topic-copy">
                  <span class="topic-option-head"><strong>{{ topicTitle(topic.name) }}</strong><span class="topic-rate" :class="{ silent: topic.hz < 1 }"><i aria-hidden="true"></i>{{ topic.hz >= 1 ? topic.hz.toFixed(1) + " Hz" : "等待数据" }}</span></span>
                  <code class="topic-path" :title="topic.type || topic.name">{{ topic.name }}</code>
                </span>
              </label>
            </div>
          </section>
        </div>
        <p v-else class="topic-empty">{{ topicQuery ? "没有匹配的话题，试试其他关键词" : topicsLoading ? "正在扫描话题并测量频率…" : topicsError || "暂未发现 ROS 话题" }}</p>
        <p v-if="topicsError && topicRows.length" class="topic-update-error">速率更新失败，已保留当前选择</p>
      </section>
      <p v-if="recording.error" class="error">{{ recording.error }}</p>
      <p v-else-if="recording.lastResult === 'saved'" class="saved">已保存 {{ recording.completedEpisodes }} 轮</p>
      <p v-else-if="recording.lastResult === 'discarded'" class="task">当前轮已丢弃，之前已保存的轮次保留</p>
      <p v-else class="workflow-note">直接录制所选 ROS 话题，无需启动遥操作；暂无数据的话题会等待发布。</p>
      <button class="record" :disabled="busy || !valid" @click="$emit('start', { ...form, topics: [...selectedTopics] })"><span>●</span>开始采集任务</button>
    </template>

    <template v-else>
      <div class="progress"><div><strong>{{ recording.completedEpisodes }}</strong><span> / {{ recording.plannedEpisodes }} 轮已保存</span></div><div class="progress-track"><i :style="{ width: `${progress}%` }"></i></div></div>
      <div v-if="recording.state === 'ready'" class="reset-card ready-card"><strong>第 {{ recording.episode }} 轮已就绪</strong><span>手动复位完成后，按键盘 ← 或点击按钮开始录制</span></div>
      <div v-else class="counter"><strong>{{ elapsed }}</strong><span>秒</span><small>{{ phaseText }}</small></div>
      <p class="task"><b>{{ recording.dataset }}</b><br />{{ recording.task }}</p>
      <div class="actions">
        <button class="discard" :disabled="busy || recording.state === 'saving'" @click="$emit('cancel')">{{ recording.state === 'ready' ? '结束采集' : '丢弃并结束' }}</button>
        <button class="retry" :disabled="busy || recording.state !== 'recording'" @click="$emit('retry')">重录本轮</button>
      </div>
      <div class="actions main-actions">
        <button class="finish" :disabled="busy || !['recording', 'ready'].includes(recording.state)" @click="$emit('finish')">结束任务</button>
        <button v-if="recording.state === 'ready'" class="save begin" :disabled="busy" @click="$emit('begin')">{{ recording.lastResult === 'discarded' ? '重录本轮 ←' : '开始下一轮 ←' }}</button>
        <button v-else class="save" :disabled="busy || recording.state !== 'recording'" @click="$emit('next')">{{ recording.continuous ? '结束本轮 →' : '提前结束本轮 →' }}</button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { Search } from "@element-plus/icons-vue";
import type { RecordingStatus } from "../composables/useWebSocket";

const props = defineProps<{ recording: RecordingStatus; busy: boolean }>();
const emit = defineEmits<{
  start: [config: { dataset: string; task: string; plannedEpisodes: number; episodeTime: number; continuous: boolean; topics: string[] }];
  next: [];
  begin: [];
  retry: [];
  finish: [];
  cancel: [];
}>();

const form = reactive({ dataset: "so101_dataset", task: "", plannedEpisodes: 10, episodeTime: 20, continuous: false });
const active = computed(() => ["preparing", "recording", "saving", "ready"].includes(props.recording.state));
const valid = computed(() => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(form.dataset)
  && form.task.length > 0
  && selectedTopics.value.length > 0
  && Number.isInteger(form.plannedEpisodes) && form.plannedEpisodes >= 1 && form.plannedEpisodes <= 1000
  && (form.continuous || (Number.isInteger(form.episodeTime) && form.episodeTime >= 1 && form.episodeTime <= 3600))
);

// Discover topics periodically; poll the shared one-second rate window every second.
const DEFAULT_RECORD_TOPICS = [
  "/joint_states",
  "/arm_position_controller/commands",
  "/gripper_position_controller/commands",
  "/camera1/image_h264",
  "/camera2/image_h264",
  "/camera3/image_h264",
  "/camera4/image_h264",
  // 双目相机内参由 camera_tools 发布，回放/转换时用于去畸变，默认一起录制。
  "/left/camera_info",
  "/right/camera_info",
];
type TopicRow = { name: string; type: string; hz: number };
const topicRows = ref<TopicRow[]>([]);
const selectedTopics = ref<string[]>([...DEFAULT_RECORD_TOPICS]);
const topicsLoading = ref(false);
const topicsError = ref("");

const topicQuery = ref("");
const topicGroupDefinitions = [
  { id: "capture", label: "相机数据" },
  { id: "control", label: "关节与控制" },
  { id: "preview", label: "预览画面" },
  { id: "other", label: "标定与状态" },
];

function topicGroup(topic: TopicRow): string {
  if (topic.name.includes("/preview/")) return "preview";
  if (topic.name === "/joint_states" || topic.name.endsWith("/commands")) return "control";
  if (!topic.name.includes("/calibration/") && (topic.type.endsWith("/Image") || topic.type.endsWith("/CompressedImage") || /^\/camera\d+\/image/.test(topic.name))) return "capture";
  return "other";
}

function topicTitle(name: string): string {
  const known: Record<string, string> = {
    "/joint_states": "关节状态反馈",
    "/arm_position_controller/commands": "机械臂控制指令",
    "/gripper_position_controller/commands": "夹爪控制指令",
    "/so101/estop": "急停状态",
  };
  if (known[name]) return known[name];
  const camera = /^\/camera(\d+)\//.exec(name);
  if (camera) {
    const kind = name.includes("/preview/") ? "预览画面" : name.includes("depth") ? "深度图像" : name.endsWith("/image_h264") ? "H264 视频" : name.endsWith("/compressed") ? "压缩图像" : "原始图像";
    return `相机 ${camera[1]} · ${kind}`;
  }
  const side = name.startsWith("/left/") ? "左目" : name.startsWith("/right/") ? "右目" : "";
  if (side && name.endsWith("/camera_info")) return `${side} · 相机参数`;
  if (side && name.includes("/calibration/")) return `${side} · 标定图像`;
  return "其他话题";
}

const topicGroups = computed(() => {
  const query = topicQuery.value.trim().toLowerCase();
  const rows = topicRows.value.filter((topic) => !query || `${topic.name} ${topicTitle(topic.name)}`.toLowerCase().includes(query));
  const selected = new Set(selectedTopics.value);
  return topicGroupDefinitions.map((group) => {
    const grouped = rows.filter((topic) => topicGroup(topic) === group.id);
    return { ...group, rows: grouped, selected: grouped.filter((topic) => selected.has(topic.name)).length };
  }).filter((group) => group.rows.length > 0);
});

let lastTopicDiscovery = 0;
async function loadRecordingDefaults() {
  const initialSelection = selectedTopics.value.join("\n");
  try {
    const response = await fetch("/api/cameras");
    const data = await response.json();
    const cameras = data.capture?.recordingTopics;
    if (response.ok && Array.isArray(cameras) && cameras.length > 0
      && cameras.every((topic: unknown) => typeof topic === "string" && topic.startsWith("/"))
      && !props.busy && !active.value && selectedTopics.value.join("\n") === initialSelection) {
      selectedTopics.value = [...new Set([
        ...DEFAULT_RECORD_TOPICS.filter((topic) => !/^\/camera\d+\/image/.test(topic)),
        ...cameras as string[],
      ])];
    }
  } catch { /* Keep the H264 defaults if camera configuration is unavailable. */ }
  await refreshTopics();
}

async function refreshTopics() {
  if (topicsLoading.value) return;
  topicsLoading.value = true;
  topicsError.value = "";
  try {
    let candidates = topicRows.value.map(({ name, type }) => ({ name, type }));
    if (!lastTopicDiscovery || Date.now() - lastTopicDiscovery >= 10000) {
      const listResponse = await fetch("/api/ros/topics");
      const list = await listResponse.json();
      if (!listResponse.ok || !list.ok) throw new Error(list.error || "无法获取话题列表");
      candidates = (list.topics || []).slice(0, 24);
      lastTopicDiscovery = Date.now();
    }
    let rates: Record<string, { hz: number }> = {};
    if (candidates.length > 0) {
      const names = candidates.map((topic) => topic.name).join(",");
      const rateResponse = await fetch(`/api/ros/topic-rates?topics=${encodeURIComponent(names)}&seconds=1`);
      const rateData = await rateResponse.json();
      if (!rateResponse.ok || !rateData.ok) throw new Error(rateData.error || "无法更新话题频率");
      rates = rateData.rates || {};
    }
    const rows = candidates.map((topic) => ({ ...topic, hz: rates[topic.name]?.hz ?? 0 }));
    const known = new Set(rows.map((topic) => topic.name));
    // rosbag can subscribe before a publisher appears. Keep the user's selection.
    for (const name of selectedTopics.value) {
      if (!known.has(name)) rows.push({ name, type: "", hz: 0 });
    }
    topicRows.value = rows;
  } catch (cause) {
    topicsError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    topicsLoading.value = false;
  }
}

const now = ref(Date.now());
const stoppedAt = ref<number | null>(null);
let tickTimer: ReturnType<typeof setInterval> | null = null;
function onEpisodeKey(event: KeyboardEvent) {
  if (event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
  const target = event.target as HTMLElement | null;
  if (target?.matches("input, textarea, select, [contenteditable='true']")) return;
  if (event.key === "ArrowRight" && props.recording.state === "recording" && !props.busy) {
    event.preventDefault();
    emit("next");
  } else if (event.key === "ArrowLeft" && props.recording.state === "ready" && !props.busy) {
    event.preventDefault();
    emit("begin");
  }
}
let rateTimer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  tickTimer = setInterval(() => { now.value = Date.now(); }, 1000);
  window.addEventListener("keydown", onEpisodeKey);
  void loadRecordingDefaults();
  // One poll at a time; the backend samples continuously without restarting ROS.
  rateTimer = setInterval(() => {
    if (props.busy || active.value || topicsLoading.value) return;
    void refreshTopics();
  }, 1000);
});
onBeforeUnmount(() => {
  if (rateTimer) clearInterval(rateTimer);
  if (tickTimer) clearInterval(tickTimer);
  window.removeEventListener("keydown", onEpisodeKey);
});
watch(() => props.recording.state, (state, previousState) => {
  if (state === "saving" && previousState !== "saving") stoppedAt.value = Date.now();
  if (state !== "saving") stoppedAt.value = null;
}, { immediate: true });
const elapsed = computed(() => {
  if (!props.recording.startedAt || !active.value) return 0;
  const end = props.recording.state === "saving" ? (stoppedAt.value ?? now.value) : now.value;
  return Math.max(0, Math.floor((end - props.recording.startedAt) / 1000));
});
const progress = computed(() => props.recording.plannedEpisodes > 0 ? Math.min(100, props.recording.completedEpisodes / props.recording.plannedEpisodes * 100) : 0);
const phaseText = computed(() => {
  if (props.recording.state === "preparing") return "正在启动 rosbag 并等待全部话题订阅就绪…";
  if (props.recording.state === "saving") return "正在关闭 rosbag 并保存元数据…";
  return `第 ${props.recording.episode ?? "-"} / ${props.recording.plannedEpisodes} 轮 · ${props.recording.continuous ? "不限时录制" : `上限 ${props.recording.episodeTime} 秒`}`;
});
const stateText = computed(() => ({ idle: "可录制", preparing: "准备中", recording: "录制中", saving: "保存中", ready: "等待开始", error: "异常" })[props.recording.state]);
</script>

<style scoped>
.recording-panel { display: flex; flex-direction: column; gap: 8px; padding: 12px; }
.heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: -12px -12px 1px; padding: 11px 12px; border-bottom: 1px solid #e5e6e6; }
h2 { color: #292b2e; font-size: 13px; } .heading small { display: block; margin-top: 3px; color: #85898c; font-size: 9px; }
.state { display: flex; align-items: center; gap: 5px; padding: 5px 9px; border-radius: 12px; color: #777b7e; background: #f0f1f1; font-size: 10px; font-weight: 650; white-space: nowrap; }
.state i { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.state.idle { color: #258260; background: #edf8f2; }
.state.recording { color: #fff; background: #f04d52; } .state.recording i { animation: pulse 1s ease-in-out infinite; }
.state.preparing, .state.saving, .state.ready { color: #a46b17; background: #fff5df; } .state.error, .error { color: #c9363b; }
label { display: grid; gap: 4px; color: #616568; font-size: 10px; font-weight: 600; }
input { width: 100%; padding: 7px; border: 1px solid #dedfe0; border-radius: 5px; outline: none; background: #fff; color: #27292b; font-size: 11px; }
.row-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; align-items: end; }
.continuous-option { display: flex; align-items: center; gap: 7px; min-height: 31px; }
.continuous-option input { width: auto; margin: 0; accent-color: #258260; }
input:focus { border-color: #75b99f; box-shadow: 0 0 0 3px rgba(66, 167, 129, .1); }
button { min-height: 30px; border: 0; border-radius: 6px; cursor: pointer; font-size: 10px; font-weight: 650; }
button:disabled { cursor: default; opacity: .45; }
.record { margin-top: 2px; min-height: 34px; color: #fff; background: #f04d52; font-size: 11px; }
.record:hover:not(:disabled) { background: #db3d43; } .record span { margin-right: 6px; }
.progress { display: grid; gap: 6px; color: #5e6265; font-size: 10px; } .progress strong { color: #258260; font-size: 15px; }
.progress-track { height: 5px; overflow: hidden; border-radius: 5px; background: #e8eeeb; }.progress-track i { display: block; height: 100%; background: #48a77d; transition: width .25s; }
.counter, .reset-card { display: grid; grid-template-columns: auto 1fr; align-items: baseline; gap: 4px 7px; padding: 9px; border: 1px solid #f2c9ca; border-radius: 5px; background: #fff8f8; }
.counter strong { color: #d63f44; font: 700 22px/1 ui-monospace, monospace; }.counter span { color: #777b7e; font-size: 11px; }.counter small { grid-column: 1 / -1; color: #85898c; font-size: 10px; }
.reset-card { border-color: #ecd9b1; background: #fffbf1; }.reset-card strong { color: #946313; font-size: 11px; }.reset-card span { grid-column: 1 / -1; color: #85898c; font-size: 10px; }
.task, .saved, .error, .workflow-note { overflow-wrap: anywhere; font-size: 10px; line-height: 1.45; }.task { color: #5e6265; }.task b { color: #292b2e; }.saved { color: #258260; }.workflow-note { color: #85898c; }
.actions { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; }.main-actions { grid-template-columns: .8fr 1.4fr; }
.discard { color: #55595c; background: #eaebeb; }.retry { color: #6c581e; background: #f7edcf; }.finish { color: #55595c; background: #eaebeb; }.save { color: #fff; background: #f04d52; }.begin { background: #258260; }
.topic-block { display: grid; gap: 10px; min-width: 0; padding: 12px; border: 1px solid #e1e7e4; border-radius: 10px; background: #f8faf9; }
.topic-head, .topic-heading { display: flex; align-items: center; gap: 7px; }
.topic-head { justify-content: space-between; }
.topic-heading { color: #343f39; font-size: 12px; font-weight: 650; }
.topic-count { padding: 3px 7px; border: 1px solid #d4e7dc; border-radius: 5px; background: #edf6f0; color: #2a7854; font-size: 10px; font-weight: 600; white-space: nowrap; }
.topic-auto { display: inline-flex; align-items: center; gap: 5px; color: #8b988f; font-size: 9px; white-space: nowrap; }
.topic-auto i { width: 5px; height: 5px; border-radius: 50%; background: #79a58b; }
.topic-search svg { width: 13px; height: 13px; flex: none; }
.topic-search { display: flex; align-items: center; gap: 7px; min-width: 0; padding: 7px 9px; border: 1px solid #e0e6e2; border-radius: 6px; background: #fff; color: #8a978f; }
.topic-search:focus-within { border-color: #7cb49a; box-shadow: 0 0 0 2px #e8f3ec; }
.topic-search input { flex: 1; min-width: 0; padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; font-size: 11px; }
.topic-search input:focus { box-shadow: none; }
.topic-search input::placeholder { color: #99a29d; }
.topic-list { display: grid; gap: 12px; min-width: 0; max-height: min(400px, 48vh); overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: #cad6ce transparent; padding-right: 4px; }
.topic-group { min-width: 0; }
.topic-group-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 1px 2px 7px; }
.topic-group-heading h3 { color: #728078; font-size: 10px; font-weight: 600; }
.topic-group-heading > span { color: #98a39c; font-size: 9px; font-variant-numeric: tabular-nums; }
.topic-options { display: grid; gap: 6px; }
.topic-option { display: grid; grid-template-columns: 15px minmax(0, 1fr); align-items: start; gap: 9px; min-width: 0; padding: 9px; border: 1px solid #e3e8e5; border-radius: 7px; background: #fff; cursor: pointer; transition: border-color .15s, background .15s; }
.topic-option:hover { border-color: #b8cdc0; background: #fcfefd; }
.topic-option.selected { border-color: #c5ddce; background: #f0f7f3; }
.topic-option:focus-within { outline: 2px solid #75b99f; outline-offset: 1px; }
.topic-option input { width: 15px; height: 15px; margin: 1px 0 0; padding: 0; accent-color: #2c865f; cursor: pointer; }
.topic-copy { display: block; min-width: 0; }
.topic-option-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 6px; }
.topic-option-head strong { min-width: 0; color: #46564b; font-size: 11px; font-weight: 600; line-height: 1.5; overflow-wrap: anywhere; }
.topic-rate { display: inline-flex; align-items: center; gap: 4px; flex: none; padding: 3px 5px; border-radius: 4px; background: #e2f0e7; color: #2b7c54; font: 600 9px/1.3 ui-monospace, monospace; white-space: nowrap; }
.topic-rate i { width: 4px; height: 4px; border-radius: 50%; background: currentColor; }
.topic-rate.silent { color: #8d9690; background: #eef1ef; font-family: inherit; font-weight: 500; }
.topic-path { display: block; max-width: 100%; margin-top: 4px; color: #758078; font: 400 10.5px/1.6 ui-monospace, SFMono-Regular, Consolas, monospace; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.topic-option.selected .topic-path { color: #557160; }
.topic-empty { padding: 18px 10px; border: 1px dashed #dce5df; border-radius: 6px; background: #fff; color: #8b968f; font-size: 11px; text-align: center; line-height: 1.6; }
.topic-update-error { color: #a26d28; font-size: 10px; }
@keyframes pulse { 50% { opacity: .25; } }
</style>
