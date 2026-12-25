import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { paper, practice, questionIds } from './p06-corpus.mjs';

const v3 = 'd8655f2eff4b322d7e663d9f9f852a7f3472c551';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => hash(JSON.stringify(value));
const members = ['q-choice', 'q-response', 'q-matching'];
const shares = Array(10).fill(1000);
const answers = [
  { kind: 'judge', value: false },
  { kind: 'choice', index: 1 },
  { kind: 'multi', indexes: [0, 2] },
  { kind: 'fill', blanks: [['-5', '负五'], ['+5', '正五']] },
  { kind: 'final', answer: 'x = -2' },
  { kind: 'final', answer: '零下四摄氏度' },
  { kind: 'final', answer: '减负数等于加正数，结果为五。' },
  { kind: 'response', referenceMd: '气温从冰点以下升至冰点以上。', variantsMd: ['由早到午，北门气温逐渐回升。'] },
  { kind: 'matching', pairs: { 'slot-1': 'shade', 'slot-2': 'sun' } },
  { kind: 'ordering', sequence: ['place', 'wait', 'record'] },
];

function material(m) {
  return m?.id === 'weather' && m.contentMd?.includes('清晨北门的温度为负二摄氏度') &&
    m.contentMd.includes('树荫对应 {{slot-1}}，跑道对应 {{slot-2}}') &&
    same(m.anchors?.map(a => a.id), ['morning', 'afternoon']) &&
    same(m.slots?.map(s => [s.id, s.slotKind]), [['slot-1', 'match'], ['slot-2', 'match']]);
}

function group(g) {
  return g?.id === 'readings' && same(g.questionIds, members) && g.materialRefs?.[0]?.material === 'weather';
}

function completeQuestions(questions) {
  return questions.length === 10 && questions.every((q, i) =>
    q?.id === questionIds[i] && q.type === q.id.slice(2) && q.sourceMd?.includes('question{id=' + q.id + ' ') &&
    same(q.answers, answers[i])) &&
    questions[0].hints?.[0]?.includes('私有提示甲') && questions[0].solutionMd?.includes('私有解析甲') &&
    questions[9].orderingItems?.find(item => item.id === 'heat')?.distractor === true;
}

function clean(value) {
  const text = JSON.stringify(value);
  return !/"(?:answers?|referenceAnswer|analysisMd|solutionMd|referenceMd|variantsMd|sourceMd|rubric|hints?|distractor|pairs|sequence)"\s*:/i.test(text) &&
    !/私有提示|私有解析|distractor\s*=|\[x\]|\[\[[^\]]+\]\]|负五|正五|x = -2|零下四摄氏度|减负数等于加正数|从冰点以下升至冰点以上|由早到午/.test(text);
}

function playable(items) {
  return items.length === 10 && items.every((q, i) => q?.type === questionIds[i].slice(2) && q.stemMd?.length > 0) &&
    same(items[1].options?.map(o => o.text ?? o), ['两度', '六度', '四度']) &&
    same(items[2].options?.map(o => o.text ?? o), ['零下一度', '零度', '零下五度']) &&
    items[7].wordMin === 10 && items[7].wordMax === 60 &&
    items[7].materialRefs?.some(r => r.material === 'weather' && r.segs === 'morning') &&
    items[8].materialRefs?.some(r => r.material === 'weather' && r.slots === 'slot-1..slot-2') &&
    same(items[8].matchingOptions?.options?.map(o => [o.id, o.text]), [['sun', '阳光直射'], ['shade', '树叶遮挡']]) &&
    same(items[9].orderingItems?.map(item => item.id), ['record', 'place', 'wait', 'heat']);
}

function hasShared(slots, restricted) {
  return members.every(id => {
    const q = slots.find(s => s.id === id)?.[restricted ? 'restricted' : 'public'];
    const m = q?.materials?.[0];
    const g = q?.groups?.[0];
    return material(m) && group(g) && (!restricted || (m.sourceMd?.includes('::::material') && g.sourceMd?.includes('::::group')));
  });
}

export function checkSlots(slots) {
  const visible = slots.map(q => q.public);
  return {
    questionOrder: same(slots.map(q => q.id), questionIds),
    publicClean: clean(visible),
    publicFields: Boolean(playable(visible)),
    publicMaterial: hasShared(slots, false),
    restrictedFields: Boolean(completeQuestions(slots.map(q => q.restricted))),
    restrictedMaterial: hasShared(slots, true),
  };
}

function inspectParse(report, doc) {
  const questions = doc.units.flatMap(unit => unit.questions);
  report.counts = {
    units: doc.units.length, questions: questions.length, groups: doc.groups?.length, materials: doc.materials?.length,
    issues: doc.issues.length,
  };
  report.digests.parsed = digest(doc);
  report.checks.parse = {
    valid: doc.units.length === 1 && doc.issues.length === 0,
    questions: Boolean(completeQuestions(questions)),
    structure: Boolean(playable(questions) && doc.materials?.length === 1 && material(doc.materials[0]) &&
      doc.groups?.length === 1 && group(doc.groups[0])),
  };
}

