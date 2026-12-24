/**
 * Standalone HTML/Canvas zero-drift handwriting testbench page for `G5 (P1-1)` real-Chromium verification.
 * Zero external CDN links; enforces `--paper-surface: #F1EFE9` across light & `.dark` themes and zero ancestor transforms.
 */
export function renderInkBenchHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>OwnClass v2.2 Ink Zero-Drift Workbench</title>
<style>
  :root, .dark, [data-theme="dark"] { --paper-surface: #F1EFE9; --border-control: #D6D3CB; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: #FAF8F5; color: #1C1B1A; font-family: system-ui, sans-serif; }
  body.dark { background: #141413; color: #ECEAE4; }
  .workbench-shell { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; max-width: 1200px; margin: 0 auto; }
  @media (max-width: 820px) { .workbench-shell { grid-template-columns: 1fr; } }
  .pad-host { background: #FFFFFF; color: #1C1B1A; border: 1px solid var(--border-control); border-radius: 12px; padding: 12px; }
  .pad-surface { position: relative; width: 100%; aspect-ratio: 1000 / 600; background-color: var(--paper-surface, #F1EFE9); border: 1px solid var(--border-control); border-radius: 10px; overflow: hidden; }
  canvas { display: block; width: 100%; height: 100%; touch-action: none; }
</style>
</head>
<body>
  <main class="workbench-shell" data-slot="v22-workbench">
    <section class="pad-host" data-container="formal-answer">
      <h2>正式作答手写区</h2>
      <div class="pad-surface" data-slot="ink-pad-canvas"><canvas id="pad-formal" data-pad-id="formal" role="img" aria-label="正式作答画布"></canvas></div>
    </section>
    <section class="pad-host" data-container="memo-paper">
      <h2>随手记手写纸</h2>
      <div class="pad-surface" data-slot="paper-editor"><canvas id="pad-memo" data-pad-id="memo" role="img" aria-label="随手记画布"></canvas></div>
    </section>
    <section class="pad-host" data-container="correction-red-pen">
      <h2>放榜红笔订正纸</h2>
      <div class="pad-surface" data-slot="paper-editor"><canvas id="pad-correction" data-pad-id="correction" role="img" aria-label="红笔订正画布"></canvas></div>
    </section>
    <section class="pad-host" data-container="scratchpad">
      <h2>独立演算草稿纸</h2>
      <div class="pad-surface" data-slot="paper-editor"><canvas id="pad-scratch" data-pad-id="scratch" role="img" aria-label="演算草稿画布"></canvas></div>
    </section>
  </main>
  <script>
    const LOGICAL_W = 1000;
    const LOGICAL_H = 600;
    const state = { formal: [], memo: [], correction: [], scratch: [] };
    function quantize(v) { const r = Math.round(v * 10) / 10; return Object.is(r, -0) ? 0 : r; }
    function sampleLogical(canvas, clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const rx = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
      const ry = rect.height > 0 ? Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)) : 0;
      return { x: quantize(rx * LOGICAL_W), y: quantize(ry * LOGICAL_H) };
    }
    function syncBackingAndPaint(canvas, padId) {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
      const bw = Math.max(1, Math.min(4096, Math.round((rect.width || 500) * dpr)));
      const bh = Math.max(1, Math.min(4096, Math.round((rect.height || 300) * dpr)));
      if (canvas.width !== bw) canvas.width = bw;
      if (canvas.height !== bh) canvas.height = bh;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, bw, bh);
      const sx = bw / LOGICAL_W;
      const sy = bh / LOGICAL_H;
      for (const stroke of state[padId]) {
        if (!stroke.points.length) continue;
        ctx.save();
        ctx.strokeStyle = stroke.color || '#1C1B1A';
        ctx.lineWidth = 2.5 * sx;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(stroke.points[0].x * sx, stroke.points[0].y * sy);
        for (let i = 1; i < stroke.points.length; i++) {
          ctx.lineTo(stroke.points[i].x * sx, stroke.points[i].y * sy);
        }
        ctx.stroke();
        ctx.restore();
      }
      canvas.setAttribute('data-stroke-count', String(state[padId].length));
    }
    async function loadServerBenchState() {
      const r = await fetch('/v22/bench-state');
      if (r.ok) {
        const saved = JSON.parse(await r.text());
        for (const k of Object.keys(state)) {
          if (Array.isArray(saved[k])) state[k] = saved[k];
        }
      }
      for (const el of document.querySelectorAll('canvas[data-pad-id]')) {
        syncBackingAndPaint(el, el.dataset.padId);
      }
    }
    let saveTail = Promise.resolve();
    const unconfirmed = new Set();
    function persistServerBenchState() {
      const body = JSON.stringify(state);
      const save = saveTail.then(async () => {
        const response = await fetch('/v22/bench-state', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        if (!response.ok) throw new Error('手写台保存失败，HTTP ' + response.status);
        if ((await response.json())?.ok !== true) throw new Error('手写台未收到保存成功的回执');
        unconfirmed.delete(save);
      }).catch((error) => ({ error }));
      unconfirmed.add(save);
      saveTail = save;
    }
    async function whenSaved() {
      // 每个等待者保留自己的快照，后续落笔不延长本次等待。
      const batch = unconfirmed.size ? [...unconfirmed] : [saveTail];
      const results = await Promise.all(batch);
      for (const save of batch) unconfirmed.delete(save);
      const failure = results.find(Boolean);
      if (failure) throw failure.error;
    }
    for (const canvas of document.querySelectorAll('canvas[data-pad-id]')) {
      const padId = canvas.dataset.padId;
      let active = null;
      new ResizeObserver(() => syncBackingAndPaint(canvas, padId)).observe(canvas);
      canvas.addEventListener('pointerdown', (e) => {
        active = { points: [sampleLogical(canvas, e.clientX, e.clientY)], color: padId === 'correction' ? '#B91C1C' : '#1C1B1A' };
      });
      canvas.addEventListener('pointermove', (e) => {
        if (!active) return;
        const pt = sampleLogical(canvas, e.clientX, e.clientY);
        const last = active.points[active.points.length - 1];
        const dx = pt.x - last.x, dy = pt.y - last.y;
        if (dx * dx + dy * dy >= 0.35 * 0.35) active.points.push(pt);
      });
      canvas.addEventListener('pointerup', (e) => {
        if (!active) return;
        const pt = sampleLogical(canvas, e.clientX, e.clientY);
        const last = active.points[active.points.length - 1];
        if (pt.x !== last.x || pt.y !== last.y) active.points.push(pt);
        state[padId].push(active);
        active = null;
        syncBackingAndPaint(canvas, padId);
        persistServerBenchState();
      });
    }
    window.__ownclassInkBench = {
      whenSaved,
      getState: () => JSON.parse(JSON.stringify(state)),
      sampleAtRatio: (padId, rx, ry) => {
        const c = document.getElementById('pad-' + padId);
        const r = c.getBoundingClientRect();
        return sampleLogical(c, r.left + r.width * rx, r.top + r.height * ry);
      },
      setDarkTheme: (on) => {
        document.body.classList.toggle('dark', Boolean(on));
        document.documentElement.classList.toggle('dark', Boolean(on));
      },
      ready: loadServerBenchState(),
    };
  </script>
</body>
</html>`;
}
