// Run from a ROS-sourced shell: verifies that every recorded topic starts writing
// on the same tick, instead of losing the first seconds of the slowest one.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { BagRecorderProcess } = require('../dist/bagRecorder');

const python = process.env.PYTHON_PATH || '/home/nvidia/miniconda3/envs/lerobot/bin/python';
const topics = ['/sync_probe_a', '/sync_probe_b'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bag-recorder-sync-'));
  const output = path.join(root, 'episode_0000');
  const publishers = topics.map(topic => spawn('ros2', [
    'topic', 'pub', '-r', '30', topic, 'std_msgs/msg/Float64', '{data: 1.0}',
  ], { stdio: 'ignore' }));
  const recorder = new BagRecorderProcess(output, topics);
  const logs = [];
  recorder.on('log', ({ message }) => logs.push(message));
  recorder.on('error', error => logs.push(`ERROR ${error.message}`));
  try {
    await sleep(2500); // 让发布端先起来
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`ready 超时\n${logs.join('\n')}`)), 25000);
      recorder.once('ready', () => { clearTimeout(timer); resolve(); });
      recorder.once('error', error => { clearTimeout(timer); reject(error); });
    });
    recorder.start();
    await ready;
    await sleep(1500);
  } finally {
    await recorder.stop();
    for (const publisher of publishers) publisher.kill('SIGINT');
  }

  const report = JSON.parse(execFileSync(python, ['-c', [
    'import json, sys, rosbag2_py',
    'reader = rosbag2_py.SequentialReader()',
    `reader.open(rosbag2_py.StorageOptions(uri=${JSON.stringify(root + '/episode_0000')}, storage_id="mcap"), rosbag2_py.ConverterOptions("cdr", "cdr"))`,
    'first, last, count = {}, {}, {}',
    'while reader.has_next():',
    '    topic, _, stamp = reader.read_next(); stamp = int(stamp)',
    '    first.setdefault(topic, stamp); last[topic] = stamp; count[topic] = count.get(topic, 0) + 1',
    'print(json.dumps({"first": first, "last": last, "count": count}))',
  ].join('\n')], { encoding: 'utf-8' }));

  try {
    assert.deepEqual(Object.keys(report.first).sort(), [...topics].sort(), `缺少话题：${JSON.stringify(report)}`);
    const starts = Object.values(report.first);
    const skewMs = (Math.max(...starts) - Math.min(...starts)) / 1e6;
    const span = (Math.max(...Object.values(report.last)) - Math.min(...starts)) / 1e9;
    assert.ok(skewMs < 100, `各话题首条消息相差 ${skewMs.toFixed(1)} ms，超过一个发布周期`);
    // 暂停期间不应写盘：1.5 秒录制不该出现 4 秒以上的跨度。
    assert.ok(span > 1.2 && span < 2.5, `录制跨度 ${span.toFixed(2)} s 与暂停启动不符`);
    console.log(`Bag recorder topic sync: 首条相差 ${skewMs.toFixed(1)} ms，跨度 ${span.toFixed(2)} s，`, report.count, 'OK');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
