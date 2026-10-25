// Production frontend + mocked APIs/serial: no real motor commands are sent.
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || '../../studio/node_modules/playwright');
const assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const starts = [], recordings = [], ratePolls = [];
    const topicNames = ['/arm_position_controller/commands', '/camera1/image_h264', '/camera1/preview/compressed', '/camera2/image_h264', '/camera2/preview/compressed', '/camera3/image_raw/compressed', '/camera3/preview/compressed', '/camera4/image_raw/compressed', '/camera4/preview/compressed', '/gripper_position_controller/commands', '/joint_states', '/left/calibration/image_raw', '/left/camera_info', '/right/calibration/image_raw', '/right/camera_info', '/so101/estop'];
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
      else if (url.pathname === '/api/ros/topics') body = { ok: true, topics: topicNames.map(name => ({ name, type: name.includes('camera_info') ? 'sensor_msgs/msg/CameraInfo' : name.includes('image') || name.includes('preview') ? 'sensor_msgs/msg/CompressedImage' : 'std_msgs/msg/Float64MultiArray' })) };
      else if (url.pathname === '/api/ros/topic-rates') {
        ratePolls.push({ at: Date.now(), seconds: url.searchParams.get('seconds') });
        body = { ok: true, seconds: 1, rates: Object.fromEntries(topicNames.map(name => [name, { hz: name.includes('commands') || name.includes('estop') ? 0 : name === '/joint_states' ? 59.5 : 30 }])) };
      }
      else if (url.pathname.startsWith('/api/calibration/leader/')) body = { ok: true, calibration };
      else if (url.pathname === '/api/start') {
        starts.push(request.postDataJSON());
        if (failStart) { status = 409; body = { ok: false, error: 'fixture backend unavailable' }; }
      } else if (url.pathname === '/api/recording/start') recordings.push(request.postDataJSON());
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto(process.env.HOME_WORKFLOW_BASE_URL || 'http://127.0.0.1:45311');
    await page.getByRole('button', { name: '展开机械臂连接', exact: true }).click();
    await page.getByRole('button', { name: '展开数据录制', exact: true }).click();
    await page.locator('.topic-option').first().waitFor();
    assert.equal(await page.getByRole('button', { name: '刷新速率', exact: true }).count(), 0);
    assert.equal(await page.locator('.topic-group').count(), 4);
    assert.equal(await page.locator('.topic-path').count(), 16);
    const centre = page.getByRole('region', { name: '实时可视化', exact: true });
    // Sections with an aria-label are landmarks in this console.
    const expandedWidth = (await centre.boundingBox()).width;
    // 展开的面板浮在画面层上方：两者的水平范围必须重叠，且中心区域不变窄。
    const centreBox = await centre.boundingBox();
    const recorderBox = await page.locator('#recording-panel').boundingBox();
    assert.ok(recorderBox.x < centreBox.x + centreBox.width && recorderBox.x + recorderBox.width > centreBox.x, 'opened panel overlays the live visualization');
    await page.getByPlaceholder('so101_pick_cube').fill('so101_ui_preserved');
    const search = page.getByRole('searchbox', { name: '搜索录制话题' });
    await search.fill('gripper');
    assert.equal(await page.locator('.topic-path').count(), 1);
    const checkbox = page.getByRole('checkbox', { name: '/gripper_position_controller/commands', exact: true });
    await checkbox.uncheck();
    await page.getByRole('button', { name: '收起数据录制', exact: true }).click();
    await page.getByRole('button', { name: '收起机械臂连接', exact: true }).click();
    assert.ok(Math.abs((await centre.boundingBox()).width - expandedWidth) <= 1, 'collapsing sidebars must not reflow the live visualization');
    await page.getByRole('button', { name: '展开数据录制', exact: true }).click();
    assert.equal(await page.getByPlaceholder('so101_pick_cube').inputValue(), 'so101_ui_preserved');
    assert.equal(await search.inputValue(), 'gripper');
    assert.equal(await checkbox.isChecked(), false, 'collapsed sidebars keep topic selection');
    await checkbox.check();
    await search.fill('');
    const paths = await page.locator('.topic-path').evaluateAll(elements => elements.map(element => ({ name: element.textContent, width: element.clientWidth, scroll: element.scrollWidth, overflow: getComputedStyle(element).textOverflow, whiteSpace: getComputedStyle(element).whiteSpace })));
    assert.ok(paths.every(item => item.scroll <= item.width + 1 && item.overflow !== 'ellipsis' && item.whiteSpace === 'normal'), JSON.stringify(paths));
    if (process.env.TOPIC_UI_SCREENSHOT) await page.locator('.recording-panel').screenshot({ path: process.env.TOPIC_UI_SCREENSHOT });
    await page.waitForTimeout(2200);
    assert.ok(ratePolls.length >= 2);
    assert.ok(ratePolls.every(poll => poll.seconds === '1'));
    await page.getByRole('button', { name: '展开机械臂连接', exact: true }).click();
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
    assert.equal(recordings[0].topics.length, 9, 'topic scan must preserve waiting subscriptions (left/right camera_info are recorded by default)');
    assert.ok(await page.getByText('可录制', { exact: true }).isVisible());
    await page.setViewportSize({ width: 390, height: 844 });
    const mobilePaths = await page.locator('.topic-path').evaluateAll(elements => elements.map(element => ({ width: element.clientWidth, scroll: element.scrollWidth })));
    assert.ok(mobilePaths.every(item => item.scroll <= item.width + 1), 'topic paths fit a narrow screen');
    console.log('Home workflow: removed fields, chooser on start with user activation, cancel/failure/retry, recording enabled without teleop and without publishers OK');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
