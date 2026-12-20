import {createHash} from 'node:crypto'
import {studentStemMd,stemMdLeaksAnswers,parseDocument} from '@tutor/md-dsl'
export const assets=`
CREATE TABLE IF NOT EXISTS entities(space_id TEXT,id TEXT,rev TEXT NOT NULL,PRIMARY KEY(space_id,id)) STRICT;
CREATE TABLE IF NOT EXISTS entity_components(space_id TEXT,id TEXT,slot TEXT CHECK(slot IN ('public','restricted')),body TEXT NOT NULL,PRIMARY KEY(space_id,id,slot),FOREIGN KEY(space_id,id) REFERENCES entities ON DELETE CASCADE) STRICT;
${['INSERT','UPDATE'].map(op=>`
CREATE TRIGGER IF NOT EXISTS public_shape_${op} BEFORE ${op} ON entity_components
WHEN NEW.slot='public' BEGIN
 SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE NOT json_valid(NEW.body);
 SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE
 json_type(NEW.body,'$.type') IS NOT 'text' OR json_type(NEW.body,'$.stemMd') IS NOT 'text'
 OR EXISTS(SELECT 1 FROM json_each(NEW.body) GROUP BY key HAVING count(*)>1 OR key NOT IN ('type','stemMd','options'))
 OR COALESCE(json_type(NEW.body,'$.options'),'array')!='array';
 SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.body,'$.options') AS o WHERE CASE WHEN o.type!='object' THEN 1 ELSE
 json_type(o.value,'$.text') IS NOT 'text' OR (SELECT count(*) FROM json_each(o.value))!=1 END);