function inspectLegacy(report, compiled) {
  if (!compiled.ok) throw new Error('LEGACY_COMPILATION_FAILED');
  const { items, spec } = compiled.value;
  const questions = items.filter(i => i.kind.startsWith('ownclass.question.'));
  const targets = spec.nodes.filter(n => n.materialRefs.length > 0);
  report.counts = { items: items.length, questions: questions.length, nodes: spec.nodes.length, withMaterial: targets.length };
  report.digests.legacy = digest(compiled.value);
  report.checks.legacyCompile = {
    contentItems: items.length === 12 && spec.nodes.length === 10 && same(targets.map(n => n.nodeId), members),
    material: Boolean(material(items.find(i => i.kind === 'ownclass.material')?.publicPayload)),
    group: Boolean(group(items.find(i => i.kind === 'ownclass.group')?.publicPayload)),
    publicClean: clean(items.map(i => i.publicPayload)),
    publicFields: Boolean(playable(questions.map(q => q.publicPayload))),
    restrictedFields: Boolean(completeQuestions(questions.map(q => q.restrictedAssets.question))),
  };
}

function inspectStorage(report, slots, target) {
  using reader = new DatabaseSync(join(target, 'workspace.db'), { readOnly: true });
  const revisions = space => reader.prepare('SELECT id,rev,body FROM entity_revisions WHERE space_id=? ORDER BY id').all(space);
  const original = revisions('author');
  const copied = revisions('class');
  const components = reader.prepare("SELECT id,slot,body FROM entity_components WHERE space_id='author' ORDER BY id,slot").all();
  const bodies = new Map(components.map(row => [row.id + '/' + row.slot, JSON.parse(row.body)]));
  const locks = reader.prepare('SELECT * FROM snapshot_locks ORDER BY lock_id').all();
  const [row] = locks;
  report.counts = {
    questions: slots.length, withMaterial: slots.filter(q => q.public.materials?.length).length,
    sourceComponents: components.length, sourceRevisions: original.length, locks: locks.length,
    copiedRevisions: copied.length, childCopies: copied.filter(r => questionIds.includes(r.id)).length,
    epoch: row?.errata_epoch ?? null,
  };
  report.digests.components = digest(components);
  report.digests.locks = digest(locks);
  report.digests.source = digest(original);
  report.digests.copied = digest(copied);
  report.checks.save = {
    componentPairs: components.length === 23 && slots.every(s =>
      same(bodies.get(s.id + '/public'), s.public) && same(bodies.get(s.id + '/restricted'), s.restricted)),
    manifest: same(bodies.get('paper/manifest'), paper.manifest),
    revisions: same(original.map(r => r.id), [...questionIds, 'paper'].sort()) && original.every(r =>
      r.rev === hash(r.body) && same(JSON.parse(r.body), bodies.get(r.id + '/restricted'))),
    publicClean: clean(components.filter(c => c.slot === 'public').map(c => JSON.parse(c.body))),
  };
  report.checks.lock = {
    identity: locks.length === 1 && row.lock_id === 'exam' && row.space_id === 'class',
    parent: Boolean(row && row.rev === original.find(r => r.id === 'paper')?.rev && row.rev === hash(row.restricted)),
    manifest: Boolean(row && same(JSON.parse(row.restricted).manifest, paper.manifest) && same(JSON.parse(row.weights), shares)),
    publicClean: Boolean(row && clean(JSON.parse(row.public))),
    parentAndChildren: original.length === 11 && same(copied, original),
    epochOne: row?.errata_epoch === 1,
  };
}

