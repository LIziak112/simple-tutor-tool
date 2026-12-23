import assert from 'node:assert/strict';
import { verifyAndCompileStatechart } from './engine.mjs';
import { importRepoModule } from './live-ts-loader.mjs';
import { scopedOutboxInvariants, scopedOutboxView } from './scoped-event-outbox.view.mjs';

export const OUTBOX_COVERED_FILES = [
  'apps/web/src/lib/event-queue-core.ts',
  'apps/web/src/portals/clients/scoped-event-outbox-client.ts',
  'apps/web/src/portals/subject-scope.ts',
];

const PRINCIPAL_A = Object.freeze({
  origin: 'https://www.ownclass.top:8787',
  studentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
});
const PRINCIPAL_B = Object.freeze({
  origin: 'https://www.ownclass.top:8787',
  studentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
});
const PRINCIPAL_A_PORT443 = Object.freeze({
  origin: 'https://www.ownclass.top',
  studentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
});
const ENTITY_SCOPE_A = 'space_class_a:lec-1';
const ENTITY_SCOPE_B = 'space_personal_p:lec-2';

const GUARDED_GLOBALS = ['navigator', 'document', 'window', 'localStorage', 'setInterval', 'clearInterval'];
const SAMPLE_FOCUS = Object.freeze({ type: 'lecture_section_focus', clientTs: 1_700_000_000_000, lectureId: ENTITY_SCOPE_A, headingIndex: 0 });
const SAMPLE_JUMP = Object.freeze({ type: 'lecture_toc_jump', clientTs: 1_700_000_000_000, lectureId: ENTITY_SCOPE_A, headingIndex: 1 });

function snapshotGlobalDescriptors() {
  return GUARDED_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
}

function restoreGlobalDescriptors(saved) {
  for (const [key, desc] of saved) {
    if (desc === undefined) delete globalThis[key];
    else Object.defineProperty(globalThis, key, desc);
  }
}

function setSyntheticDomEnv(online, visibility, origin = PRINCIPAL_A.origin) {
  const noop = () => {};
  const storageMap = new Map();
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: online, sendBeacon: () => true } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { visibilityState: visibility, addEventListener: noop, removeEventListener: noop } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin }, addEventListener: noop, removeEventListener: noop } });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => { storageMap.set(k, String(v)); },
      removeItem: (k) => { storageMap.delete(k); },
    },
  });
}

function createInspectableStore(initialJson) {
  const entries = new Map(JSON.parse(initialJson));
  return {
    get: async (k) => structuredClone(entries.get(k)),
    set: async (k, val) => { entries.set(k, structuredClone(val)); },
    del: async (k) => { entries.delete(k); },
    keys: async (prefix) => [...entries.keys()].filter((k) => k.startsWith(prefix)).sort(),
    totalCount: () => entries.size,
    serialize: () =>
      JSON.stringify(
        [...entries.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, val], idx) => {
          const sep = k.lastIndexOf(':');
          const stableKey = sep >= 0 ? `${k.slice(0, sep + 1)}slot_${idx}` : k;
          const rec = val ?? {};
          return [
            stableKey,
            {
              events: (rec.events ?? []).map((e) => ({ ...e, clientTs: 1_700_000_000_000, ...('viewId' in e ? { viewId: 'v_fixed' } : {}) })),
              viewId: 'v_fixed',
              ...(rec.eventIds ? { eventIds: rec.eventIds.map((_, j) => `00000000-0000-4000-8000-${String(idx * 100 + j).padStart(12, '0')}`) } : {}),
            },
          ];
        }),
      ),
  };
}

const isTerminalOrBroken = (v) =>
  v.scopeClosed || v.received403Or404 || v.droppedWithoutFullAck || v.leakedAcrossOwnerOrLecture || v.sentAfterScopeClosed || v.droppedDisposeTail;

