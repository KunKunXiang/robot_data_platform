// Start studioRosbag.integration.js with STUDIO_TEST_HOLD=1, then run this
// against its isolated server. Chromium must be installed for Playwright.
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || '../../studio/node_modules/playwright');
const assert = require('node:assert/strict');

(async () => {
  const base = process.env.STUDIO_TEST_BASE_URL || 'http://127.0.0.1:45283';
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
    args: ['--no-sandbox'],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const login = await context.request.post(`${base}/api/auth/sign-in/email`, {
      data: { email: 'admin@robot.local', password: 'admin' },
    });
    assert.equal(login.status(), 200);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(`${base}/studio/?manifest=${encodeURIComponent('/api/datasets/multicam/studio-manifest')}`);
    await page.getByText('ROS 2 bag 预览 · 深度显示范围').waitFor({ timeout: 45000 });
    await page.waitForFunction(() => document.querySelectorAll('video').length === 4 &&
      [...document.querySelectorAll('video')].every(video => video.readyState >= 2));
    const toggle = page.getByRole('button', { name: '播放/暂停', exact: true });
    // Autoplay runs the playback engine; freeze it before seeking.
    await toggle.click();
    const slider = page.getByRole('slider').first();
    await slider.focus();
    await page.keyboard.press('End');
    await page.waitForFunction(() => [...document.querySelectorAll('video')].every(video => Math.abs(video.currentTime - .8) < .02 && !video.seeking));
    const videos = await page.locator('video').evaluateAll(elements => elements.map(video => {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0);
      const pixel = ctx.getImageData(0, 0, 1, 1).data;
      return { width: video.videoWidth, time: video.currentTime, error: video.error?.message, rgb: Array.from(pixel).slice(0, 3) };
    }));
    assert.equal(videos.length, 4);
    for (const video of videos) {
      assert.equal(video.width, 32);
      assert.ok(Math.abs(video.time - .8) < .02);
      assert.equal(video.error, undefined);
      assert.ok(video.rgb.some(value => value > 30), 'decoded picture is visible at the last frame');
    }
    assert.ok(await page.getByText('observation.state', { exact: false }).count());
    assert.equal(await page.getByRole('button', { name: /导出/ }).count(), 0, 'preview cache must not be offered as training export');
    await slider.focus();
    await page.keyboard.press('Home');
    await page.waitForFunction(() => [...document.querySelectorAll('video')].every(video => video.currentTime < .02 && !video.seeking));
    assert.deepEqual(errors, []);
    if (process.env.STUDIO_TEST_SCREENSHOT) {
      await slider.focus(); await page.keyboard.press('End');
      await page.waitForFunction(() => [...document.querySelectorAll('video')].every(video => !video.seeking));
      await page.screenshot({ path: process.env.STUDIO_TEST_SCREENSHOT });
    }
    console.log('Studio ROS bag browser: four decoded videos/depth, joint curves, synchronized seek and preview-only UI OK');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
