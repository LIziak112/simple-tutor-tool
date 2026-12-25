import assert from 'node:assert/strict';
import { hash } from 'node:crypto';

// 匹配完整行，保留两侧换行。原稿和执行稿全程按原始字节核对。
function lines(before, after) {
  return [Buffer.from('\n' + before + '\n'), Buffer.from('\n' + after + '\n')];
}

function insert(prefix, command, suffix) {
  return [lines(prefix + suffix, prefix + command + suffix)];
}

const answer = "{type:'attempt',i:0,answer:'student answer'}";
const submit = (student, run) => `c.write(${student},${run},'p08-attempt',${answer})`;
const singleRun = insert(
  " cmd('M','begin');", submit('s', "'M'") + ';',
  "cmd('M','seal');cmd('M','publish');cmd('M','grade',{i:0,epoch:0,bp:5000})",
);
const severalRuns = insert("  cmd(run,'begin');", submit('s', 'run') + ';', "cmd(run,'seal');cmd(run,'publish')");
const targets = insert("  cmd(id,'begin');", submit('s', 'id') + ';', "cmd(id,'seal');cmd(id,'publish')");
const disclosure = insert(' ', submit('s', "'A'") + '\n ', "cmd(s,'seal');cmd(t,'grade',{i:0,bp:2500,epoch:0})");
const restore = insert("  c.write(a,id,'1',{type:'begin'});", submit('a', 'id') + ';', "c.write(a,id,'2',{type:'seal'})");
const afterHint = insert(' ', submit('s', "'A'") + '\n ', "write(s,'seal')");
const edges = insert(' ', submit('a', "'x'") + '\n ', "c.write(a,'x','2',{type:'seal'})");
const portal = insert(
  '', `await ask(s,'write',{run:'B',nonce:'p08-attempt',command:${answer}})\n`,
  "await cmd(s,'seal');await cmd(t,'grade',{i:0,bp:4000,epoch:0});await cmd(t,'publish')",
);

// 按原来的四种命令核对身份、回执和事件，另核新增的学生作答。重启重试不能多出一行。
const http = [
  lines("  for(const type of ['begin','seal','publish'])await post({type})",
    `  const attempt={type:'attempt',i:0,answer:'student answer'}
  await post({type:'begin'})
  await post(attempt)
  for(const type of ['seal','publish'])await post({type})`),
  lines("  a.equal(count('oc_commands'),4);a.ok(pending()>0)",
    `  a.equal(count('oc_commands'),5);a.ok(pending()>0)
  const receipts=()=>db.prepare('SELECT * FROM oc_commands ORDER BY rowid').all()
  const rows=receipts()
  const verify=(row,actor,cmd,phase)=>{
   a.deepEqual(JSON.parse(row.k),['B',actor.role,actor.id,'A','/'+cmd.type])
   a.deepEqual(JSON.parse(row.body),cmd)
   const ack=JSON.parse(row.ack)
   a.equal(ack.phase,phase)
   const event=db.prepare('SELECT payload FROM causal_events WHERE seq=?').get(ack.seq)
   a.deepEqual(JSON.parse(event.payload).body.cmd,cmd)
  }
  verify(rows[0],s,{type:'begin'},'IN_PROGRESS')
  verify(rows[2],s,{type:'seal'},'SUBMITTED_FROZEN')
  verify(rows[3],t,{type:'publish'},'SUBMITTED_FROZEN')
  verify(rows[4],t,grade,'RELEASED')
  verify(rows[1],s,attempt,'IN_PROGRESS')
  a.equal(new Set(rows.map(row=>row.operation_key)).size,5)`),
  lines("  a.equal(count('causal_events'),events)",
    `  a.equal(count('causal_events'),events)
  a.deepEqual(receipts(),rows)`),
];

