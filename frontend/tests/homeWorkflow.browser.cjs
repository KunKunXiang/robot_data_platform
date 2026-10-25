// Production frontend + mocked APIs/serial: no real motor commands are sent.
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || '../../studio/node_modules/playwright');
const assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const starts = [], recordings = [];
    let failStart = true;
    const joints = ['shoulder_pan','shoulder_lift','elbow_flex','wrist_flex','wrist_roll','gripper'];
    const calibration = Object.fromEntries(joints.map((key, i) => [key, { id: i + 1, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 }]));
    await page.addInitScript(() => {
      window.__serialMode = 'cancel'; window.__serialEvents = [];
      const originalFetch = window.fetch;
      window.fetch = (...args) => {
        if (String(args[0]).includes('/calibration/leader/')) window.__serialEvents.push('calibration');
        return originalFetch(...args);
      };
      Object.defineProperty(navigator, 'serial', { configurable: true, value: {
        async requestPort() {
          window.__serialEvents.push(`chooser:${navigator.userActivation.isActive}`);
          if (window.__serialMode === 'cancel') throw new DOMException('No port selected', 'NotFoundError');
          let controller;
          const readable = new ReadableStream({ start(value) { controller = value; } });
          const reply = (id, value) => {
            const packet = [255,255,id,4,0,value & 255,value >> 8];
            packet.push((~packet.slice(2).reduce((sum, byte) => sum + byte, 0)) & 255);
            controller.enqueue(new Uint8Array(packet));
          };
          const writable = new WritableStream({ write(bytes) {
            if (bytes[4] === 2) reply(bytes[2], bytes[5] === 11 ? 4095 : 0);
            if (bytes[4] === 130) for (const id of bytes.slice(7,-1)) reply(id, 2048);
          } });
          return { readable, writable, async open() { window.__serialEvents.push('open'); }, async close() { window.__serialEvents.push('close'); } };
        },
      } });
    });
    await page.routeWebSocket('**/ws/**', ws => {
      if (ws.url().includes('/ws/control')) ws.send(JSON.stringify({ type: 'status', running: false }));
      ws.onMessage(message => { try { const m = JSON.parse(message); if (m.type === 'ping') ws.send(JSON.stringify({ type: 'pong', clientTs: m.ts, serverTs: Date.now() })); } catch {} });
    });
    await page.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url());
      let status = 200, body = { ok: true };
      if (url.pathname === '/api/auth/get-session') body = { user: { id: 'test', name: 'Test', email: 'test@local', role: 'admin' } };
      else if (url.pathname === '/api/ports') body = { ok: true, ports: ['/dev/test'] };
      else if (url.pathname === '/api/cameras') body = { ok: true, cameras: [], detected: [] };
      else if (url.pathname === '/api/self-check') body = { server: { ok: true }, follower: { portPresent: true, calibrationValid: true }, cameras: [] };
      else if (url.pathname === '/api/ros/topics') body = { ok: true, topics: [] };
      else if (url.pathname.startsWith('/api/calibration/leader/')) body = { ok: true, calibration };
      else if (url.pathname === '/api/start') {
        starts.push(request.postDataJSON());
        if (failStart) { status = 409; body = { ok: false, error: 'fixture backend unavailable' }; }
      } else if (url.pathname === '/api/recording/start') recordings.push(request.postDataJSON());
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto(process.env.HOME_WORKFLOW_BASE_URL || 'http://127.0.0.1:45311');
    const start = page.getByRole('button', { name: '启动遥操作', exact: true });
    await start.waitFor();
    assert.equal(await page.getByText('从臂编号', { exact: true }).count(), 0);
    assert.equal(await page.getByText('控制来源', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '连接主臂串口', exact: true }).count(), 0);
    assert.ok(await start.isEnabled());
    await start.click();
    await page.waitForFunction(() => window.__serialEvents.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__serialEvents), ['chooser:true']);
    assert.equal(starts.length, 0);
    assert.ok(await start.isEnabled());
    // Port selected and verified, backend fails: close the port and allow retry.
    await page.evaluate(() => { window.__serialMode = 'success'; });
    await start.click();
    await page.getByText('启动遥操作失败: fixture backend unavailable', { exact: true }).waitFor();
    assert.ok((await page.evaluate(() => window.__serialEvents)).includes('close'));
    assert.equal(starts.length, 1);
    await page.getByRole('button', { name: '知道了' }).click();
    failStart = false;
    await start.click();
    await page.waitForFunction(() => window.__serialEvents.filter(e => e === 'open').length === 2);
    await page.waitForTimeout(300);
    assert.equal(starts.length, 2);
    assert.equal(starts[1].remote_leader, true);
    // Idle control status must not block a plain ROS bag recording.
    await page.getByPlaceholder('抓取方块并放入盒中').fill('independent recording');
    const record = page.getByRole('button', { name: '开始采集任务' });
    assert.ok(await record.isEnabled());
    await record.click();
    assert.equal(recordings.length, 1);
    assert.equal(recordings[0].topics.length, 7, 'topic scan must preserve waiting subscriptions');
    assert.ok(await page.getByText('可录制', { exact: true }).isVisible());
    console.log('Home workflow: removed fields, chooser on start with user activation, cancel/failure/retry, recording enabled without teleop and without publishers OK');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
