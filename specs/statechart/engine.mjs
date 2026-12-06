import { performance } from 'node:perf_hooks';

const BREAKS_CLS = '  classDef breaks fill:#fee2e2,stroke:#dc2626,stroke-width:2.5px,color:#7f1d1d;';
const MAY_BREAK_CLS = '  classDef mayBreak fill:#fef3c7,stroke:#d97706,stroke-width:2px,stroke-dasharray: 5 3,color:#78350f;';
const escMmd = (raw) => String(raw).replace(/\r?\n/g, '<br/>').replace(/"/g, "'");
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isPlainObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function failSoundness(name, coveredFiles, wallStart, errorMessage) {
  return {
    name: String(name ?? 'unknown'), coveredFiles: Array.isArray(coveredFiles) ? [...coveredFiles] : [],
    exitCode: 2, wallMs: Math.round(performance.now() - wallStart), statesExplored: 0, transitionsExplored: 0,
    chartStateCount: 0, visibleArrowCount: 0, hiddenActionCounts: {}, brokenInvariantIds: [],
    counterexamples: [], chartMmd: '', reportMd: '', errorMessage,
  };
}

function parseChartState(raw, expectedMode, expectedRegions) {
  if (isNonEmptyStr(raw)) {
    return expectedMode && expectedMode !== 'flat'
      ? { error: `Inconsistent view.state() form: expected ${expectedMode}, got string.` }
      : { mode: 'flat', chartKey: raw, display: raw, pathParts: [raw], regions: null };
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0 || !raw.every(isNonEmptyStr)) return { error: 'view.state() array must contain non-empty strings.' };
    return expectedMode && expectedMode !== 'hierarchy'
      ? { error: `Inconsistent view.state() form: expected ${expectedMode}, got array.` }
      : { mode: 'hierarchy', chartKey: JSON.stringify(raw), display: raw.join(' / '), pathParts: [...raw], regions: null };
  }
  if (isPlainObj(raw)) {
    const keys = Object.keys(raw);
    if (keys.length === 0 || !keys.every((k) => isNonEmptyStr(k) && isNonEmptyStr(raw[k]))) return { error: 'view.state() regions object requires non-empty string keys/values.' };
    if (expectedMode && expectedMode !== 'regions') return { error: `Inconsistent view.state() form: expected ${expectedMode}, got object.` };
    if (expectedRegions && (keys.length !== expectedRegions.length || keys.some((k, i) => k !== expectedRegions[i]))) return { error: 'view.state() regions object must keep identical region keys in order.' };
    const pairs = keys.map((k) => [k, raw[k]]);
    return { mode: 'regions', chartKey: JSON.stringify(pairs), display: pairs.map(([k, v]) => `${k}: ${v}`).join(' · '), pathParts: null, regions: raw, regionNames: keys };
  }
  return { error: 'view.state() must return a non-empty string, string[], or plain regions object.' };
}

function badgeLabel(base, breaksList, mayBreakList) {
  const parts = [escMmd(base)];
  if (breaksList.length > 0) parts.push(`【违反: ${escMmd(breaksList.join(', '))}】`);
  if (mayBreakList.length > 0) parts.push(`【部分路径违反: ${escMmd(mayBreakList.join(', '))}】`);
  return parts.join('<br/>');
}

function renderHierarchy(node, indent, out) {
  for (const [seg, child] of node.children.entries()) {
    if (child.leaf && child.children.size === 0) { out.push(`${indent}${child.leaf.id}["${child.leaf.fullLabel}"]`); continue; }
    out.push(`${indent}subgraph ${child.subId}["${escMmd(seg)}"]`);
    if (child.leaf) out.push(`${indent}  ${child.leaf.id}["${child.leaf.fullLabel}"]`);
    renderHierarchy(child, `${indent}  `, out);
    out.push(`${indent}end`);
  }
}

