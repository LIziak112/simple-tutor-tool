import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listen } from '../../apps/server/v22/server.mjs';

const CHROMIUM_BIN = [
  process.env.CHROMIUM_BIN,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
].find((candidate) => Boolean(candidate && existsSync(candidate))) ?? '';

async function launchChromiumCdp(userDataDir) {
  const proc = spawn(
    CHROMIUM_BIN,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-proxy-server',
      '--host-resolver-rules=MAP www.ownclass.top 127.0.0.1',
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const wsBrowserUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Chromium CDP startup timeout: ${stderr}`)), 15000);
    const onData = (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    proc.stderr.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early (${code}): ${stderr}`));
    });
  });

  const httpBase = wsBrowserUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  const listRes = await fetch(`${httpBase}/json/list`);
  const targets = await listRes.json();
  let pageTarget = targets.find((t) => t.type === 'page');
  if (!pageTarget) {
    const newRes = await fetch(`${httpBase}/json/new?about:blank`, { method: 'PUT' });
    pageTarget = await newRes.json();
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Browser Runtime.evaluate exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  async function close() {
    try {
      ws.close();
    } catch {
      // ignore
    }
    proc.kill('SIGKILL');
    await new Promise((r) => proc.once('close', r));
  }

  return { send, evaluate, close };
}