// 深度、五个覆盖标志及人工复核不变。拒绝的边也要核实错误种类和原状态。
const state = [
  lines("const actions=['begin','expire','extend','seal','publish','errata','grade','stale']",
    "const actions=['begin','attempt','expire','extend','seal','publish','errata','grade','stale']"),
  lines("   const {state:r,events}=apply(s,type,i)",
    `   const closed=type==='attempt'&&s.phase!=='IN_PROGRESS'
   const missing=(type==='grade'||type==='stale')&&!s.slots[i].submitted
   if(closed||missing){
    a.throws(()=>apply(s,type,i),{message:closed?'NOT_OPEN':'INVALID_OR_DENIED'})
    a.equal(JSON.stringify(s),key)
    continue
   }
   const {state:r,events,dispatch}=apply(s,type,i)`),
  lines("   a.equal(p,(f||p)&&r.published&&r.slots.every(x=>x.bp!==null))",
    `   const frozen=['SUBMITTED_FROZEN','RELEASED'].includes(s.phase)||
    (type==='seal'&&['IN_PROGRESS','LOCKED_EXPIRED'].includes(s.phase))
   a.equal(f||p,frozen)
   a.equal(r.published,s.published||type==='publish')
   a.equal(p,frozen&&r.published&&r.slots.every(x=>!x.submitted||x.bp!==null))`),
  lines(`    if(was){a.ok(f);flags.add('retract')}
    if(s.slots[i].bp===null)flags.add('inflight')`,
    `    if(s.slots[i].submitted){
     a.deepEqual(dispatch,[{i,epoch:s.slots[i].epoch+1}])
     if(was){a.ok(f);flags.add('retract')}
     if(s.slots[i].bp===null)flags.add('inflight')
    }else{
     const expected=structuredClone(s)
     expected.slots[i].epoch++
     a.deepEqual(r,expected)
     a.deepEqual(dispatch,[])
    }`),
  lines("    const x=r.slots[j]",
    `    const x=r.slots[j],before=s.slots[j]
    const submitted=type==='attempt'&&i===j
    a.equal(Boolean(x.submitted),submitted||Boolean(before.submitted))
    if(submitted||!x.submitted)a.equal(x.bp,null)
    if(submitted)a.equal(x.epoch,before.epoch+Number(Boolean(before.submitted)))`),
  lines("for(const t of ['begin','seal','publish','grade','errata'])m=apply(m,t).state",
    "for(const t of ['begin','attempt','seal','publish','grade','errata'])m=apply(m,t).state"),
  lines("console.log({states:seen.size,edges,flags})",
    `let blank=start(['manual','auto'])
for(const t of ['begin','seal','publish'])blank=apply(blank,t).state
a.equal(blank.phase,'RELEASED')
for(const i of [0,1]){
 const before=structuredClone(blank)
 a.equal(Boolean(blank.slots[i].submitted),false)
 a.equal(blank.slots[i].bp,null)
 a.throws(()=>apply(blank,'grade',i),{message:'INVALID_OR_DENIED'})
 a.deepEqual(blank,before)
 const {state,events,dispatch}=apply(blank,'errata',i)
 before.slots[i].epoch++
 a.deepEqual(state,before)
 a.deepEqual(events,[]);a.deepEqual(dispatch,[])
}
console.log({states:seen.size,edges,flags})`),
];