export async function verifyAndCompileStatechart(opts) {
  const wallStart = performance.now();
  const name = String(opts?.name ?? 'statechart');
  const coveredFiles = Array.isArray(opts?.coveredFiles) ? [...opts.coveredFiles] : [];
  const view = opts?.view;
  if (!view || typeof view.state !== 'function' || !isNonEmptyStr(view.title)) {
    return failSoundness(name, coveredFiles, wallStart, 'Invalid view: non-empty view.title and view.state() function are required.');
  }
  if ((view.step !== undefined && typeof view.step !== 'function') || (view.group !== undefined && typeof view.group !== 'function')) {
    return failSoundness(name, coveredFiles, wallStart, 'Invalid view: view.step and view.group must be functions when provided.');
  }
  const stateKeyFn = opts?.stateKey ?? ((v) => JSON.stringify(v));
  const maxStates = opts?.maxStates ?? 500;
  const invariants = Array.isArray(opts?.invariants) ? opts.invariants : [];
  const rawInitial = typeof opts?.initialStates === 'function' ? await opts.initialStates() : opts?.initialStates;
  if (!Array.isArray(rawInitial) || rawInitial.length === 0) {
    return failSoundness(name, coveredFiles, wallStart, 'Invalid model: initialStates must yield at least one state.');
  }

  const varsByKey = new Map(), firstTraceByKey = new Map(), brokenByModelKey = new Map(), shortestByInv = new Map();
  const queue = [], initialKeys = [], transitions = [], seenTransitions = new Set();
  for (const initVars of rawInitial) {
    const k = stateKeyFn(initVars);
    if (!varsByKey.has(k)) { varsByKey.set(k, initVars); firstTraceByKey.set(k, []); queue.push(k); initialKeys.push(k); }
  }

  while (queue.length > 0) {
    const curKey = queue.shift(), curVars = varsByKey.get(curKey), curTrace = firstTraceByKey.get(curKey);
    for (const inv of invariants) {
      const detail = inv.check(curVars);
      if (detail !== null && detail !== undefined) {
        if (!brokenByModelKey.has(curKey)) brokenByModelKey.set(curKey, new Map());
        brokenByModelKey.get(curKey).set(inv.id, String(detail));
        if (!shortestByInv.has(inv.id)) shortestByInv.set(inv.id, { inv, modelKey: curKey, vars: curVars, detail: String(detail), trace: curTrace });
      }
    }
    if (varsByKey.size >= maxStates && queue.length > 0) continue;
    for (const item of (await opts.nextSteps(curVars)) ?? []) {
      const nextKey = stateKeyFn(item.next), dedup = `${curKey}\0${item.action}\0${nextKey}`;
      if (!seenTransitions.has(dedup)) { seenTransitions.add(dedup); transitions.push({ fromKey: curKey, toKey: nextKey, action: item.action }); }
      if (!varsByKey.has(nextKey) && varsByKey.size < maxStates) {
        varsByKey.set(nextKey, item.next);
        firstTraceByKey.set(nextKey, [...curTrace, { fromKey: curKey, toKey: nextKey, action: item.action }]);
        queue.push(nextKey);
      }
    }
  }

  let viewMode = null, regionNames = null, nodeSeq = 1;
  const projectedByModelKey = new Map(), chartStates = new Map();
  for (const [mKey, vars] of varsByKey.entries()) {
    const parsed = parseChartState(view.state(vars), viewMode, regionNames);
    if (parsed.error) return failSoundness(name, coveredFiles, wallStart, parsed.error);
    viewMode = parsed.mode;
    if (parsed.regionNames) regionNames = parsed.regionNames;
    const grp = view.group ? view.group(vars) : null;
    if (grp !== null && grp !== undefined && !isNonEmptyStr(grp)) return failSoundness(name, coveredFiles, wallStart, 'Invalid view: view.group() must return non-empty string or null.');
    projectedByModelKey.set(mKey, parsed);
    if (!chartStates.has(parsed.chartKey)) chartStates.set(parsed.chartKey, { id: `S${nodeSeq++}`, ...parsed, modelKeys: new Set(), groups: new Set(), hasNullGroup: false });
    const cs = chartStates.get(parsed.chartKey);
    cs.modelKeys.add(mKey);
    if (grp) cs.groups.add(grp); else cs.hasNullGroup = true;
  }

  const stepEvalByDedup = new Map(), hiddenActionCounts = {}, actionArrowStats = new Map(), visibleArrowsMap = new Map();
  const crossOutTotal = new Map(), visibleOutTotal = new Map(), visibleAdj = new Map([...chartStates.keys()].map((ck) => [ck, new Set()]));
  for (const tr of transitions) {
    const fromP = projectedByModelKey.get(tr.fromKey), toP = projectedByModelKey.get(tr.toKey);
    if (!fromP || !toP || fromP.chartKey === toP.chartKey) continue;
    crossOutTotal.set(fromP.chartKey, (crossOutTotal.get(fromP.chartKey) ?? 0) + 1);
    const rawStep = view.step ? view.step(tr.action, varsByKey.get(tr.fromKey), varsByKey.get(tr.toKey)) : tr.action;
    if (rawStep !== null && !isNonEmptyStr(rawStep)) return failSoundness(name, coveredFiles, wallStart, `Invalid view.step() return for action "${tr.action}".`);
    stepEvalByDedup.set(`${tr.fromKey}\0${tr.action}\0${tr.toKey}`, rawStep);
    const gId = `${fromP.chartKey}\0${toP.chartKey}\0${tr.action}`;
    const stat = actionArrowStats.get(gId) ?? { fromDisplay: fromP.display, toDisplay: toP.display, action: tr.action, hidden: 0, visible: 0 };
    actionArrowStats.set(gId, stat);
    if (rawStep === null) { stat.hidden += 1; hiddenActionCounts[tr.action] = (hiddenActionCounts[tr.action] ?? 0) + 1; continue; }
    stat.visible += 1;
    visibleOutTotal.set(fromP.chartKey, (visibleOutTotal.get(fromP.chartKey) ?? 0) + 1);
    visibleAdj.get(fromP.chartKey).add(toP.chartKey);
    if (viewMode !== 'regions') visibleArrowsMap.set(`${fromP.chartKey}\0${toP.chartKey}\0${rawStep}`, { fromKey: fromP.chartKey, toKey: toP.chartKey, label: rawStep });
  }

  for (const st of actionArrowStats.values()) {
    if (st.hidden > 0 && st.visible > 0) return failSoundness(name, coveredFiles, wallStart, `View soundness violation (partial step hiding): action "${st.action}" between "${st.fromDisplay}" and "${st.toDisplay}" hides ${st.hidden} and shows ${st.visible}.`);
  }
  for (const [cKey, cs] of chartStates.entries()) {
    if ((crossOutTotal.get(cKey) ?? 0) > 0 && (visibleOutTotal.get(cKey) ?? 0) === 0) return failSoundness(name, coveredFiles, wallStart, `View soundness violation (false dead-end): chart state "${cs.display}" hides all outgoing transitions.`);
  }
  const reachableChart = new Set(initialKeys.map((ik) => projectedByModelKey.get(ik).chartKey));
  const rQueue = [...reachableChart];
  while (rQueue.length > 0) for (const nk of visibleAdj.get(rQueue.shift()) ?? []) if (!reachableChart.has(nk)) { reachableChart.add(nk); rQueue.push(nk); }
  if (reachableChart.size < chartStates.size) {
    const miss = [...chartStates.values()].filter((c) => !reachableChart.has(c.chartKey)).map((c) => c.display);
    return failSoundness(name, coveredFiles, wallStart, `View soundness violation (unreachable chart state): [${miss.join(', ')}] unreachable from Start.`);
  }

  for (const cs of chartStates.values()) {
    const counts = new Map();
    for (const mk of cs.modelKeys) for (const invId of brokenByModelKey.get(mk)?.keys() ?? []) counts.set(invId, (counts.get(invId) ?? 0) + 1);
    cs.breaks = []; cs.mayBreak = [];
    for (const [invId, cnt] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) (cnt === cs.modelKeys.size ? cs.breaks : cs.mayBreak).push(invId);
    cs.fullLabel = badgeLabel(viewMode === 'hierarchy' ? cs.pathParts[cs.pathParts.length - 1] : cs.display, cs.breaks, cs.mayBreak);
  }

  const mmdLines = ['flowchart TD', `  %% ${escMmd(view.title)}`, '  Start(( ))'];
  let chartStateCount = chartStates.size, visibleArrowCount = visibleArrowsMap.size;
  if (viewMode === 'regions') {
    const regNodes = new Map();
    let regSeq = 1;
    for (let i = 0; i < regionNames.length; i += 1) {
      const rName = regionNames[i], rMap = new Map();
      regNodes.set(rName, rMap);
      for (const cs of chartStates.values()) {
        const val = cs.regions[rName];
        if (!rMap.has(val)) rMap.set(val, { id: `R${i + 1}_S${regSeq++}`, val, combos: [], breaks: new Set(), mayBreak: new Set() });
        rMap.get(val).combos.push(cs);
      }
    }
    for (const inv of invariants) {
      let marked = false;
      for (const rMap of regNodes.values()) for (const rn of rMap.values()) {
        if (rn.combos.every((c) => c.breaks.includes(inv.id))) { rn.breaks.add(inv.id); marked = true; }
        else if (rn.combos.every((c) => c.breaks.includes(inv.id) || c.mayBreak.includes(inv.id))) { rn.mayBreak.add(inv.id); marked = true; }
      }
      if (!marked) for (const cs of chartStates.values()) if (cs.breaks.includes(inv.id) || cs.mayBreak.includes(inv.id)) for (const rName of regionNames) regNodes.get(rName).get(cs.regions[rName]).mayBreak.add(inv.id);
    }
    const initRegIds = new Set();
    for (const ik of initialKeys) for (const rName of regionNames) initRegIds.add(regNodes.get(rName).get(projectedByModelKey.get(ik).regions[rName]).id);
    for (const id of initRegIds) mmdLines.push(`  Start --> ${id}`);
    chartStateCount = 0;
    for (let i = 0; i < regionNames.length; i += 1) {
      mmdLines.push(`  subgraph REG_${i + 1}["${escMmd(regionNames[i])}"]`);
      for (const rn of regNodes.get(regionNames[i]).values()) { chartStateCount += 1; mmdLines.push(`    ${rn.id}["${badgeLabel(rn.val, [...rn.breaks], [...rn.mayBreak])}"]`); }
      mmdLines.push('  end');
    }
    const regArrows = new Map();
    for (const tr of transitions) {
      const stepLabel = stepEvalByDedup.get(`${tr.fromKey}\0${tr.action}\0${tr.toKey}`);
      if (!stepLabel) continue;
      const fromP = projectedByModelKey.get(tr.fromKey), toP = projectedByModelKey.get(tr.toKey);
      for (const rName of regionNames) {
        if (fromP.regions[rName] === toP.regions[rName]) continue;
        const cond = !stepLabel.endsWith(']') && regionNames.length > 1 ? ` [当 ${regionNames.filter((x) => x !== rName).map((x) => fromP.regions[x]).join('，')}]` : '';
        const fn = regNodes.get(rName).get(fromP.regions[rName]).id, tn = regNodes.get(rName).get(toP.regions[rName]).id, lbl = `${stepLabel}${cond}`;
        regArrows.set(`${fn}\0${tn}\0${lbl}`, { fn, tn, lbl });
      }
    }
    visibleArrowCount = regArrows.size;
    for (const a of regArrows.values()) mmdLines.push(`  ${a.fn} -->|"${escMmd(a.lbl)}"| ${a.tn}`);
    mmdLines.push(BREAKS_CLS, MAY_BREAK_CLS);
    for (const rMap of regNodes.values()) for (const rn of rMap.values()) {
      if (rn.breaks.size > 0) mmdLines.push(`  class ${rn.id} breaks;`);
      else if (rn.mayBreak.size > 0) mmdLines.push(`  class ${rn.id} mayBreak;`);
    }
  } else {
    for (const id of new Set(initialKeys.map((ik) => chartStates.get(projectedByModelKey.get(ik).chartKey).id))) mmdLines.push(`  Start --> ${id}`);
    if (viewMode === 'hierarchy') {
      const root = { children: new Map() };
      let subSeq = 1;
      for (const cs of chartStates.values()) {
        let cur = root;
        for (const seg of cs.pathParts) {
          if (!cur.children.has(seg)) cur.children.set(seg, { subId: `H${subSeq++}`, children: new Map(), leaf: null });
          cur = cur.children.get(seg);
        }
        cur.leaf = cs;
      }
      renderHierarchy(root, '  ', mmdLines);
    } else {
      const byGroup = new Map(), ungrouped = [];
      for (const cs of chartStates.values()) {
        if (!cs.hasNullGroup && cs.groups.size === 1) { const g = [...cs.groups][0]; if (!byGroup.has(g)) byGroup.set(g, []); byGroup.get(g).push(cs); }
        else ungrouped.push(cs);
      }
      let gSeq = 1;
      for (const [gName, list] of byGroup.entries()) {
        mmdLines.push(`  subgraph G${gSeq++}["${escMmd(gName)}"]`);
        for (const cs of list) mmdLines.push(`    ${cs.id}["${cs.fullLabel}"]`);
        mmdLines.push('  end');
      }
      for (const cs of ungrouped) mmdLines.push(`  ${cs.id}["${cs.fullLabel}"]`);
      if (view.colors) {
        let cSeq = 1;
        for (const [gName, list] of byGroup.entries()) {
          const spec = view.colors[gName];
          const css = typeof spec === 'string' ? spec : isPlainObj(spec) ? [['fill', spec.fill], ['stroke', spec.stroke], ['color', spec.color]].filter(([, v]) => v).map(([k, v]) => `${k}:${v}`).join(',') : '';
          if (!css) continue;
          const cls = `grp_${cSeq++}`;
          mmdLines.push(`  classDef ${cls} ${css};`);
          for (const cs of list) if (cs.breaks.length === 0 && cs.mayBreak.length === 0) mmdLines.push(`  class ${cs.id} ${cls};`);
        }
      }
    }
    for (const a of visibleArrowsMap.values()) mmdLines.push(`  ${chartStates.get(a.fromKey).id} -->|"${escMmd(a.label)}"| ${chartStates.get(a.toKey).id}`);
    mmdLines.push(BREAKS_CLS, MAY_BREAK_CLS);
    for (const cs of chartStates.values()) {
      if (cs.breaks.length > 0) mmdLines.push(`  class ${cs.id} breaks;`);
      else if (cs.mayBreak.size > 0 || cs.mayBreak.length > 0) mmdLines.push(`  class ${cs.id} mayBreak;`);
    }
  }

  const brokenInvariantIds = [...shortestByInv.keys()].sort();
  const counterexamples = brokenInvariantIds.map((invId) => {
    const rec = shortestByInv.get(invId);
    const steps = rec.trace.map((st, idx) => ({
      index: idx + 1, action: st.action,
      stepLabel: stepEvalByDedup.get(`${st.fromKey}\0${st.action}\0${st.toKey}`) ?? (view.step ? (view.step(st.action, varsByKey.get(st.fromKey), varsByKey.get(st.toKey)) ?? st.action) : st.action),
      fromChartState: projectedByModelKey.get(st.fromKey).display, toChartState: projectedByModelKey.get(st.toKey).display,
    }));
    return { invariantId: invId, promiseCn: rec.inv.promiseCn, harmCn: rec.inv.harmCn, detail: rec.detail, steps, failingChartState: projectedByModelKey.get(rec.modelKey).display, failingVars: rec.vars };
  });

  const wallMs = Math.round(performance.now() - wallStart);
  const hiddenSummary = Object.entries(hiddenActionCounts).map(([a, c]) => `${a} (${c} 步)`).join('、') || '无';
  const reportLines = [
    `# ${view.title} — 形式化状态图验证报告`, '',
    `- **验证目标**：\`${name}\``,
    `- **探索规模**：${varsByKey.size} 个可达底层状态 · ${transitions.length} 步状态转移（耗时 ${wallMs} ms）`,
    `- **状态图规模**：${chartStateCount} 个业务状态节点 · ${visibleArrowCount} 条可见动作边`,
    `- **隐藏的辅助/通用动作**：${hiddenSummary}`,
    `- **探索边界与假设**：${opts?.boundsNoteCn ?? '有界穷举模型'}`,
    `- **判定结论**：${brokenInvariantIds.length === 0 ? '全部业务承诺通过（0 违例）' : `捕获 ${brokenInvariantIds.length} 项业务承诺违例（${brokenInvariantIds.join(', ')}）`}`, '',
  ];
  if (counterexamples.length > 0) {
    reportLines.push('## 最短违例反例路径', '');
    for (const cx of counterexamples) {
      reportLines.push(`### 违例项：\`${cx.invariantId}\``, `- **业务承诺**：${cx.promiseCn}`, `- **破防危害**：${cx.harmCn}`, `- **现场表现**：${cx.detail}`, '');
      if (cx.steps.length === 0) reportLines.push(`1. 初始状态「${cx.failingChartState}」即触发违例（0 步）。`);
      else for (const s of cx.steps) reportLines.push(`${s.index}. 从「${s.fromChartState}」执行 **${s.stepLabel}** → 进入「${s.toChartState}」`);
      reportLines.push('');
    }
  }

  return {
    name, coveredFiles, exitCode: brokenInvariantIds.length === 0 ? 0 : 1, wallMs,
    statesExplored: varsByKey.size, transitionsExplored: transitions.length,
    chartStateCount, visibleArrowCount, hiddenActionCounts, brokenInvariantIds,
    counterexamples, chartMmd: mmdLines.join('\n'), reportMd: reportLines.join('\n'), errorMessage: null,
  };
}
