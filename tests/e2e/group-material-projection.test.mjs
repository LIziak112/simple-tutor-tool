import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

function startEphemeralServer(honoApp) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const url = `http://127.0.0.1${req.url ?? '/'}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) headers.set(k, v.join(', '));
      else if (typeof v === 'string') headers.set(k, v);
    }
    const resp = await honoApp.fetch(
      new Request(url, {
        method: req.method ?? 'GET',
        headers,
        ...(bodyBuf && req.method !== 'GET' && req.method !== 'HEAD' ? { body: bodyBuf } : {}),
      })
    );
    const resHeaders = {};
    resp.headers.forEach((val, key) => {
      resHeaders[key] = val;
    });
    res.writeHead(resp.status, resHeaders);
    res.end(Buffer.from(await resp.arrayBuffer()));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function normalizeBootstrapForNoninterference(boot) {
  return {
    specNodes: boot.spec.nodes,
    publicItems: boot.publicItems.map((it) => ({
      itemId: it.itemId,
      version: it.version,
      kind: it.kind,
      visibility: it.visibility,
      publicPayload: it.publicPayload,
    })),
    viewNodes: boot.initialView.nodes,
  };
}

function scanRecursiveStringsAndKeys(node, outKeys = new Set(), outStrings = []) {
  if (typeof node === 'string') {
    outStrings.push(node);
    return { outKeys, outStrings };
  }
  if (Array.isArray(node)) {
    for (const child of node) scanRecursiveStringsAndKeys(child, outKeys, outStrings);
    return { outKeys, outStrings };
  }
  if (typeof node === 'object' && node !== null) {
    for (const [k, v] of Object.entries(node)) {
      outKeys.add(k);
      scanRecursiveStringsAndKeys(v, outKeys, outStrings);
    }
  }
  return { outKeys, outStrings };
}

test('PR #208 (merged into #207): group shared materials compile into frozen spec, deduplicate with question refs, slice authorized segs, and satisfy strict observational noninterference', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-w4-grpmat-'));
  const dbDir = path.join(tmpDir, 'db');
  fs.mkdirSync(dbDir, { recursive: true });
  const v3 = createOwnClassV3Server({
    databasePath: path.join(dbDir, 'live.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    sharedDir: path.join(tmpDir, 'shared'),
  });
  const srv = await startEphemeralServer(v3.app);

  try {
    const nsId = 'ns_w4_grpmat';
    const teacherToken = v3.sessionStore.createSession({
      subjectType: 'teacher',
      subjectId: 't_main',
      namespaceId: nsId,
    }).token;
    const studentToken = v3.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'stu_1',
      namespaceId: nsId,
    }).token;

    const teacherClient = new OwnClassKernelClient({
      baseUrl: srv.baseUrl,
      headers: { 'x-portal': 'teacher', cookie: `tutor_session=${teacherToken}` },
    });
    const studentClient = new OwnClassKernelClient({
      baseUrl: srv.baseUrl,
      headers: { 'x-portal': 'student', cookie: `tutor_student_session=${studentToken}` },
    });

    const mdGroupOnly = `---
kind: practice
unit: u_grp_only
---

# 题组共享材料验收

::::material{id=mat-shared title="共享阅读材料一"}
GROUP_SHARED_UNIQUE_PROSE_2026：光合作用将光能转化为化学能。
::::

::::material{id=mat-unused title="未被引用的冗余材料"}
UNREFERENCED_MATERIAL_PROSE_NEVER_SEND
::::

::::group{id=grp-bio title="阅读材料回答第 1–2 题" label="1–2"}
::ref{material=mat-shared}
::ref{question=q-sub-1}
::ref{question=q-sub-2}
::::

::::question{id=q-sub-1 type=choice difficulty=2 knowledge="光合作用"}
光合作用发生在叶绿体中吗？
- [x] 是
- [ ] 否

:::hint
SECRET_HINT_TEXT_208
:::

:::solution
SECRET_SOLUTION_TEXT_208
:::
::::

::::question{id=q-sub-2 type=response difficulty=3 knowledge="能量转换"}
简述光反应与暗反应的联系。

:::answer
SECRET_REFERENCE_ANSWER_208
:::
::::

::::question{id=q-solo type=choice difficulty=1 knowledge="独立题"}
独立题无材料：水分子的化学式是？
- [x] H2O
- [ ] CO2
::::
`;

    const mdDirectControl = `---
kind: practice
unit: u_direct_ctrl
---

# 题内直接引用对照

::::material{id=mat-shared title="共享阅读材料一"}
GROUP_SHARED_UNIQUE_PROSE_2026：光合作用将光能转化为化学能。
::::

::::question{id=q-sub-1 type=choice difficulty=2 knowledge="光合作用"}
::ref{material=mat-shared}
光合作用发生在叶绿体中吗？
- [x] 是
- [ ] 否
::::
`;

    const buildSegmentedDoc = (secretVariant) => `---
kind: practice
unit: u_both_seg
---

# 组题双引去重与公开切段裁剪

::::material{id=mat-seg title="分段史料"}
:::seg{id=seg-1}
AUTHORIZED_SEG_ONE_TEXT
:::

:::seg{id=seg-2}
AUTHORIZED_SEG_TWO_TEXT
:::

:::seg{id=seg-3}
UNAUTHORIZED_SEG_THREE_${secretVariant}
:::
::::

::::material{id=mat-extra title="补充图表材料"}
SECOND_ORDERED_MATERIAL_PROSE
::::

::::material{id=mat-hidden title="隐藏冗余块"}
UNREFERENCED_HIDDEN_${secretVariant}
::::

::::group{id=grp-mix title="综合分析题"}
::ref{material=mat-seg segs=seg-1..seg-2}
::ref{question=q-mix-1}
::::

