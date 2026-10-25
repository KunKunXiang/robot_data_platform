// Run after build from a ROS-sourced shell; no robot hardware or production data is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-rosbag-test-'));
const project = path.resolve(__dirname, '../..');
const port = Number(process.env.STUDIO_TEST_PORT || 45283);
const python = process.env.PYTHON_PATH || '/home/nvidia/miniconda3/envs/lerobot/bin/python';
const base = `http://127.0.0.1:${port}`;
let cookie = '';
const logs = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function request(route, options = {}) {
  return fetch(base + route, { ...options, headers: { Cookie: cookie, ...options.headers } });
}
async function readyManifest(name) {
  for (let i = 0; i < 120; i++) {
    const response = await request(`/api/datasets/${name}/studio-manifest`);
    const body = await response.json();
    if (response.status === 202) { assert.equal(body.status, 'preparing'); await sleep(100); continue; }
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  }
  throw new Error('preview timeout');
}
async function main() {
  execFileSync(python, ['-c', [
    'from pathlib import Path', 'import sys', "sys.path.insert(0, 'bridge')",
    'from test_rosbag_studio_preview import fixture', `root = Path(${JSON.stringify(root)})`,
    "(root / 'multicam').mkdir()", "fixture(root / 'multicam' / 'episode_0007')",
    "fixture(root / 'sqlite', 'sqlite3', images=False)",
    "(root / 'broken').mkdir()", "(root / 'broken' / 'broken.mcap').write_bytes(b'invalid bag')",
    // 半坏数据集：一段可用、一段无法打开，预览应保留可用部分并报告问题。
    "(root / 'partial').mkdir()", "fixture(root / 'partial' / 'episode_0000')",
    "(root / 'partial' / 'episode_0001').mkdir()",
    "(root / 'partial' / 'episode_0001' / 'episode_0001.mcap').write_bytes(b'invalid bag')",
  ].join('\n')], { cwd: project });
  const server = spawn('node', ['robot-server/dist/index.js'], { cwd: project, env: {
    ...process.env, PORT: String(port), DATASET_ROOT: root, DATA_ONLY: '1', ENABLE_CAMERA: '0', ENABLE_WEBRTC: '0',
    PYTHON_PATH: python, LEROBOT_PYTHON_PATH: python,
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', data => logs.push(String(data)));
  server.stderr.on('data', data => logs.push(String(data)));
  try {
    let started = false;
    for (let i = 0; i < 100; i++) {
      try { const r = await fetch(base + '/api/auth-bootstrap-status'); if (r.ok) { started = true; break; } } catch {}
      if (server.exitCode !== null) throw new Error(logs.join(''));
      await sleep(100);
    }
    assert.ok(started, 'server start timed out');
    let response = await request('/api/datasets/multicam/studio-manifest');
    assert.equal(response.status, 401, 'preview requires a session');
    response = await request('/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@robot.local', password: 'admin' }) });
    assert.equal(response.status, 200, await response.clone().text());
    cookie = response.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
    assert.ok(cookie);
    // Concurrent opens share one preparation job.
    const opening = await Promise.all([request('/api/datasets/multicam/studio-manifest'), request('/api/datasets/multicam/studio-manifest')]);
    assert.ok(opening.every(r => r.status === 202));
    const manifest = await readyManifest('multicam');
    assert.equal(manifest.sourceFormat, 'rosbag2');
    assert.ok(manifest.previewOnly);
    assert.equal(manifest.files.filter(f => f.logicalPath.endsWith('.mp4')).length, 4);
    const metadata = manifest.files.find(f => f.logicalPath === 'meta/info.json');
    response = await request(metadata.url);
    assert.equal(response.status, 200, await response.clone().text());
    const info = await response.json();
    assert.equal(info.fps, 30);
    assert.equal(info.total_frames, 25);
    assert.ok(info.features['observation.images.camera4_depth']);
    const video = manifest.files.find(f => f.logicalPath.endsWith('.mp4'));
    response = await request(video.url, { headers: { Range: 'bytes=0-31' } });
    assert.equal(response.status, 206);
    assert.equal((await response.arrayBuffer()).byteLength, 32);
    assert.equal((await request(video.url.replace(/preview=[a-f0-9]+/, 'preview=../bad'))).status, 404);
    const cached = await readyManifest('multicam');
    assert.equal(cached.files[0].url, manifest.files[0].url);
    const directory = path.join(root, 'multicam/.lerobot-web/studio-rosbag');
    assert.equal(fs.readdirSync(directory).length, 1);
    fs.writeFileSync(path.join(root, 'multicam/episode_0007.json'), JSON.stringify({ task: 'changed task' }));
    const refreshed = await readyManifest('multicam');
    assert.notEqual(refreshed.files[0].url, manifest.files[0].url);
    assert.equal(fs.readdirSync(directory).length, 2);
    // Original version remains immutable/addressable while a browser holds its manifest.
    assert.equal((await request(metadata.url)).status, 200);
    const sqlite = await readyManifest('sqlite');
    assert.equal(sqlite.sourceFormat, 'rosbag2');
    // 一段坏掉的数据集仍然生成预览，坏的那段通过 issues 报给页面。
    const partial = await readyManifest('partial');
    assert.equal(partial.files.filter(f => f.logicalPath.endsWith('.mp4')).length, 4);
    assert.ok(Array.isArray(partial.issues), 'issues must be reported');
    assert.equal(partial.issues.length, 1);
    assert.equal(partial.issues[0].source_episode, 'episode_0001');
    assert.equal(partial.issues[0].level, 'error');
    assert.ok(partial.issues[0].reason);
    response = await request('/api/datasets');
    const listing = await response.json();
    assert.ok(listing.datasets.some(d => d.name === 'sqlite'), 'root SQLite bag is discoverable');
    for (let i = 0; i < 60; i++) {
      response = await request('/api/datasets/broken/studio-manifest');
      if (response.status !== 202) break;
      await sleep(100);
    }
    assert.equal(response.status, 422);
    assert.ok((await response.json()).error);
    console.log('Studio ROS bag API: authentication, MCAP, SQLite3, four videos/depth, Range, cache reuse/invalidation and error reporting OK');
    if (process.env.STUDIO_TEST_HOLD === '1') {
      console.log(`BROWSER_READY ${base} ${root}`);
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 5 * 60 * 1000);
        const finish = () => { clearTimeout(timer); resolve(); };
        process.once('SIGUSR1', finish);
        process.stdin.once('data', finish);
        process.stdin.resume();
      });
      process.stdin.pause();
    }
  } finally {
    server.kill('SIGTERM');
    await new Promise(resolve => { if (server.exitCode !== null) resolve(); else server.once('exit', resolve); });
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); console.error(logs.join('')); process.exitCode = 1; });