END;`).join('\n')}
CREATE TABLE IF NOT EXISTS knowledge_edges(space_id TEXT,src TEXT,dst TEXT,kind TEXT CHECK(kind IN ('Derives','Assesses')),PRIMARY KEY(space_id,src,dst,kind),FOREIGN KEY(space_id,src) REFERENCES entities ON DELETE CASCADE,FOREIGN KEY(space_id,dst) REFERENCES entities ON DELETE CASCADE) STRICT;
CREATE TRIGGER IF NOT EXISTS dag BEFORE INSERT ON knowledge_edges BEGIN
 SELECT RAISE(ABORT,'CYCLE') WHERE EXISTS(WITH RECURSIVE reachable(id) AS (SELECT NEW.dst UNION SELECT e.dst FROM knowledge_edges e JOIN reachable r ON e.src=r.id WHERE e.space_id=NEW.space_id) SELECT 1 FROM reachable WHERE id=NEW.src);
END;
CREATE TRIGGER IF NOT EXISTS immutable_edge BEFORE UPDATE ON knowledge_edges BEGIN SELECT RAISE(ABORT,'REINSERT_EDGE');END;
CREATE TABLE IF NOT EXISTS entity_revisions(space_id TEXT,id TEXT,rev TEXT,body TEXT NOT NULL,PRIMARY KEY(space_id,id,rev)) STRICT;
CREATE TABLE IF NOT EXISTS snapshot_locks(lock_id TEXT PRIMARY KEY,space_id TEXT NOT NULL,rev TEXT NOT NULL,errata_epoch INTEGER NOT NULL DEFAULT 0,weights TEXT NOT NULL,public TEXT NOT NULL,restricted TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS lock_concepts(lock_id TEXT REFERENCES snapshot_locks(lock_id),concept TEXT,PRIMARY KEY(lock_id,concept)) STRICT;
CREATE TRIGGER IF NOT EXISTS locked_delete BEFORE DELETE ON snapshot_locks BEGIN SELECT RAISE(ABORT,'LOCKED');END;
CREATE TRIGGER IF NOT EXISTS locked_replace BEFORE INSERT ON snapshot_locks WHEN EXISTS(SELECT 1 FROM snapshot_locks WHERE lock_id=NEW.lock_id) BEGIN SELECT RAISE(ABORT,'LOCKED');END;
CREATE TRIGGER IF NOT EXISTS immutable_lock BEFORE UPDATE ON snapshot_locks BEGIN SELECT RAISE(ABORT,'LOCKED');END;`
export function transaction(db,f){
 db.exec('BEGIN IMMEDIATE')
 try{const r=f();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}
}
export function split(q){
 const stemMd=studentStemMd(q)
 if(stemMdLeaksAnswers(stemMd)||typeof stemMd!=='string'||/\[\[[^\]]+\]\]|:::answer/i.test(stemMd))throw Error('ANSWER_LEAK')
 const pub={type:q.type,stemMd}
 if(q.options)pub.options=q.options.map(x=>{const text=typeof x==='string'?x:x.text;if(typeof text!=='string'||stemMdLeaksAnswers(text))throw Error('OPTION');return {text}})
 return [JSON.stringify(pub),JSON.stringify(q)]
}
function checkRubric(q){
 if(!q||typeof q!=='object')return
 for(const [key,value] of Object.entries(q)){
  if(/^(points|absolute_?score|full_?marks|max_?score|score)$/i.test(key))throw Error('ABSOLUTE_POINTS')
  checkRubric(value)
 }
}
export function save(db,space,id,q){
 checkRubric(q.rubric)
 const [pub,body]=split(q),rev=createHash('sha256').update(body).digest('hex')
 return transaction(db,()=>{
 db.prepare('INSERT INTO entities VALUES(?,?,?) ON CONFLICT(space_id,id) DO UPDATE SET rev=excluded.rev').run(space,id,rev)
 db.prepare('INSERT OR IGNORE INTO entity_revisions VALUES(?,?,?,?)').run(space,id,rev,body)
 const stmt=db.prepare('INSERT OR REPLACE INTO entity_components VALUES(?,?,?,?)')
 stmt.run(space,id,'public',pub);stmt.run(space,id,'restricted',body)
 return rev
 })
}
export function lock(db,from,id,to,key,weights,pool){
 if(!weights.every(w=>Number.isInteger(w)&&w>0&&w<=10000)||weights.reduce((a,b)=>a+b,0)!==10000)throw Error('WEIGHTS')
 return transaction(db,()=>{
 const {rev}=db.prepare('SELECT rev FROM entities WHERE space_id=? AND id=?').get(from,id)
 const get=slot=>db.prepare('SELECT body FROM entity_components WHERE space_id=? AND id=? AND slot=?').get(from,id,slot).body
 const body=get('restricted'),pub=get('public')
 if(createHash('sha256').update(body).digest('hex')!==rev||split(JSON.parse(body))[0]!==pub)throw Error('REVISION_MISMATCH')
 checkRubric(JSON.parse(body).rubric)
 if(from!==to){
  const inspect=value=>{
   if(typeof value==='string'){
    const rest=value.replace(/!\[[^\]]*\]\(media_public\/([a-f0-9]{64})\)/g,(_,key)=>{
     if(!pool||pool.workspace!==db||createHash('sha256').update(pool.get(null,{actor:null,key})).digest('hex')!==key)throw Error('UNMATERIALIZED_MEDIA')
     return ''
    })
    if(/!\[|<img\b|artifacts_principal\/|media_public\//i.test(rest))throw Error('INVALID_MEDIA')
   }else if(value&&typeof value==='object')Object.values(value).forEach(inspect)
  }
  inspect(JSON.parse(body))
  db.prepare('INSERT OR IGNORE INTO entity_revisions VALUES(?,?,?,?)').run(to,id,rev,body)
  if(db.prepare('SELECT body FROM entity_revisions WHERE space_id=? AND id=? AND rev=?').get(to,id,rev)?.body!==body)throw Error('REVISION_COLLISION')
 }
 db.prepare('INSERT INTO snapshot_locks VALUES(?,?,?,0,?,?,?)').run(key,to,rev,JSON.stringify(weights),get('public'),get('restricted'))
 db.prepare(`WITH RECURSIVE deps(id) AS (
 SELECT dst FROM knowledge_edges WHERE space_id=? AND src=? AND kind='Assesses'
 UNION SELECT e.dst FROM knowledge_edges e JOIN deps d ON e.src=d.id WHERE e.space_id=? AND e.kind='Derives')
 INSERT INTO lock_concepts SELECT ?,id FROM deps`).run(from,id,from,key)
 })
}
export function compileSlots(md){
 const {units,issues}=parseDocument(md)
 if(issues.some(x=>x.severity==='error'))throw Error('INVALID_DSL')
 return units.flatMap(unit=>unit.questions.map(q=>{
 const [student,teacher]=split(q)
 return {id:q.id,unit:unit.id,public:JSON.parse(student),restricted:JSON.parse(teacher)}
 }))
}