// 三种路径在各自的新进程中只处理一次。数据库安装、模块加载、结果复查和清理不计入业务段。
async function run(report, root, work) {
  if (!isAbsolute(root) || !['parse', 'native'].includes(report.mode)) throw new Error('INVALID_ARGUMENT');
  report.commit = execFileSync('git', ['--no-optional-locks', '-C', root, 'rev-parse', 'HEAD'],
    { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const file = join(work, 'weather.md');
  writeFileSync(file, practice, { flag: 'wx' });
  const source = readFileSync(file, 'utf8');
  report.input = { documents: 1, bytes: Buffer.byteLength(source), questions: 10, papers: 1,
    markdownSha256: hash(source), paperSha256: digest(paper) };
  if (report.input.bytes !== 3009 || report.input.markdownSha256 !== '03447fedbef430ccffecff34c913226015a3b097cac7282b10db05e037751f2a' ||
      report.input.paperSha256 !== 'bd8558b48174f3bb5c479a7447a2a26f07f6892559ad581a6fae0719a11e1286') {
    throw new Error('CORPUS_MISMATCH');
  }
  const entry = join(root, 'packages/md-dsl/dist/index.js');
  if (realpathSync(entry) !== realpathSync(join(root, 'node_modules/@tutor/md-dsl/dist/index.js'))) {
    throw new Error('PACKAGE_MISMATCH');
  }
  report.digests.dslEntry = hash(readFileSync(entry));
  const load = name => import(pathToFileURL(join(root, 'packages', name)));
  let start;
  let cpuStart;
  function measure(phase, fn) {
    report.stage = phase;
    cpuStart ??= process.cpuUsage();
    const begin = performance.now();
    start ??= begin;
    try {
      return fn();
    } finally {
      const end = performance.now();
      const cpu = process.cpuUsage(cpuStart);
      report.ms[phase] = end - begin;
      report.ms.total = end - start;
      report.cpuMs = { user: cpu.user / 1000, system: cpu.system / 1000 };
    }
  }

  if (report.mode === 'parse') {
    const { parseDocument } = await load('md-dsl/dist/index.js');
    report.operation = '@tutor/md-dsl.parseDocument';
    const result = measure('parse', () => parseDocument(source));
    report.stage = 'verify';
    inspectParse(report, result);
    return;
  }
  if (report.commit === v3) {
    const { OwnClassMdDslCompiler } = await load('ownclass-plugins/dist/compilers/md-dsl-compiler.js');
    const { buildHostAssignmentPreset } = await load('ownclass-plugins/dist/presets/spec-presets.js');
    const compiler = new OwnClassMdDslCompiler();
    const input = {
      namespaceId: 'teacher', ownerPrincipalId: 'author', specId: 'weather', specVersion: '1.0.0',
      source, preset: buildHostAssignmentPreset(false), nowIso: '2026-01-01T00:00:00.000Z',
    };
    report.operation = 'OwnClassMdDslCompiler.compile';
    report.gap = '旧编译生成内容项和规格文档，没有同义的跨空间父子锁和细则纪元。';
    const result = measure('legacyCompile', () => compiler.compile(input));
    report.stage = 'verify';
    inspectLegacy(report, result);
    return;
  }

  report.operation = 'L1.compileSlots/save/lock';
  const { compileSlots, lock, save } = await load('ownclass-l1/assets.mjs');
  const { install } = await load('ownclass-l2/kernel.mjs');
  const { openStores } = await load('authority-store/v22/storage.mjs');
  report.stage = 'open';
  const target = join(work, 'target');
  const stores = openStores(target);
  try {
    const db = stores.workspace;
    report.stage = 'install';
    install(db);
    const slots = measure('compile', () => compileSlots(source));
    measure('save', () => {
      for (const q of slots) save(db, 'author', q.id, q.restricted);
      save(db, 'author', 'paper', paper);
    });
    measure('lock', () => lock(db, 'author', 'paper', 'class', 'exam', shares, stores));
    report.stage = 'verify';
    report.digests.compiled = digest(slots);
    report.checks.compile = checkSlots(slots);
    inspectStorage(report, slots, target);
  } finally {
    stores.close();
  }
}

function safeCode(error) {
  for (const code of [error?.code, error?.message]) if (/^[A-Z][A-Z0-9_]{1,64}$/.test(code)) return code;
  return 'EXECUTION_FAILURE';
}

async function main(root, mode) {
  const report = {
    node: process.version, platform: process.platform, arch: process.arch,
    mode: ['parse', 'native'].includes(mode) ? mode : null, stage: 'prepare',
    warmups: 0, ms: { parse: null, legacyCompile: null, compile: null, save: null, lock: null, total: null },
    digests: {}, checks: {}, errors: [], cleaned: false,
  };
  let temp;
  try {
    temp = mkdtempDisposableSync(join(tmpdir(), 'oc-p06-batch-'));
    await run(report, root, temp.path);
    for (const [phase, checks] of Object.entries(report.checks)) {
      for (const [name, pass] of Object.entries(checks)) if (pass !== true) report.errors.push(phase + '.' + name);
    }
    report.stage = 'complete';
  } catch (error) {
    report.errors.push(report.stage + '.' + safeCode(error));
  } finally {
    try {
      temp?.remove();
      report.cleaned = Boolean(temp && !existsSync(temp.path));
    } catch (error) {
      report.errors.push('cleanup.' + safeCode(error));
    }
  }
  report.maxRSSKiB = process.resourceUsage().maxRSS;
  if (report.maxRSSKiB <= 0 || report.maxRSSKiB >= 512 * 1024) report.errors.push('peakRSS');
  report.ok = report.cleaned && report.stage === 'complete' && report.errors.length === 0;
  report.nativeAccepted = report.operation === 'L1.compileSlots/save/lock' ? report.ok : null;
  report.errorCount = report.errors.length;
  report.comparison = !report.ok ? 'invalid' : report.gap ? 'different-output' :
    report.mode === 'parse' ? 'matching-parse-digest-required' : 'matching-native-result-required';
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = report.stage === 'complete' ? 1 : 2;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main(process.argv[2] ?? '', process.argv[3]);
}