test(
  'G5 (P1-1): Real Chromium zero logical-coordinate drift across zoom/DPR, tablet rotation, and reload on all 4 handwriting containers + cross-port :443/:8787 Cookie isolation',
  { skip: !CHROMIUM_BIN ? 'No Chromium/Chrome binary installed' : false },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-v22-g5-chromium-'));
    const profileDir = mkdtempSync(join(tmpdir(), 'oc-v22-chrome-prof-'));
    const svc = await listen(dir, { trustProxy: false, enableInkBench: true });
    await svc.enrollPersonal('chrome_user', 'chrome_pw_123456');

    // Simulated `:443` OwnClass V2 production server on same host `127.0.0.1`, different port
    const v2Server = createServer((req, res) => {
      if (req.url === '/v2-login') {
        res.setHeader('Set-Cookie', [
          'tutor_session=v2_live_teacher_sid; Path=/; HttpOnly; SameSite=Lax',
          'tutor_student_session=v2_live_student_sid; Path=/; HttpOnly; SameSite=Lax',
        ]);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end('<!doctype html><title>V2 Main</title><p id="v2-ok">ok</p>');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ cookie: req.headers.cookie ?? '' }));
    });
    v2Server.listen(0, '127.0.0.1');
    await once(v2Server, 'listening');
    const v2Url = `http://www.ownclass.top:${v2Server.address().port}`;
    const v22HostUrl = svc.url.replace('127.0.0.1', 'www.ownclass.top');

    const cdp = await launchChromiumCdp(profileDir);
    try {
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1024,
        height: 768,
        deviceScaleFactor: 1,
        mobile: false,
      });

      async function waitUntil(expr, timeoutMs = 8000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          try {
            const ok = await cdp.evaluate(expr);
            if (ok) return;
          } catch {
            // execution context destroyed during navigation; retry
          }
          await new Promise((r) => setTimeout(r, 30));
        }
        throw new Error(`Timed out waiting for: ${expr}`);
      }

      // 1. Visit V2 port first so Chromium's shared-host cookie jar stores `tutor_session` & `tutor_student_session` (`Path=/`)
      await cdp.send('Page.navigate', { url: `${v2Url}/v2-login` });
      await waitUntil(`Boolean(document.getElementById('v2-ok'))`);

      // 2. Navigate same browser tab to `:8787` (`svc.url/v22/ink-bench`), login to `v2.2` `/personal/session`, refresh & logout
      await cdp.send('Page.navigate', { url: `${v22HostUrl}/v22/ink-bench` });
      await waitUntil(`Boolean(window.__ownclassInkBench && window.__ownclassInkBench.ready)`);
      await cdp.evaluate(`window.__ownclassInkBench.ready`);

      const crossPortCheck = await cdp.evaluate(`(async () => {
        const before = await (await fetch('/v22/cookie-echo')).json();
        const login = await fetch('/personal/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'chrome_user', password: 'chrome_pw_123456' }),
        });
        const during = await (await fetch('/v22/cookie-echo')).json();
        const logout = await fetch('/logout', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        const after = await (await fetch('/v22/cookie-echo')).json();
        return {
          loginOk: login.ok,
          logoutOk: logout.ok,
          before: before.cookieHeader,
          during: during.cookieHeader,
          after: after.cookieHeader,
        };
      })()`);

      assert.equal(crossPortCheck.loginOk, true);
      assert.equal(crossPortCheck.logoutOk, true);
      assert.match(crossPortCheck.before, /tutor_session=v2_live_teacher_sid/);
      assert.match(crossPortCheck.before, /tutor_student_session=v2_live_student_sid/);
      assert.match(crossPortCheck.during, /ownclass_v22_sid=/);
      assert.match(crossPortCheck.during, /tutor_session=v2_live_teacher_sid/);
      assert.doesNotMatch(crossPortCheck.after, /ownclass_v22_sid=/);
      assert.match(crossPortCheck.after, /tutor_session=v2_live_teacher_sid/);
      assert.match(crossPortCheck.after, /tutor_student_session=v2_live_student_sid/);

      // 3. Verify ancestor coordinate cleanliness & `--paper-surface: #F1EFE9` in both light & `.dark` modes
      const domAudit = await cdp.evaluate(`(() => {
        const pads = ['formal', 'memo', 'correction', 'scratch'];
        const report = {};
        for (const id of pads) {
          const canvas = document.getElementById('pad-' + id);
          const surface = canvas.parentElement;
          const lightBg = getComputedStyle(surface).backgroundColor;
          let cur = canvas;
          const traps = [];
          while (cur && cur !== document.documentElement) {
            const cs = getComputedStyle(cur);
            if (cs.transform !== 'none') traps.push('transform:' + cs.transform);
            if (cs.filter !== 'none') traps.push('filter:' + cs.filter);
            if (cs.backdropFilter && cs.backdropFilter !== 'none') traps.push('backdropFilter:' + cs.backdropFilter);
            if (cs.contain && cs.contain !== 'none') traps.push('contain:' + cs.contain);
            cur = cur.parentElement;
          }
          report[id] = { lightBg, traps };
        }
        window.__ownclassInkBench.setDarkTheme(true);
        const darkBgs = pads.map((id) => getComputedStyle(document.getElementById('pad-' + id).parentElement).backgroundColor);
        window.__ownclassInkBench.setDarkTheme(false);
        return { report, darkBgs };
      })()`);

      for (const padId of ['formal', 'memo', 'correction', 'scratch']) {
        assert.deepEqual(domAudit.report[padId].traps, [], `Container ${padId} must have zero ancestor transform/filter/contain`);
        assert.equal(domAudit.report[padId].lightBg, 'rgb(241, 239, 233)', `Container ${padId} light paper bg must be #F1EFE9`);
      }
      for (const bg of domAudit.darkBgs) {
        assert.equal(bg, 'rgb(241, 239, 233)', 'Dark theme paper surface must remain locked at #F1EFE9');
      }

      // 4. Draw a real pointer stroke on EVERY handwriting container (`formal`, `memo`, `correction`, `scratch`)
      const ratios = [
        [0.15, 0.2],
        [0.5, 0.5],
        [0.85, 0.75],
      ];
      const baselineStrokes = await cdp.evaluate(`(async () => {
        const pads = ['formal', 'memo', 'correction', 'scratch'];
        const ratios = ${JSON.stringify(ratios)};
        for (const id of pads) {
          const c = document.getElementById('pad-' + id);
          c.scrollIntoView({ block: 'center' });
          const r = c.getBoundingClientRect();
          const mkEv = (type, rx, ry) => new PointerEvent(type, {
            bubbles: true,
            clientX: r.left + r.width * rx,
            clientY: r.top + r.height * ry,
            pointerId: 1,
            pointerType: 'pen',
            pressure: 0.6,
          });
          c.dispatchEvent(mkEv('pointerdown', ratios[0][0], ratios[0][1]));
          c.dispatchEvent(mkEv('pointermove', ratios[1][0], ratios[1][1]));
          c.dispatchEvent(mkEv('pointerup', ratios[2][0], ratios[2][1]));
        }
        await new Promise((r) => setTimeout(r, 80));
        const sampled = {};
        for (const id of pads) {
          sampled[id] = ratios.map(([rx, ry]) => window.__ownclassInkBench.sampleAtRatio(id, rx, ry));
        }
        return { state: window.__ownclassInkBench.getState(), sampled };
      })()`);

      for (const padId of ['formal', 'memo', 'correction', 'scratch']) {
        assert.equal(baselineStrokes.state[padId].length, 1);
        assert.deepEqual(baselineStrokes.state[padId][0].points, [
          { x: 150, y: 120 },
          { x: 500, y: 300 },
          { x: 850, y: 450 },
        ]);
      }

      // 5. Test Zoom + High-DPI (`deviceScaleFactor=2, pageScaleFactor=1.5`), Portrait (`744x1133`) & Landscape (`1133x744`), and Full Reload
      const scenarios = [
        { name: 'zoom-2x-scale-1.5', metrics: { width: 1024, height: 768, deviceScaleFactor: 2, mobile: false }, pageZoom: 1.5 },
        { name: 'tablet-portrait', metrics: { width: 744, height: 1133, deviceScaleFactor: 2, mobile: true }, pageZoom: 1 },
        { name: 'tablet-landscape', metrics: { width: 1133, height: 744, deviceScaleFactor: 3, mobile: true }, pageZoom: 1 },
      ];

      for (const sc of scenarios) {
        await cdp.send('Emulation.setDeviceMetricsOverride', sc.metrics);
        await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: sc.pageZoom });
        const probed = await cdp.evaluate(`(() => {
          const pads = ['formal', 'memo', 'correction', 'scratch'];
          const ratios = ${JSON.stringify(ratios)};
          const sampled = {};
          for (const id of pads) {
            sampled[id] = ratios.map(([rx, ry]) => window.__ownclassInkBench.sampleAtRatio(id, rx, ry));
          }
          return { state: window.__ownclassInkBench.getState(), sampled };
        })()`);

        for (const padId of ['formal', 'memo', 'correction', 'scratch']) {
          assert.deepEqual(
            probed.state[padId],
            baselineStrokes.state[padId],
            `Persisted logical stroke coordinates drifted under ${sc.name} on ${padId}`,
          );
          assert.deepEqual(
            probed.sampled[padId],
            baselineStrokes.sampled[padId],
            `Live pointer-to-logical coordinate mapping drifted under ${sc.name} on ${padId}`,
          );
        }
      }

      // Full browser reload (`Page.reload`) -> 0 coordinate drift across all 4 containers!
      await cdp.evaluate(`window.__ownclassInkBench = undefined; true`);
      await cdp.send('Page.reload', { ignoreCache: true });
      await waitUntil(`Boolean(window.__ownclassInkBench && window.__ownclassInkBench.ready)`);
      await cdp.evaluate(`window.__ownclassInkBench.ready`);

      const afterReload = await cdp.evaluate(`window.__ownclassInkBench.getState()`);
      assert.deepEqual(afterReload, baselineStrokes.state, 'Logical stroke coordinates must have exact 0 drift after browser reload');
    } finally {
      await cdp.close();
      await new Promise((done) => v2Server.close(done));
      await svc.close();
      rmSync(profileDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
