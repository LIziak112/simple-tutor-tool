import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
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

async function launchChromiumCdp(userDataDir, cleanup) {
  const temp = mkdtempSync(join(userDataDir, 'tmp-'));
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
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp } },
  );

  // 启动失败时进程可能已经关闭，先记下关闭事件再等待调试端口。
  const closed = new Promise((resolve) => proc.once('close', resolve));
  cleanup.push(async () => {
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await closed;
  });

  const pending = new Map();
  const controller = new AbortController();
  const { signal } = controller;
  function disconnect(error) {
    controller.abort(error);
    for (const request of pending.values()) request.reject(signal.reason);
    pending.clear();
  }
  let stderr = '';
  proc.on('error', disconnect);
  proc.once('exit', (code) => disconnect(new Error(`Chromium exited early (${code}): ${stderr}`)));
  const timer = setTimeout(() => disconnect(new Error(`Chromium CDP startup timeout: ${stderr}`)), 15000);
  let ws;
  try {
    const wsBrowserUrl = await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      const onData = (chunk) => {
        stderr += chunk.toString();
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          proc.stderr.off('data', onData);
          resolve(m[1]);
        }
      };
      proc.stderr?.on('data', onData);
    });

    const httpBase = wsBrowserUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
    const listRes = await fetch(`${httpBase}/json/list`, { signal });
    const targets = await listRes.json();
    let pageTarget = targets.find((t) => t.type === 'page');
    if (!pageTarget) {
      const newRes = await fetch(`${httpBase}/json/new?about:blank`, { method: 'PUT', signal });
      pageTarget = await newRes.json();
    }

    signal.throwIfAborted();
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    cleanup.push(() => ws.close());
    ws.addEventListener('error', (ev) => disconnect(ev.error ?? new Error('Chromium CDP connection failed')));
    ws.addEventListener('close', (ev) => disconnect(new Error(`Chromium CDP closed (${ev.code}): ${ev.reason}`)));
    await once(ws, 'open', { signal });
  } catch (error) {
    throw signal.reason ?? error;
  } finally {
    clearTimeout(timer);
  }

  let nextId = 1;
  const events = new EventEmitter();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
    if (msg.method === 'Fetch.requestPaused') events.emit('paused', msg.params);
    if (msg.method === 'Network.loadingFinished') events.emit('finished:' + msg.params.requestId);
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
      signal.throwIfAborted();
      pending.set(id, { resolve, reject });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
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

  return { send, evaluate, events };
}

async function verifySaveOrder({ cdp, drawStrokes, readServer, waitUntil, afterReload, endpoint }) {
  const expected = structuredClone(afterReload);
  const paused = [];
  const capture = (event) => paused.push(event);
  const status = 'window.__g5Save.status';

  async function draw(pad) {
    const state = await cdp.evaluate(`(() => {
      (${drawStrokes})([${JSON.stringify(pad)}]);
      const probe = { status: 'pending' };
      window.__g5Save = probe;
      window.__ownclassInkBench.whenSaved().then(
        () => { probe.status = 'saved'; },
        () => { probe.status = 'failed'; },
      );
      return window.__ownclassInkBench.getState();
    })()`);
    expected[pad].push(structuredClone(expected[pad][0]));
    assert.deepEqual(state, expected, '新增笔迹应与原坐标一致，且保留之前所有笔迹');
    return state;
  }

  async function nextPost(state) {
    if (!paused.length) await once(cdp.events, 'paused', { signal: AbortSignal.timeout(8000) });
    const event = paused.shift();
    assert.equal(event.request.method, 'POST');
    assert.deepEqual(JSON.parse(event.request.postData), state, '保存请求必须包含当前四板快照');
    return event;
  }

  async function deliver({ requestId, networkId }) {
    await Promise.all([
      once(cdp.events, 'finished:' + networkId, { signal: AbortSignal.timeout(8000) }),
      cdp.send('Fetch.continueRequest', { requestId }),
    ]);
  }

  async function expectResult(result, label) {
    await waitUntil(`${status} !== 'pending'`);
    assert.equal(await cdp.evaluate(status), result, label);
  }

  cdp.events.on('paused', capture);
  await cdp.send('Network.enable');
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: endpoint, requestStage: 'Request' }] });
  try {
    // 红笔请求尚未抵达服务端就写草稿。用同页 GET 往返检查此时的保存结果。
    const older = await nextPost(await draw('correction'));
    let saved = await draw('scratch');
    await cdp.evaluate(`fetch('/v22/ink-bench').then(r => r.text()).then(() => true)`);
    assert.equal(await cdp.evaluate(status), 'pending', '旧请求未放行时不能确认草稿保存成功');
    if (paused.length) {
      // 并发发出的请求先送达草稿，再送达旧红笔，重现旧快照覆盖。
      await deliver(await nextPost(saved));
      assert.deepEqual(await readServer(), saved);
      await deliver(older);
    } else {
      await deliver(older);
      const latest = await nextPost(saved);
      assert.equal(await cdp.evaluate(status), 'pending', '仅红笔收到回执不能确认草稿保存成功');
      await deliver(latest);
    }
    await expectResult('saved', '最后一次保存应收到成功确认');
    assert.deepEqual(await readServer(), saved, '旧红笔快照不得覆盖后写的草稿');

    for (const [code, reply] of [[503, '{"ok":true}'], [200, '{"ok":false}'], [200, '{"ok":"false"}'], [200, '{']]) {
      const { requestId } = await nextPost(await draw('memo'));
      await cdp.send('Fetch.fulfillRequest', {
        requestId, responseCode: code, body: Buffer.from(reply).toString('base64'),
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      });
      await expectResult('failed', `HTTP ${code} 回执 ${reply} 不能算保存成功`);
      assert.deepEqual(await readServer(), saved, '失败时服务端应保留上次成功的快照');
      saved = await draw('formal');
      await deliver(await nextPost(saved));
      await expectResult('saved', '下一笔收到真实回执后应恢复保存');
      assert.deepEqual(await readServer(), saved, '恢复后的快照必须包含之前未保存的笔迹');
    }
    assert.equal(paused.length, 0, '仍有未处理的保存请求');
    return saved;
  } finally {
    cdp.events.off('paused', capture);
    await cdp.send('Fetch.disable');
    await cdp.send('Network.disable');
  }
}