// 以保留的第一版执行稿为起点，逐边核对答题次数、协议代次与细则纪元。
const epochChecks = [
  lines("const apply=(s,type,i=0)=>step(s,{type:type==='stale'?'grade':type,i,epoch:s.slots[i].epoch-(type==='stale'?1:0),bp:5000})",
    `function initial(kinds){
 const state=start(kinds)
 for(const slot of state.slots){
  a.deepEqual([slot.attemptCount,slot.epoch,slot.errataEpoch],[0,0,1])
  a.equal(Boolean(slot.submitted),false)
 }
 return state
}
function apply(s,type,i=0,answer='student answer'){
 const cmd=type==='attempt'?{type,i,answer}:
  {type:type==='stale'?'grade':type,i,epoch:s.slots[i].epoch-(type==='stale'?1:0),bp:5000}
 const result=step(s,cmd)
 const corrected=type==='errata'&&s.phase!=='NOT_STARTED'
 const active=s.slots[i]
 const regrade=corrected&&active.attemptCount>0&&active.kind==='auto'
 a.deepEqual(result.dispatch,regrade?[{i,epoch:active.epoch+1}]:[])
 for(const [j,prior] of s.slots.entries()){
  const next=result.state.slots[j]
  const attempt=type==='attempt'&&i===j
  const correction=corrected&&i===j
  const repeat=attempt&&prior.attemptCount>0
  a.equal(next.attemptCount,prior.attemptCount+Number(attempt))
  a.equal(next.epoch,prior.epoch+Number(repeat||correction))
  a.equal(next.errataEpoch,prior.errataEpoch+Number(correction))
  a.equal(Boolean(next.submitted),prior.attemptCount>0||attempt)
 }
 return result
}`),
  lines("let queue=[start(['auto','auto'])],seen=new Set(),edges=0",
    "let queue=[initial(['auto','auto'])],seen=new Set(),edges=0"),
  lines("     expected.slots[i].epoch++",
    `     expected.slots[i].epoch++
     expected.slots[i].errataEpoch++`),
  lines("let m=start(['manual'])",
    "let m=initial(['manual'])"),
  lines("let blank=start(['manual','auto'])",
    "let blank=initial(['manual','auto'])"),
  lines(" before.slots[i].epoch++",
    ` before.slots[i].epoch++
 before.slots[i].errataEpoch++`),
  lines("console.log({states:seen.size,edges,flags})",
    `let explicit=apply(initial(['manual','auto']),'begin').state
explicit=apply(explicit,'attempt',0,null).state
for(const t of ['seal','publish'])explicit=apply(explicit,t).state
a.equal(explicit.phase,'SUBMITTED_FROZEN')
a.deepEqual(explicit.slots.map(x=>[x.attemptCount,x.bp]),[[1,null],[0,null]])
const evaluated=apply(explicit,'grade',0)
a.equal(evaluated.state.phase,'RELEASED')
a.equal(evaluated.state.slots[0].bp,5000)
a.deepEqual(evaluated.events,['Govern.RunReleased'])
console.log({states:seen.size,edges,flags})`),
];

// 同一学生、同一题锁。先验证独立场次拒绝且零写入，再核对教师明确开放的场次。
const aiChecks = [
  lines(" c.create({space,id:'t',role:'teacher'},space,'s',space,'q',['auto'])",
    " c.create({space,id:'t',role:'teacher'},space==='B'?'B-unassigned':space,'s',space,'q',['auto'])"),
  lines("await cmd(s,'begin')",
    `const student={space:'B',id:'s',role:'student'},teacher={space:'B',id:'t',role:'teacher'}
const unassigned='B-unassigned'
await ask(s,'write',{run:unassigned,nonce:'start-unassigned',command:{type:'begin'}})
const access=c.runAccess(student,unassigned)
a.equal(access.phase,'IN_PROGRESS')
a.deepEqual(access.ai.companion,{usable:false,reason:'assignment_closed'})
const closedView=await (await ask(s,'view',{run:unassigned})).json()
a.deepEqual(closedView,{question:{type:'fill',stemMd:'Solar'}})
const records=()=>Object.fromEntries([
 'staging_proposals_v22','cognitive_records_v22','oc_runs','oc_pages','oc_commands','causal_events',
 'oc_marks','entities','knowledge_edges','participant_draft_meta','oc_views','cohort_sessions','event_links'
].map(table=>[table,db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()]))
const changes=()=>svc.db.prepare('SELECT total_changes() n').get().n
const prior=records(),writes=changes()
a.deepEqual(prior.staging_proposals_v22,[])
a.deepEqual(prior.oc_marks,[])
await ask(s,'ai',{run:unassigned,suggestion:'test'},403)
a.equal(changes(),writes)
a.deepEqual(records(),prior)
c.createCohort(teacher,'open-B','B','q',{aiAssistance:'open',aiPolicyMode:'open_study'})
c.create(teacher,'B','s','B','q',['auto'],{cohortId:'open-B'})
await cmd(s,'begin')
a.deepEqual(c.runAccess(student,'B').ai.companion,{usable:true,mode:'open_study',reason:'assignment_override'})
a.deepEqual(await view(),closedView)`),
  lines("const ai=await (await ask(s,'ai',{run:'B',suggestion:'test'})).json()",
    `const {staging_proposals_v22:empty,...authorized}=records()
const ai=await (await ask(s,'ai',{run:'B',suggestion:'test'})).json()
a.deepEqual(ai.context,closedView)
a.deepEqual(empty,[])
const {staging_proposals_v22:staged,...unchanged}=records()
a.deepEqual(staged.map(row=>({...row})),[{key:ai.key,id:'s',space:'B',run:'B',suggestion:'test'}])
a.deepEqual(unchanged,authorized)`),
  lines("await ask(s,'write',{run:'B',nonce:'p08-attempt',command:{type:'attempt',i:0,answer:'student answer'}})",
    `await ask(s,'write',{run:'B',nonce:'p08-attempt',command:{type:'attempt',i:0,answer:'student answer'}})
const attempts=db.prepare("SELECT run,actor,payload FROM event_links JOIN causal_events USING(seq) WHERE json_extract(skeleton_json,'$.kind')='Attempt'").all()
a.deepEqual(attempts.map(x=>[x.run,x.actor,JSON.parse(x.payload).body.cmd]),[['B','s',{type:'attempt',i:0,answer:'student answer'}]])`),
];