export async function runScopedOutboxModelCheck(opts = {}) {
  const view = opts.view ?? scopedOutboxView;
  const savedGlobals = snapshotGlobalDescriptors();
  let resetStoreFn = null;

  try {
    const [eqMod, scopeMod, httpMod, telemetryMod] = await Promise.all([
      importRepoModule('apps/web/src/lib/event-queue-core.ts'),
      importRepoModule('apps/web/src/portals/subject-scope.ts'),
      importRepoModule('apps/web/src/portals/clients/http-runtime.ts'),
      importRepoModule('apps/web/src/portals/clients/telemetry-client.ts'),
    ]);
    const { createEventQueueCore, installEventStore, memoryEventStore } = eqMod;
    const { createSubjectScope } = scopeMod;
    const { createHttpRuntime } = httpMod;
    const { createTelemetryClient } = telemetryMod;
    resetStoreFn = () => installEventStore(memoryEventStore());

    Object.defineProperty(globalThis, 'setInterval', { configurable: true, writable: true, value: () => 0 });
    Object.defineProperty(globalThis, 'clearInterval', { configurable: true, writable: true, value: () => {} });

    return await verifyAndCompileStatechart({
      name: 'scoped-event-outbox',
      coveredFiles: OUTBOX_COVERED_FILES,
      boundsNoteCn:
        '单标签页下穷举 v2.2 登录态 ScopedEventOutboxClient 与无登录态 EventQueueCore 降级分支在断网暂存、切后台 sendBeacon、5xx 留仓、部分回执、跨 Principal / 跨 Space 实体 / 跨 :443 与 :8787 端口源隔离、主体作用域关闭、403 撤权终态及在途上报卸载 dispose() 下的全部交错',
      initialStates: () => [{
        online: true, visibility: 'visible', scopeClosed: false, storedBatches: 0,
        beaconSentUnacked: false, partialAckedOnce: false, isDeniedFlag: false, received403Or404: false,
        droppedWithoutFullAck: false, leakedAcrossOwnerOrLecture: false, sentAfterScopeClosed: false,
        retainedOrRetriedAfter403: false, droppedDisposeTail: false, storeEntriesJson: '[]',
      }],
      stateKey: (v) => JSON.stringify([
        v.online, v.visibility, v.scopeClosed, v.storedBatches, v.beaconSentUnacked, v.partialAckedOnce,
        v.isDeniedFlag, v.received403Or404, v.droppedWithoutFullAck, v.leakedAcrossOwnerOrLecture,
        v.sentAfterScopeClosed, v.retainedOrRetriedAfter403, v.droppedDisposeTail,
      ]),
      invariants: scopedOutboxInvariants,
      view,
      nextSteps: async (v) => {
        if (isTerminalOrBroken(v)) return [];
        const out = [];
        const mountScoped = (online, vis, fetchImpl, owner = PRINCIPAL_A, lectureId = ENTITY_SCOPE_A, quietMount = false, customSend = undefined) => {
          setSyntheticDomEnv(true, quietMount ? 'hidden' : vis, owner.origin);
          const st = createInspectableStore(v.storeEntriesJson);
          installEventStore(st);
          const scope = createSubjectScope({ type: 'student', id: owner.studentId }, fetchImpl);
          const { createEventQueue } = createTelemetryClient(createHttpRuntime(scope));
          const queue = createEventQueue({ scope: { kind: 'lecture', lectureId }, owner, beacon: () => true, ...(customSend ? { send: customSend } : {}) });
          setSyntheticDomEnv(online, vis, owner.origin);
          return { st, scope, queue };
        };

        if (v.storedBatches === 0 && v.online) {
          let calledNet = false;
          const hOff = mountScoped(false, 'visible', async () => { calledNet = true; return Response.json({ ok: true, data: {} }); });
          hOff.queue.track(SAMPLE_JUMP);
          await hOff.queue.flush();
          out.push({ action: 'go_offline_and_track', next: { ...v, online: false, storedBatches: hOff.st.totalCount(), droppedWithoutFullAck: hOff.st.totalCount() === 0 || calledNet, storeEntriesJson: hOff.st.serialize() } });

          const hBea = mountScoped(true, 'hidden', async (url) => {
            if (String(url).endsWith('/devices/register')) return Response.json({ ok: true, data: {} });
            throw new Error('Unexpected HTTP deliver on hidden beacon path');
          }, PRINCIPAL_A, ENTITY_SCOPE_A, true);
          hBea.queue.track(SAMPLE_FOCUS);
          hBea.queue.track(SAMPLE_JUMP);
          await hBea.queue.flush();
          out.push({ action: 'track_and_hide_beacon', next: { ...v, visibility: 'hidden', storedBatches: hBea.st.totalCount(), beaconSentUnacked: true, droppedWithoutFullAck: hBea.st.totalCount() === 0, storeEntriesJson: hBea.st.serialize() } });

          const h5xx = mountScoped(true, 'visible', async (url) => {
            if (String(url).endsWith('/devices/register')) return Response.json({ ok: true, data: {} });
            return new Response(JSON.stringify({ ok: false, error: 'INTERNAL', message: '502' }), { status: 502, headers: { 'content-type': 'application/json' } });
          }, PRINCIPAL_A, ENTITY_SCOPE_A, true);
          h5xx.queue.track(SAMPLE_FOCUS);
          h5xx.queue.track(SAMPLE_JUMP);
          await h5xx.queue.flush();
          out.push({ action: 'track_and_5xx', next: { ...v, storedBatches: h5xx.st.totalCount(), droppedWithoutFullAck: h5xx.st.totalCount() === 0, storeEntriesJson: h5xx.st.serialize() } });

          let releaseScoped = null;
          const scopedSentTypes = [];
          const hScDisp = mountScoped(true, 'visible', async () => Response.json({ ok: true, data: {} }), PRINCIPAL_A, ENTITY_SCOPE_A, false, async (events) => {
            scopedSentTypes.push(...events.map((e) => e.type));
            if (scopedSentTypes.length === 1) await new Promise((r) => { releaseScoped = r; });
          });
          const pSc = hScDisp.queue.flush();
          for (let i = 0; i < 128 && releaseScoped === null; i += 1) await Promise.resolve();
          if (releaseScoped === null) await new Promise((r) => setImmediate(r));
          for (let i = 0; i < 64 && releaseScoped === null; i += 1) await Promise.resolve();
          assert.notEqual(releaseScoped, null, 'customSend must enter in-flight state before dispose');
          hScDisp.queue.dispose();
          releaseScoped();
          await pSc;
          for (let i = 0; i < 64; i += 1) await Promise.resolve();
          await new Promise((r) => setImmediate(r));
          for (let i = 0; i < 32; i += 1) await Promise.resolve();
          out.push({ action: 'scoped_inflight_dispose', next: { ...v, droppedDisposeTail: !scopedSentTypes.includes('lecture_hidden') && hScDisp.st.totalCount() === 0 } });

          setSyntheticDomEnv(true, 'visible');
          const stUn = createInspectableStore('[]');
          installEventStore(stUn);
          let releaseUn = null;
          const unSentTypes = [];
          const qUn = createEventQueueCore(
            { scope: { kind: 'lecture', lectureId: 'lec-u' }, owner: undefined, beacon: null, send: async (events) => { unSentTypes.push(...events.map((e) => e.type)); if (unSentTypes.length === 1) await new Promise((r) => { releaseUn = r; }); } },
            { defaultSend: () => async () => {}, defaultBeacon: () => () => false, createScopedEventOutbox: () => { throw new Error('unused'); } },
          );
          const pUn = qUn.flush();
          for (let i = 0; i < 128 && releaseUn === null; i += 1) await Promise.resolve();
          if (releaseUn === null) await new Promise((r) => setImmediate(r));
          for (let i = 0; i < 64 && releaseUn === null; i += 1) await Promise.resolve();
          assert.notEqual(releaseUn, null, 'unscoped send must enter in-flight state before dispose');
          qUn.dispose();
          releaseUn();
          await pUn;
          for (let i = 0; i < 64; i += 1) await Promise.resolve();
          out.push({ action: 'unscoped_inflight_dispose', next: { ...v, droppedDisposeTail: !unSentTypes.includes('lecture_hidden') && stUn.totalCount() === 0 } });
        }

        if (!v.online) out.push({ action: 'go_online', next: { ...v, online: true } });

        if (v.storedBatches > 0 && v.online) {
          if (!v.partialAckedOnce) {
            const hPart = mountScoped(true, 'visible', async (url, init) => {
              if (String(url).endsWith('/devices/register')) return Response.json({ ok: true, data: {} });
              const body = JSON.parse(String(init?.body ?? '{}'));
              const partialIds = (body.delivery?.eventIds ?? []).slice(0, 1);
              return Response.json({ ok: true, data: { accepted: partialIds.length, acknowledgedIds: partialIds } });
            }, PRINCIPAL_A, ENTITY_SCOPE_A, true);
            await hPart.queue.flush();
            out.push({ action: 'flush_partial_ack', next: { ...v, visibility: 'visible', beaconSentUnacked: false, partialAckedOnce: true, storedBatches: hPart.st.totalCount(), droppedWithoutFullAck: hPart.st.totalCount() === 0, storeEntriesJson: hPart.st.serialize() } });
          }

          const hFull = mountScoped(true, 'visible', async (url, init) => {
            if (String(url).endsWith('/devices/register')) return Response.json({ ok: true, data: {} });
            const body = JSON.parse(String(init?.body ?? '{}'));
            return Response.json({ ok: true, data: { accepted: (body.delivery?.eventIds ?? []).length, acknowledgedIds: body.delivery?.eventIds ?? [] } });
          }, PRINCIPAL_A, ENTITY_SCOPE_A, true);
          await hFull.queue.flush();
          out.push({ action: 'flush_full_ack', next: { ...v, visibility: 'visible', beaconSentUnacked: false, partialAckedOnce: false, storedBatches: hFull.st.totalCount(), storeEntriesJson: hFull.st.serialize() } });

          let crossLeaked = false;
          for (const [probeOwner, probeEntity] of [
            [PRINCIPAL_B, ENTITY_SCOPE_A],
            [PRINCIPAL_A, ENTITY_SCOPE_B],
            [PRINCIPAL_A_PORT443, ENTITY_SCOPE_A],
          ]) {
            const hProbe = mountScoped(true, 'visible', async (url, init) => {
              if (String(url).endsWith('/devices/register')) return Response.json({ ok: true, data: {} });
              crossLeaked = true;
              const body = JSON.parse(String(init?.body ?? '{}'));
              return Response.json({ ok: true, data: { accepted: 1, acknowledgedIds: body.delivery?.eventIds ?? [] } });
            }, probeOwner, probeEntity, true);
            await hProbe.queue.flush();
            if (hProbe.st.totalCount() !== v.storedBatches) crossLeaked = true;
          }
          out.push({ action: 'probe_other_student_or_lecture', next: { ...v, leakedAcrossOwnerOrLecture: crossLeaked } });

          let sentAfterClose = false;
          const hClose = mountScoped(true, 'visible', async (url) => {
            if (String(url).endsWith('/devices/register')) return Response.json({ ok: true, data: {} });
            sentAfterClose = true;
            return Response.json({ ok: true, data: { accepted: 1, acknowledgedIds: [] } });
          }, PRINCIPAL_A, ENTITY_SCOPE_A, true);
          hClose.scope.close();
          await hClose.queue.flush().catch(() => {});
          out.push({ action: 'close_subject_scope', next: { ...v, scopeClosed: true, sentAfterScopeClosed: sentAfterClose } });

          let deliver403Calls = 0;
          const h403 = mountScoped(true, 'visible', async (url) => {
            if (String(url).endsWith('/devices/register')) return Response.json({ ok: true, data: {} });
            deliver403Calls += 1;
            return new Response(JSON.stringify({ ok: false, error: 'FORBIDDEN', message: '空间权限已撤回' }), { status: 403, headers: { 'content-type': 'application/json' } });
          }, PRINCIPAL_A, ENTITY_SCOPE_A, true);
          await h403.queue.flush();
          const deniedAfter403 = h403.queue.isDenied();
          const remainingAfter403 = h403.st.totalCount();
          await h403.queue.flush();
          out.push({ action: 'server_rejects_403', next: { ...v, received403Or404: true, isDeniedFlag: deniedAfter403, storedBatches: remainingAfter403, retainedOrRetriedAfter403: !deniedAfter403 || remainingAfter403 > 0 || deliver403Calls > 1 } });
        }
        return out;
      },
    });
  } finally {
    resetStoreFn?.();
    restoreGlobalDescriptors(savedGlobals);
  }
}