test(
  'G5 (P1-1): Real Chromium zero logical-coordinate drift across zoom/DPR, tablet rotation, and reload on all 4 handwriting containers + cross-port :443/:8787 Cookie isolation',
  { skip: !CHROMIUM_BIN ? 'No Chromium/Chrome binary installed' : false },
  async () => {
    const cleanup = [];
    const failures = [];
    try {
      const dir = mkdtempSync(join(tmpdir(), 'oc-v22-g5-chromium-'));
      cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
      const profileDir = mkdtempSync(join(tmpdir(), 'oc-v22-chrome-prof-'));
      cleanup.push(() => rmSync(profileDir, { recursive: true, force: true }));
      const svc = await listen(dir, { trustProxy: false, enableInkBench: true });
      cleanup.push(() => svc.close());
      await svc.enrollPersonal('chrome_user', 'chrome_pw_123456');

      // 在同一回环地址的另一个端口模拟 V2 主站。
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
      cleanup.push(() => v2Server[Symbol.asyncDispose]());
      const v2Url = `http://www.ownclass.top:${v2Server.address().port}`;
      const v22HostUrl = svc.url.replace('127.0.0.1', 'www.ownclass.top');

      const cdp = await launchChromiumCdp(profileDir, cleanup);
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
      const drawStrokes = `(pads) => {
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
      }`;
      const readServer = async () => {
        const response = await fetch(svc.url + '/v22/bench-state');
        assert.equal(response.status, 200);
        return response.json();
      };
      const baselineStrokes = await cdp.evaluate(`(async () => {
        const pads = ['formal', 'memo', 'correction', 'scratch'];
        const ratios = ${JSON.stringify(ratios)};
        (${drawStrokes})(pads);
        await window.__ownclassInkBench.whenSaved();
        const sampled = {};
        for (const id of pads) {
          sampled[id] = ratios.map(([rx, ry]) => window.__ownclassInkBench.sampleAtRatio(id, rx, ry));
        }
        return { state: window.__ownclassInkBench.getState(), sampled };
      })()`);
      assert.deepEqual(await readServer(), baselineStrokes.state, '四笔连写后应已保存完整的四块画布');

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
      async function reload() {
        await cdp.evaluate(`window.__ownclassInkBench = undefined; true`);
        await cdp.send('Page.reload', { ignoreCache: true });
        await waitUntil(`Boolean(window.__ownclassInkBench && window.__ownclassInkBench.ready)`);
        await cdp.evaluate(`window.__ownclassInkBench.ready`);
        return cdp.evaluate(`window.__ownclassInkBench.getState()`);
      }

      const afterReload = await reload();
      assert.deepEqual(afterReload, baselineStrokes.state, 'Logical stroke coordinates must have exact 0 drift after browser reload');
      const recovered = await verifySaveOrder({
        cdp, drawStrokes, readServer, waitUntil, afterReload, endpoint: v22HostUrl + '/v22/bench-state',
      });
      assert.deepEqual(await reload(), recovered, '保存失败恢复后刷新仍应保留全部笔迹');
    } catch (error) {
      failures.push(error);
    } finally {
      for (const release of cleanup.reverse()) {
        try {
          await release();
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, failures[0].message, { cause: failures[0] });
  },
);