// 原稿来自三份受保护清单。首版按 c4c8f1cb 计算，三份补充对照按 63ddad0c 留存的首版逐行独立计算。
const inputs = new Map([
  ['g3/bounds.mjs', {
    original: '2fdbc656bc6d8294b5fea1ebf4c1ebbcccdde3730bd4221fb1d54529eed54bfb',
    execution: '0f6190c7a3dcd183465a6814e21cdb4372674155e4a43c2092bcefb93797e975',
    edits: singleRun,
  }],
  ['g3/disclosure.mjs', {
    original: 'ab908ea0696aba03faabd9751ab647fe167cb967c6e1e3ec7180928e75bbd0bd',
    execution: '63abb25fb96371b4743ca68a895a0c501d616b1d697f5680add8f79fe8a10e39',
    edits: disclosure,
  }],
  ['g3/exits.mjs', {
    original: '6976d7d02249138454d1d0030dde3b5ff0caca4038158c813950d97274003254',
    execution: '17e7c419c2b30dcedf03c8328d31e3ceff1b72fa1dbd37fd2ddf72b67c87715e',
    edits: severalRuns,
  }],
  ['g3/flow.mjs', {
    original: 'b81a0145a0abb0114f5457131941325f4e06a89137705958b960c175426c086e',
    execution: 'dddf0cb89756be0adb388ade1ace2e71da38380283e313e68320029d885c8172',
    edits: severalRuns,
  }],
  ['g3/http.mjs', {
    original: '6a6b6ce996f0fb61c74d1153b48561b4d515d4b216d7af83259dfca6779049b1',
    execution: '0efedd9fe19d405e21d787cdca5ffc175fab395f18c6b6bc9c4af62280ee228b',
    edits: http,
  }],
  ['g3/outbox.mjs', {
    original: 'ed6d1b3713bf2576dfa90a8f66890e4f2d3984b9b98dabf671ae2fc47619b0a8',
    execution: 'dc50aced51354d3f8a08af06e2c946f5c854ce15a60b4c2063422378f0d12c13',
    edits: singleRun,
  }],
  ['g3/state.mjs', {
    original: 'e46ebf5b73eef8d2dbadb32673c049da4472ea6717c8a2257e450cf417f9b39b',
    first: '0c8776884aa9fadd535ac90a9e834b746921375acb3cf419a03dd5ebff2c48da',
    execution: '211d109e823ab8b5a71eee1349f0cdc8dede85fac65315c4f8b459047648d0b3',
    edits: state,
    additions: epochChecks,
  }],
  ['g3/targets.mjs', {
    original: 'f53264ce9bb48d1f3297c0e5b5c75b6717adb572314ebd375e011f0338b24f3c',
    execution: 'ca510ce78611d3df643ee494a60f45f4374362ae0e5f008eac176cfafab28962',
    edits: targets,
  }],
  ['g3/union.mjs', {
    original: '29142d559b963f6ff1e5e9870f8aaf641a87fac2df779091ef2562a66c6c5c15',
    execution: '1adb118729fdf61503fff7b166572ab536d8e1033f33fca45764aee53c74fb7c',
    edits: singleRun,
  }],
  ['g4/live.mjs', {
    original: '34601eb4459295d8ea6dc97e767a897e1e9ca3f2f4ac91273cea4191097e7efb',
    first: 'c0cdff71684024627587f02aa4dc55e2b52261767b0c3a8e637838bdadc49912',
    execution: 'ff98b7bf1b03dafeed27b81e8ecda5414b9623a068ca96eef20c1bc001737e67',
    edits: portal,
    additions: aiChecks,
  }],
  ['g4/restore.mjs', {
    original: '5dbec18195e8b1a88abcc7008b9789929d6695e45c04f52dae6f1566c974112f',
    execution: '827db02e826fb41df5b2e0ce27503c19901ba76b22b45d8469628be48c756608',
    edits: restore,
  }],
  ['supplemental/proposals.mjs', {
    original: '082f46284fee6e092de59e7dd2b2441763bf39320476304b74d905aca89fd729',
    first: '96db71fc5f3e766274bc638459aef1ad5f012bfb2995677b77252a8982db8e34',
    execution: '090f4d82c525368634cc2a0248279bf9278e7d05578a9456c6272164492fb14c',
    edits: portal,
    additions: aiChecks,
  }],
  ['checks/authority.mjs', {
    original: 'ed4e1f410a6ca3f3c97ebfb1e044d5e661d2ce971933dfa78f3836b47ea9b7d8',
    execution: 'caa17f29f17fb4a42fd4eb092d14a802f8b3faee565a4358f3b5414e66607f95',
    edits: afterHint,
  }],
  ['checks/context.mjs', {
    original: '98f5cd5b3856484f108110af4770c208b57ae3db8c0bd588fdec823ec1a50b16',
    execution: 'f2a9a92e82b812dd82a9cce62d07c4e97f8704f744fef5016ba837a06731bc23',
    edits: afterHint,
  }],
  ['checks/edges.mjs', {
    original: 'c1a7bdb89d9eaba06566eb985af03e798bc45d95a2083a82b55febb98d411ff4',
    execution: '96ff06088bf048d96dbbd047717aeb75c96493bcb049acf5d3267872009ecc0f',
    edits: edges,
  }],
]);

