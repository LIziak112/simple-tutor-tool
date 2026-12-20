import {randomUUID} from 'node:crypto'
import {step,start} from './run.mjs'
import {transaction} from '../ownclass-l1/assets.mjs'
import {append} from '../ownclass-l2/kernel.mjs'
import {isDeepStrictEqual} from 'node:util'
const ok=x=>{if(!x)throw Error('INVALID_OR_DENIED')}
export function reduce(weights,epochs,events,sealed){
 ok(weights.every(w=>Number.isInteger(w)&&w>=0)&&weights.reduce((a,b)=>a+b,0)===10000)
 const all=new Map()
 for(const e of events){
  ok(Number.isSafeInteger(e.seq)&&e.seq>0&&Number.isInteger(e.i)&&e.i>=0&&e.i<weights.length)
  ok(!all.has(e.seq)||isDeepStrictEqual(all.get(e.seq),e))
  all.set(e.seq,e)
 }
 const sorted=[...all.values()].sort((a,b)=>a.seq-b.seq)
 let count=0,total=0,pending=false,needs_human_recheck=false
 for(const [i,w] of weights.entries()){
  const list=sorted.filter(e=>e.i===i)
  const attempt=list.findLast(e=>e.attempt===undefined)
  if(!attempt)continue
  count++
  const frontier=new Map()
  for(const e of list){
   if(e.attempt!==attempt.seq)continue
   ok(e.seq>attempt.seq&&Number.isInteger(e.bp)&&e.bp>=0&&e.bp<=10000&&Number.isFinite(e.weight)&&e.epoch<=epochs[i])
   if(!e.human&&e.epoch<epochs[i])continue
   for(const id of e.overrides??[]){
    const old=all.get(id)
    ok(id<e.seq&&old?.attempt===attempt.seq&&old.i===i)
    if(e.weight>=old.weight)frontier.delete(id)
   }
   frontier.set(e.seq,e)
  }
  const win=[...frontier.values()].sort((a,b)=>b.weight-a.weight||b.seq-a.seq)[0]
  if(!win){pending=true;continue}
  total+=win.bp*w
  needs_human_recheck ||= win.epoch<epochs[i]
 }
 const status=!sealed&&count<weights.length?(count?'PARTIAL_IN_PROGRESS':'UNATTEMPTED'):pending?'PENDING_EVAL':'EVALUATED'
 return {status,score:status==='EVALUATED'?Math.round(total/10000):null,needs_human_recheck}
}
export function connect(db){
 const run=(sql,...p)=>db.prepare(sql).run(...p)
 const get=(sql,...p)=>db.prepare(sql).get(...p)
 const json=JSON.stringify
 const key=(a,id)=>json([a.space,a.id,id])
 const check=a=>ok([a.space,a.id].every(x=>typeof x==='string'&&x.length))
 db.exec(`
 CREATE TABLE IF NOT EXISTS run_order(seq INTEGER PRIMARY KEY AUTOINCREMENT,rid TEXT UNIQUE) STRICT;
 CREATE TABLE IF NOT EXISTS event_links(seq INTEGER PRIMARY KEY,run TEXT,actor TEXT) STRICT;
 CREATE TABLE IF NOT EXISTS oc_runs(id TEXT PRIMARY KEY,space TEXT,student TEXT,lock TEXT,target TEXT,state TEXT,score INTEGER) STRICT;
 CREATE TABLE IF NOT EXISTS oc_pages(
  run TEXT REFERENCES oc_runs(id),slot INTEGER,layer TEXT,rev INTEGER NOT NULL,content TEXT NOT NULL,
  PRIMARY KEY(run,slot,layer)) STRICT;
 CREATE TABLE IF NOT EXISTS oc_deps(run TEXT REFERENCES oc_runs(id),target TEXT,PRIMARY KEY(run,target)) STRICT;
 CREATE INDEX IF NOT EXISTS oc_by_target ON oc_deps(target,run);
 INSERT OR IGNORE INTO oc_deps SELECT id,target FROM oc_runs;
 CREATE INDEX IF NOT EXISTS oc_target ON oc_runs(target,id);
 CREATE TABLE IF NOT EXISTS oc_views(target TEXT PRIMARY KEY,v INTEGER,applied INTEGER,body TEXT) STRICT;
 CREATE TABLE IF NOT EXISTS oc_marks(run TEXT,seq INTEGER PRIMARY KEY REFERENCES causal_events(seq),slot INTEGER,attempt INTEGER REFERENCES causal_events(seq),epoch INTEGER,human INTEGER) STRICT;
 CREATE INDEX IF NOT EXISTS oc_marks_run ON oc_marks(run,slot,seq);
 CREATE TABLE IF NOT EXISTS oc_commands(k TEXT PRIMARY KEY,body TEXT,ack TEXT) STRICT;
 CREATE TABLE IF NOT EXISTS oc_outbox(target TEXT,v INTEGER,PRIMARY KEY(target,v)) STRICT;`)
 let paused=false
 transaction(db,()=>{
  for(const [slot,table] of [['public','oc_public_search'],['restricted','oc_teacher_search']]){
   if(get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",table))continue
   db.exec(`CREATE TABLE ${table}(space_id TEXT,id TEXT,content TEXT NOT NULL,PRIMARY KEY(space_id,id)) STRICT;
    INSERT INTO ${table} SELECT space_id,id,body FROM entity_components WHERE slot='${slot}';
    CREATE TRIGGER ${table}_add AFTER INSERT ON entity_components WHEN NEW.slot='${slot}' BEGIN
     INSERT OR REPLACE INTO ${table} VALUES(NEW.space_id,NEW.id,NEW.body); END;
    CREATE TRIGGER ${table}_del AFTER DELETE ON entity_components WHEN OLD.slot='${slot}' BEGIN
     DELETE FROM ${table} WHERE space_id=OLD.space_id AND id=OLD.id; END;
    CREATE TRIGGER ${table}_edit AFTER UPDATE ON entity_components BEGIN
     DELETE FROM ${table} WHERE space_id=OLD.space_id AND id=OLD.id AND OLD.slot='${slot}';
     INSERT OR REPLACE INTO ${table} SELECT NEW.space_id,NEW.id,NEW.body WHERE NEW.slot='${slot}'; END;`)
  }
 })
 function view(a,id){
  check(a)
  const teacher=a.role==='teacher'
  ok(teacher||a.role==='student')
  const row=get(`SELECT r.student,r.score,r.lock,json_extract(r.state,'$.phase') phase,
   l.${teacher?'restricted':'public'} question FROM oc_runs r JOIN snapshot_locks l
   ON r.lock=l.lock_id AND r.space=l.space_id WHERE r.space=? AND r.id=?`,a.space,id)
  ok(row&&(teacher||row.student===a.id&&row.phase!=='NOT_STARTED'))
  const result={question:JSON.parse(row.question)}
  if(teacher||row.phase==='RELEASED')Object.assign(result,{score:row.score,concepts:concepts(row.lock)})
  return result
 }
 function search(a,q,kind='public'){
  check(a)
  ok(typeof q==='string'&&q.trim().length&&q.length<=256)
  ok(a.role==='teacher'||a.role==='student')
  ok(kind==='public'||kind==='restricted'&&a.role==='teacher')
  const shard=kind==='public'?'oc_public_search':'oc_teacher_search'
  return db.prepare(`SELECT id FROM ${shard} WHERE space_id=? AND instr(lower(content),lower(?))>0
   AND (?='teacher' OR NOT EXISTS(SELECT 1 FROM oc_runs WHERE space=? AND student=?
    AND json_extract(state,'$.phase') IN ('IN_PROGRESS','LOCKED_EXPIRED')))
   ORDER BY id LIMIT 100`).all(a.space,q,a.role,a.space,a.id).map(r=>r.id)
 }
 function drain(){
  transaction(db,()=>{
   for(const {target,v} of db.prepare('SELECT target,v FROM oc_views WHERE applied<v').all()){
    const body=db.prepare("SELECT score FROM oc_runs r JOIN oc_deps d ON d.run=r.id WHERE d.target=? AND json_extract(state,'$.phase')='RELEASED' ORDER BY id").all(target).map(x=>x.score)
    run('UPDATE oc_views SET applied=?,body=? WHERE target=? AND v=?',v,json(body),target,v)
    run('INSERT INTO oc_outbox VALUES(?,?)',target,v)
   }
  })
 }
 drain()
 const concepts=lock=>db.prepare("SELECT concept FROM lock_concepts WHERE lock_id=? ORDER BY concept").all(lock).map(x=>x.concept)
 function create(t,id,student,lock,entity,kinds){
  check(t);ok(t.role==='teacher')
  const target=key({space:t.space,id:student},entity)
  transaction(db,()=>{
   const row=get('SELECT weights FROM snapshot_locks WHERE lock_id=? AND space_id=?',lock,t.space)
   ok(row&&JSON.parse(row.weights).length===kinds.length)
   run('INSERT INTO run_order(rid) VALUES(?)',id)
   run('INSERT INTO oc_runs VALUES(?,?,?,?,?,?,NULL)',id,t.space,student,lock,target,json(start(kinds)))
   for(const name of new Set([entity,...concepts(lock)])){
    const dep=key({space:t.space,id:student},name)
    run('INSERT INTO oc_deps VALUES(?,?)',id,dep)
    run("INSERT OR IGNORE INTO oc_views VALUES(?,0,0,'[]')",dep)
   }
  })
 }
 function page(a,id,i,layer){
  check(a)
  ok(a.role==='student'&&Number.isSafeInteger(i)&&['exam','red','book','round'].includes(layer))
  const row=get('SELECT state FROM oc_runs WHERE id=? AND space=? AND student=?',id,a.space,a.id)
  ok(row&&JSON.parse(row.state).slots[i])
  const current=get('SELECT rev,content AS text FROM oc_pages WHERE run=? AND slot=? AND layer=?',id,i,layer)
  return current?{...current}:{rev:0,text:''}
 }
 function write(actor,id,token,cmd){
  check(actor)
  const {type,i,epoch,bp}=cmd
  ok(typeof token==='string'&&token.length>0)
  const allowed=type==='draft'?['type','i','layer','rev','text']:type==='attempt'?['type','i','answer']:['grade','confirm'].includes(type)?['type','i','epoch','bp']:type==='errata'?['type','i']:['type']
  ok(Object.keys(cmd).every(k=>allowed.includes(k))&&allowed.every(k=>Object.hasOwn(cmd,k)))
  const k=json([actor.space,actor.role,actor.id,id,token])
  const ack=transaction(db,()=>{
   const row=get('SELECT r.*,l.weights FROM oc_runs r JOIN snapshot_locks l ON r.lock=l.lock_id WHERE r.id=? AND r.space=?',id,actor.space)
   ok(row&&(['begin','seal','hint','attempt','draft'].includes(type)?actor.role==='student'&&row.student===actor.id:actor.role==='teacher'))
   const old=get('SELECT * FROM oc_commands WHERE k=?',k)
   if(old){ok(isDeepStrictEqual(JSON.parse(old.body),cmd));return JSON.parse(old.ack)}
   const prev=JSON.parse(row.state)
   if(i!==undefined)ok(Number.isInteger(i)&&prev.slots[i])
   if(type==='draft'){
    const {layer,rev,text}=cmd
    const current=page(actor,id,i,layer)
    ok(current.rev===rev&&typeof text==='string'&&Buffer.byteLength(text)<=1048576)
    const sealed=['SUBMITTED_FROZEN','RELEASED'].includes(prev.phase)
    ok(layer==='book'||(layer==='red'?sealed:prev.phase==='IN_PROGRESS'&&!prev.slots[i].submitted))
    run(`INSERT INTO oc_pages VALUES(?,?,?,?,?) ON CONFLICT(run,slot,layer)
     DO UPDATE SET rev=excluded.rev,content=excluded.content`,id,i,layer,rev+1,text)
    const result={rev:rev+1}
    run('INSERT INTO oc_commands VALUES(?,?,?)',k,json(cmd),json(result))
    return result
   }
   const freeze=slot=>({snapshot:page(actor,id,slot,'exam'),round:page(actor,id,slot,'round')})
   const {state,events,dispatch}=step(prev,cmd)
   const release=state.phase==='RELEASED'
   const weights=JSON.parse(row.weights)
   const envelope={authority:actor.role,exposure:state.exposure??0,ai:0,container:"assignment"}
   const record=(suffix,body,value=null)=>{const n=append(db,{eventId:"evt:"+randomUUID(),lockId:row.lock,conceptIds:concepts(row.lock),occurred:Date.now(),bp:value,payload:json({body,envelope})})
    run('INSERT INTO event_links VALUES(?,?,?)',n,id,actor.id)
    return n
   }
   const seq=record("",{cmd,dispatch,...(type==="attempt"?freeze(i):{})})
   if(type==="attempt"){ok(cmd.answer!==undefined);run("INSERT INTO oc_marks VALUES(?,?,?,NULL,?,0)",id,seq,i,state.slots[i].epoch)}
   if(type==="seal"&&prev.phase!==state.phase){
    for(const [slot,s] of state.slots.entries()){
     if(s.submitted)continue
     const attempt=record(":attempt:"+slot,{type:"Attempt",slot,...freeze(slot)})
     run("INSERT INTO oc_marks VALUES(?,?,?,NULL,?,0)",id,attempt,slot,s.epoch)
    }
   }
   if(type==="confirm"||type==="grade"&&prev.slots[i].bp===null&&state.slots[i].bp!==null){
    let attempt=get("SELECT seq FROM oc_marks WHERE run=? AND slot=? AND attempt IS NULL ORDER BY seq DESC LIMIT 1",id,i)?.seq
    ok(attempt)
    const mark=record(":evaluate",{type:"Evaluate",attempt,epoch,i},bp)
    run("INSERT INTO oc_marks VALUES(?,?,?,?,?,?)",id,mark,i,attempt,epoch,Number(state.slots[i].kind==="manual"))
   }
   const evaluations=db.prepare("SELECT m.*,e.bp FROM oc_marks m JOIN causal_events e USING(seq) WHERE run=?").all(id).map(m=>m.attempt===null?{i:m.slot,seq:m.seq}:{i:m.slot,seq:m.seq,attempt:m.attempt,epoch:m.epoch,human:!!m.human,weight:m.human?9:1,bp:m.bp})
   const score=release?reduce(weights,state.slots.map(s=>s.epoch),evaluations,true).score:null
   if(release)ok(score!==null)
   run("UPDATE oc_runs SET state=?,score=? WHERE id=?",json(state),score,id)
   for(const event of events)record(":"+event,{type:event,id},score)
   if(events.length||release&&type==="confirm"){
    const previous=db.prepare('SELECT target FROM oc_deps WHERE run=?').all(id).map(x=>x.target)
    const current=new Set([row.target,...concepts(row.lock).map(name=>key({space:row.space,id:row.student},name))])
    const skeleton=db.prepare('SELECT DISTINCT j.value name FROM causal_events e,json_each(e.concept_ids) j WHERE e.seq=?').all(seq)
    for(const {name} of skeleton)current.add(key({space:row.space,id:row.student},name))
    for(const target of new Set([...previous,...current])){
     run("INSERT INTO oc_views VALUES(?,1,0,'[]') ON CONFLICT(target) DO UPDATE SET v=v+1",target)
     if(current.has(target))run('INSERT OR IGNORE INTO oc_deps VALUES(?,?)',id,target)
     else run('DELETE FROM oc_deps WHERE run=? AND target=?',id,target)
    }
   }
   const result={seq,phase:state.phase}
   run('INSERT INTO oc_commands VALUES(?,?,?)',k,json(cmd),json(result))
   return result
  })
  if(!paused)drain()
  return ack
 }
 function prepare(a,entity){
  check(a);ok(a.role==='student')
  const target=key(a,entity)
  const fetch=()=>get('SELECT v,body FROM oc_views WHERE target=? AND applied=v',target)
  const before=fetch();ok(before)
  return ()=>{ok(fetch()?.v===before.v);return JSON.parse(before.body)}
 }
 function principal(a){
  check(a);ok(a.role==='student')
 }
 function next(a){
  principal(a)
  const row=get(`SELECT json_extract(o.target,'$[2]') entity,o.v version
   FROM oc_outbox o JOIN oc_views w USING(target)
   WHERE o.v=w.v AND w.v=w.applied AND json_extract(o.target,'$[0]')=? AND json_extract(o.target,'$[1]')=?
   ORDER BY o.rowid LIMIT 1`,a.space,a.id)
  return row?{...row}:null
 }
 function ack(a,{entity,version}){
  principal(a)
  ok(typeof entity==='string'&&Number.isSafeInteger(version)&&version>0)
  const target=key(a,entity)
  transaction(db,()=>{
   ok(get('SELECT 1 FROM oc_views WHERE target=? AND v=? AND applied=v',target,version))
   run('DELETE FROM oc_outbox WHERE target=? AND v<=?',target,version)
  })
 }
 function inspect(a,id){
  check(a);ok(a.role==="teacher")
  const row=get("SELECT state FROM oc_runs WHERE id=? AND space=?",id,a.space);ok(row)
  return JSON.parse(row.state)
 }
 function output(a,entity,route){
  ok(['api','zip','mcp','ai','cache'].includes(route))
  const current=prepare(a,entity)
  const snapshot=Buffer.from(json(current()))
  return async send=>{
   await Promise.resolve()
   let bytes=Buffer.from(snapshot)
   if(route==='zip'){
    const {createLearningPackZipAsync}=await import('../../apps/server/src/learning-pack-zip.ts')
    bytes=await createLearningPackZipAsync([{path:'scores.json',bytes}],new Date().toISOString())
   }
   // Only hand off to synchronous enqueue; deferred transports must revalidate.
   current()
   return send(bytes)
  }
 }
 return {view,search,output,page,next,ack,create,inspect,write,prepare,read:(a,e)=>prepare(a,e)(),drain,pause:value=>{paused=value}}
}
