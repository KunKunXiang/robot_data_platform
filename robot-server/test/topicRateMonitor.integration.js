// Run from a ROS-sourced shell after building robot-server. No robot is accessed.
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { TopicRateMonitor } = require('../dist/topicRateMonitor');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const publisher = spawn('/usr/bin/python3', ['-c', [
    'import rclpy, time', 'from std_msgs.msg import String',
    'from rclpy.qos import QoSProfile, ReliabilityPolicy', 'rclpy.init()',
    "node = rclpy.create_node('rate_monitor_test_publisher')",
    "reliable = node.create_publisher(String, '/rate_monitor_test_reliable', 10)",
    "best = node.create_publisher(String, '/rate_monitor_test_best', QoSProfile(depth=10, reliability=ReliabilityPolicy.BEST_EFFORT))",
    'started = time.monotonic()', 'late = None',
    'while rclpy.ok():',
    '    if late is None and time.monotonic() - started > 2:',
    "        late = node.create_publisher(String, '/rate_monitor_test_late', 10)",
    "    reliable.publish(String(data='sample'))", "    best.publish(String(data='sample'))",
    "    if late is not None: late.publish(String(data='sample'))",
    '    rclpy.spin_once(node, timeout_sec=0.05)',
  ].join('\n')], { stdio: ['ignore', 'ignore', 'pipe'] });
  const monitor = new TopicRateMonitor('/usr/bin/python3', path.resolve(__dirname, '../../bridge/topic_rates.py'));
  const topics = ['/rate_monitor_test_reliable', '/rate_monitor_test_best', '/rate_monitor_test_late', '/rate_monitor_test_missing'];
  const samples = new Map();
  try {
    const started = Date.now();
    assert.equal(monitor.read(topics).measuring, true);
    assert.ok(Date.now() - started < 200, 'first request returns immediately while warming up');
    const deadline = Date.now() + 8500;
    while (Date.now() < deadline) {
      const before = Date.now();
      const snapshot = monitor.read(topics);
      assert.ok(Date.now() - before < 100, 'poll reads a cached window without launching another measurement');
      if (snapshot.updatedAt) samples.set(snapshot.updatedAt, snapshot);
      await pause(100);
    }
    const windows = [...samples.values()];
    assert.ok(windows.length >= 5, `one-second snapshots: ${windows.length}`);
    const last = windows.at(-1);
    for (const name of topics.slice(0, 3)) assert.ok(last.rates[name].hz >= 14 && last.rates[name].hz <= 26, `${name}: ${JSON.stringify(last.rates[name])}`);
    assert.equal(last.rates[topics[3]].hz, 0);
    for (const sample of windows) assert.ok(sample.seconds >= .9 && sample.seconds < 1.4);
    console.log('Topic rates: shared one-second windows, nonblocking polls, reliable/best-effort without double counting, late publishers and silent topics OK');
  } finally {
    monitor.close();
    publisher.kill('SIGINT');
    await new Promise(resolve => publisher.exitCode !== null ? resolve() : publisher.once('exit', resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
