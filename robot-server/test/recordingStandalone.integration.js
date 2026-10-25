// ROS bag recording must work without teleoperation, joint feedback or camera previews.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const project = path.resolve(__dirname, '../..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-rosbag-test-'));
const port = 45329;
const base = `http://127.0.0.1:${port}`;
const logs = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let cookie = '';
async function request(route, body) {
  const response = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json();
  assert.ok(response.ok, `${route}: ${JSON.stringify(result)}`);
  return result;
}
async function waitFor(fn, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await fn(); if (value) return value; await pause(100); }
  throw new Error('timed out\n' + logs.join(''));
}
async function main() {
  const server = spawn('node', ['robot-server/dist/index.js'], { cwd: project, env: { ...process.env, PORT: String(port), DATASET_ROOT: root, DATA_ONLY: '1', ENABLE_CAMERA: '0', ENABLE_WEBRTC: '0' } });
  for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => logs.push(String(chunk)));
  let publisher;
  try {
    await waitFor(async () => { try { return (await fetch(base + '/health')).ok; } catch { return false; } });
    const login = await fetch(base + '/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@robot.local', password: 'admin' }) });
    assert.equal(login.status, 200);
    cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    assert.equal((await request('/api/status')).running, false);
    // Start before any publisher exists: rosbag should wait and discover it later.
    await request('/api/recording/start', { dataset: 'standalone', task: 'ROS topics without teleop', plannedEpisodes: 2, episodeTime: 20, continuous: true, topics: ['/standalone_recording_test'] });
    await waitFor(async () => (await request('/api/recording/status')).state === 'recording');
    publisher = spawn('/usr/bin/python3', ['-c', [
      'import rclpy, time', 'from std_msgs.msg import String', 'rclpy.init()', "node = rclpy.create_node('standalone_recording_test')",
      "publisher = node.create_publisher(String, '/standalone_recording_test', 10)", 'i = 0',
      'while rclpy.ok():', "    publisher.publish(String(data='frame %d' % i))", '    i += 1', '    rclpy.spin_once(node, timeout_sec=0.1)',
    ].join('\n')]);
    await pause(2500);
    await request('/api/recording/next', {});
    await waitFor(async () => (await request('/api/recording/status')).state === 'ready');
    await request('/api/recording/begin', {});
    await waitFor(async () => (await request('/api/recording/status')).state === 'recording');
    await pause(1800);
    await request('/api/recording/finish', {});
    const status = await waitFor(async () => { const s = await request('/api/recording/status'); return s.state === 'idle' ? s : null; });
    assert.equal(status.completedEpisodes, 2);
    assert.equal((await request('/api/status')).running, false);
    for (const episode of ['episode_0000', 'episode_0001']) {
      const info = execFileSync('ros2', ['bag', 'info', path.join(root, 'standalone', episode)], { encoding: 'utf8' });
      assert.ok(info.includes('/standalone_recording_test'), info);
      assert.ok(Number(info.match(/Messages:\s+(\d+)/)?.[1]) > 0, info);
      assert.ok(!info.includes('/camera1'), 'no forced camera topics');
    }
    // Saving a completed task must leave recording usable for another task.
    await request('/api/recording/start', { dataset: 'standalone', task: 'another task', plannedEpisodes: 1, episodeTime: 20, continuous: true, topics: ['/standalone_recording_test'] });
    await waitFor(async () => (await request('/api/recording/status')).state === 'recording');
    await request('/api/recording/cancel', {});
    await waitFor(async () => (await request('/api/recording/status')).state === 'idle');
    assert.ok(!fs.existsSync(path.join(root, 'standalone/episode_0002')));
    console.log('Standalone ROS bag: no teleop/cameras, late publisher, two episodes, finish/restart/cancel, actual recorded messages OK');
  } finally {
    if (publisher) { publisher.kill('SIGINT'); await new Promise(resolve => publisher.exitCode !== null ? resolve() : publisher.once('exit', resolve)); }
    server.kill('SIGTERM');
    await new Promise(resolve => server.exitCode !== null ? resolve() : server.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); console.error(logs.join('')); process.exitCode = 1; });
