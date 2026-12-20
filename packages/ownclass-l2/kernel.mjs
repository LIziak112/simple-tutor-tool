import {randomUUID} from 'node:crypto'
import {grade} from '@tutor/grading'
import {assets,transaction} from '../ownclass-l1/assets.mjs'
export {save,lock} from '../ownclass-l1/assets.mjs'
export function score(q,answer){
 const verdict=grade(q,answer)
 return verdict===null?null:verdict?10000:0
}
export function install(db){
 transaction(db,()=>db.exec(assets+`
 CREATE TABLE IF NOT EXISTS causal_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT UNIQUE NOT NULL,lock_id TEXT NOT NULL REFERENCES snapshot_locks(lock_id),concept_ids TEXT NOT NULL,occurred_at INTEGER NOT NULL,recorded_at INTEGER NOT NULL,bp INTEGER CHECK(bp BETWEEN 0 AND 10000),payload TEXT) STRICT;
 CREATE TABLE IF NOT EXISTS submission_owner(event_id TEXT PRIMARY KEY REFERENCES causal_events(event_id),principal TEXT NOT NULL) STRICT;
 CREATE INDEX IF NOT EXISTS pending_lock ON causal_events(lock_id,seq) WHERE bp IS NULL;
 CREATE TRIGGER IF NOT EXISTS no_remove BEFORE DELETE ON causal_events BEGIN SELECT RAISE(ABORT,'APPEND_ONLY');END;
 CREATE TRIGGER IF NOT EXISTS no_replace BEFORE INSERT ON causal_events WHEN EXISTS(SELECT 1 FROM causal_events WHERE event_id=NEW.event_id OR seq=NEW.seq) BEGIN SELECT RAISE(ABORT,'APPEND_ONLY');END;
 DROP TRIGGER IF EXISTS no_rewrite;
 CREATE TRIGGER no_rewrite BEFORE UPDATE ON causal_events WHEN
 COALESCE((SELECT opened FROM _erasure_gate WHERE id=1),0)<>1 OR (SELECT active_erase_op_id FROM _erasure_gate WHERE id=1) IS NULL OR NEW.payload IS NOT NULL OR
 NEW.seq IS NOT OLD.seq OR NEW.event_id IS NOT OLD.event_id OR NEW.lock_id IS NOT OLD.lock_id OR NEW.concept_ids IS NOT OLD.concept_ids OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.bp IS NOT OLD.bp
 BEGIN SELECT RAISE(ABORT,'IMMUTABLE');END;`))
}
export function append(db,{eventId,lockId,conceptIds,occurred,bp,payload}){
 if(!conceptIds.every(id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(id)))throw Error('CONCEPT')
 return db.prepare('INSERT INTO causal_events(event_id,lock_id,concept_ids,occurred_at,recorded_at,bp,payload) VALUES(?,?,?,?,?,?,?)').run(eventId,lockId,JSON.stringify([...new Set(conceptIds)].sort()),occurred,Date.now(),bp,payload).lastInsertRowid
}
export function redact(db,id,after){
 transaction(db,()=>{
 db.prepare('UPDATE _erasure_gate SET opened=1,active_erase_op_id=? WHERE id=1').run(randomUUID())
 db.prepare('UPDATE causal_events SET payload=NULL WHERE event_id=?').run(id)
 after?.()
 db.exec('UPDATE _erasure_gate SET opened=0,active_erase_op_id=NULL WHERE id=1')
 })
}

// Actors are authenticated server principals, never decoded from answer data.
function requireActor(actor,role){
 if(actor?.role!==role||![actor.space,actor.id].every(x=>typeof x==='string'&&x.trim()))throw Error('DENIED')
}
function submission(id){
 if(typeof id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(id))throw Error('INVALID_SUBMISSION')
 return 'submit:'+id
}
export function submit(db,actor,id,lockId,answer){
 requireActor(actor,'student')
 return transaction(db,()=>{
  const row=db.prepare('SELECT restricted FROM snapshot_locks WHERE lock_id=? AND space_id=?').get(lockId,actor.space)
  if(!row)throw Error('DENIED')
  const eventId=submission(id),bp=score(JSON.parse(row.restricted),answer)
  append(db,{eventId,lockId,conceptIds:[],occurred:Date.now(),bp,payload:JSON.stringify({answer})})
  db.prepare('INSERT INTO submission_owner VALUES(?,?)').run(eventId,actor.id)
  return bp
 })
}
const attempts=`FROM causal_events s JOIN submission_owner o USING(event_id)
 JOIN snapshot_locks l ON l.lock_id=s.lock_id
 LEFT JOIN causal_events r ON r.event_id='review:'||s.event_id AND r.lock_id=s.lock_id
 WHERE l.space_id=?`
const awaiting=` AND s.bp IS NULL AND r.event_id IS NULL AND s.payload IS NOT NULL`
export function pending(db,actor){
 requireActor(actor,'teacher')
 return db.prepare(`SELECT s.event_id,s.payload,s.lock_id,l.weights ${attempts}${awaiting} ORDER BY s.seq`).all(actor.space)
 .map(row=>({id:row.event_id.slice(7),lockId:row.lock_id,weights:JSON.parse(row.weights),answer:JSON.parse(row.payload).answer}))
}
export function review(db,actor,id,points){
 requireActor(actor,'teacher')
 return transaction(db,()=>{
  const key=submission(id)
  const row=db.prepare(`SELECT s.lock_id,l.weights ${attempts}${awaiting} AND s.event_id=?`).get(actor.space,key)
  if(!row)throw Error('NOT_PENDING')
  const weights=JSON.parse(row.weights)
  if(!Array.isArray(points)||points.length!==weights.length||
     !weights.every((max,i)=>Number.isInteger(points[i])&&points[i]>=0&&points[i]<=max))throw Error('RUBRIC')
  const bp=points.reduce((sum,p)=>sum+p,0)
  append(db,{eventId:'review:'+key,lockId:row.lock_id,conceptIds:[],occurred:Date.now(),bp,payload:JSON.stringify({points,teacher:actor.id})})
  return bp
 })
}
export function result(db,actor,id){
 requireActor(actor,'student')
 const row=db.prepare(`SELECT coalesce(s.bp,r.bp) AS bp ${attempts} AND s.event_id=? AND o.principal=?`).get(actor.space,submission(id),actor.id)
 if(!row)throw Error('DENIED')
 return row.bp
}