export const P08_SCRIPTS = Object.freeze([...inputs.keys()]);
assert.equal(P08_SCRIPTS.length, 15);

function checkedInput(relPath, originalBytes) {
  const input = inputs.get(relPath);
  assert.ok(input, `Unknown P08 script: ${relPath}`);
  assert.ok(Buffer.isBuffer(originalBytes));
  assert.equal(hash('sha256', originalBytes), input.original, `P08 original digest mismatch for ${relPath}`);
  return input;
}

function transform(relPath, bytes, edits, reverse = false) {
  let result = bytes;
  for (const [before, after] of reverse ? edits.toReversed() : edits) {
    const [from, to] = reverse ? [after, before] : [before, after];
    const at = result.indexOf(from);
    assert.ok(at >= 0 && at === result.lastIndexOf(from), `Expected one P08 fixture match in ${relPath}: ${from}`);
    result = Buffer.concat([result.subarray(0, at), to, result.subarray(at + from.length)]);
  }
  return result;
}

export function assertP08Input(relPath, originalBytes, executionBytes) {
  const { edits, execution, additions, first } = checkedInput(relPath, originalBytes);
  assert.ok(Buffer.isBuffer(executionBytes));
  assert.equal(hash('sha256', executionBytes), execution, `P08 execution digest mismatch for ${relPath}`);
  const previous = additions ? transform(relPath, executionBytes, additions, true) : executionBytes;
  if (additions) assert.equal(hash('sha256', previous), first, `P08 first execution digest mismatch for ${relPath}`);
  const restored = transform(relPath, previous, edits, true);
  assert.ok(restored.equals(originalBytes), `P08 original reconstruction mismatch for ${relPath}`);
  const rebuilt = transform(relPath, restored, edits);
  assert.ok(rebuilt.equals(previous), `P08 execution reconstruction mismatch for ${relPath}`);
  if (additions) {
    const updated = transform(relPath, rebuilt, additions);
    assert.ok(updated.equals(executionBytes), `Supplement reconstruction mismatch for ${relPath}`);
  }
}

export function buildP08Input(relPath, originalBytes) {
  const { edits, additions } = checkedInput(relPath, originalBytes);
  const previous = transform(relPath, originalBytes, edits);
  const executionBytes = additions ? transform(relPath, previous, additions) : previous;
  assertP08Input(relPath, originalBytes, executionBytes);
  return executionBytes;
}