::::question{id=q-mix-1 type=response difficulty=3 knowledge="综合"}
::ref{material=mat-seg segs=seg-1..seg-2}
::ref{material=mat-extra}
结合前两段史料与补充材料作答。

:::hint
HINT_SECRET_${secretVariant}
:::

:::answer
MIX_SECRET_ANSWER_${secretVariant}
:::

:::solution
MIX_SECRET_SOLUTION_${secretVariant}
:::
::::
`;

    for (const [specId, src] of [
      ['spec_grp_only', mdGroupOnly],
      ['spec_direct_ctrl', mdDirectControl],
      ['spec_both_seg_a', buildSegmentedDoc('ALPHA_991')],
      ['spec_both_seg_b', buildSegmentedDoc('OMEGA_772')],
    ]) {
      const pub = await teacherClient.publishDocument({
        documentKind: 'ownclass.md-dsl',
        specId,
        specVersion: '1.0.0',
        presetId: 'instant_practice',
        source: src,
      });
      assert.equal(pub.ok, true, `publish ${specId} failed`);
    }

    const runGrp = await studentClient.startRun({
      operationId: 'op_grp_only_1',
      spec: { kind: 'registered', specId: 'spec_grp_only', specVersion: '1.0.0' },
    });
    const runCtrl = await studentClient.startRun({
      operationId: 'op_direct_ctrl_1',
      spec: { kind: 'registered', specId: 'spec_direct_ctrl', specVersion: '1.0.0' },
    });
    const runBothA = await studentClient.startRun({
      operationId: 'op_both_seg_a',
      spec: { kind: 'registered', specId: 'spec_both_seg_a', specVersion: '1.0.0' },
    });
    const runBothB = await studentClient.startRun({
      operationId: 'op_both_seg_b',
      spec: { kind: 'registered', specId: 'spec_both_seg_b', specVersion: '1.0.0' },
    });
    assert.equal(runGrp.ok && runCtrl.ok && runBothA.ok && runBothB.ok, true);

    const bootGrp = await studentClient.getBootstrap(runGrp.value.run.runId);
    const bootCtrl = await studentClient.getBootstrap(runCtrl.value.run.runId);
    const bootBothA = await studentClient.getBootstrap(runBothA.value.run.runId);
    const bootBothB = await studentClient.getBootstrap(runBothB.value.run.runId);
    assert.equal(bootGrp.ok && bootCtrl.ok && bootBothA.ok && bootBothB.ok, true);

    const grpQ1 = bootGrp.value.spec.nodes.find((n) => n.nodeId === 'q-sub-1');
    const grpQ2 = bootGrp.value.spec.nodes.find((n) => n.nodeId === 'q-sub-2');
    const grpSolo = bootGrp.value.spec.nodes.find((n) => n.nodeId === 'q-solo');
    const ctrlQ1 = bootCtrl.value.spec.nodes.find((n) => n.nodeId === 'q-sub-1');

    assert.deepEqual(grpQ1.materialRefs, [{ itemId: 'mat-shared', version: '1.0.0' }]);
    assert.deepEqual(grpQ2.materialRefs, [{ itemId: 'mat-shared', version: '1.0.0' }]);
    assert.deepEqual(grpQ1.materialRefs, ctrlQ1.materialRefs);
    assert.deepEqual(grpSolo.materialRefs, []);

    const { outKeys: grpKeys, outStrings: grpStrings } = scanRecursiveStringsAndKeys(bootGrp.value);
    assert.equal(grpKeys.has('answers'), false);
    assert.equal(grpKeys.has('solutionMd'), false);
    assert.equal(grpKeys.has('sourceMd'), false);
    assert.equal(grpKeys.has('restrictedAssets'), false);
    assert.equal(grpStrings.some((s) => s.includes('GROUP_SHARED_UNIQUE_PROSE_2026')), true);
    assert.equal(grpStrings.some((s) => s.includes('UNREFERENCED_MATERIAL_PROSE_NEVER_SEND')), false);
    assert.equal(grpStrings.some((s) => s.includes('SECRET_HINT_TEXT_208')), false);
    assert.equal(grpStrings.some((s) => s.includes('SECRET_SOLUTION_TEXT_208')), false);
    assert.equal(grpStrings.some((s) => s.includes('SECRET_REFERENCE_ANSWER_208')), false);

    const mixQ1 = bootBothA.value.spec.nodes.find((n) => n.nodeId === 'q-mix-1');
    assert.equal(mixQ1.materialRefs.length, 2, 'must deduplicate mat-seg and preserve order before mat-extra');
    assert.equal(mixQ1.materialRefs[1].itemId, 'mat-extra');

    const rawBootBothText = JSON.stringify(bootBothA.value);
    assert.equal(rawBootBothText.includes('AUTHORIZED_SEG_ONE_TEXT'), true);
    assert.equal(rawBootBothText.includes('AUTHORIZED_SEG_TWO_TEXT'), true);
    assert.equal(rawBootBothText.includes('SECOND_ORDERED_MATERIAL_PROSE'), true);
    assert.equal(rawBootBothText.includes('UNAUTHORIZED_SEG_THREE'), false);
    assert.equal(rawBootBothText.includes('UNREFERENCED_HIDDEN'), false);
    assert.equal(rawBootBothText.includes('MIX_SECRET_ANSWER'), false);

    assert.deepEqual(
      normalizeBootstrapForNoninterference(bootBothA.value),
      normalizeBootstrapForNoninterference(bootBothB.value),
      'Observational noninterference: mutating secret answers/solutions/hints/unauthorized segs/unreferenced materials MUST leave student bootstrap projection byte-identical'
    );
  } finally {
    await srv.close();
    v3.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
