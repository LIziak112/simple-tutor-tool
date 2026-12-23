import a from 'node:assert/strict'
import {resolve} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2])
const {reduce,connect}=await import(root+'/packages/ownclass-l3/flow.mjs')
const {openStores}=await import(root+'/packages/authority-store/v22/storage.mjs')
const K=await import(root+'/packages/ownclass-l2/kernel.mjs')
const dir=mkdtempSync(tmpdir()+'/flow-')
let store=openStores(dir),db=store.workspace
try{
 K.install(db);K.save(db,'X','q',{type:'fill',stemMd:'Q',answers:{kind:'fill',blanks:[['1']]}})
 for(const name of ['unit','course'])K.save(db,'X',name,{type:'fill',stemMd:name,answers:{kind:'fill',blanks:[['2']]}})
 db.exec("INSERT INTO knowledge_edges VALUES('X','q','unit','Assesses'),('X','unit','course','Derives')")
 K.lock(db,'X','q','B','L',[10000])
 let c=connect(db),n=0
 const t={space:'B',role:'teacher',id:'t'},s={space:'B',role:'student',id:'s'}
 const cmd=(run,type,extra={},actor=type==='begin'||type==='seal'?s:t)=>c.write(actor,run,String(++n),{type,...extra})
 db.exec("DELETE FROM entities")
 for(const id of ['A','B']){
  c.create(t,id,'s','L','q',['auto'])
  cmd(id,'begin');cmd(id,'seal');cmd(id,'publish')
  cmd(id,'grade',{i:0,bp:id==='A'?9000:5000,epoch:0})
 }
 const targets=['q','unit','course']
 const old=targets.map(name=>c.prepare(s,name))
 for(const send of old)a.deepEqual(send(),[9000,5000])
 c.pause(true);cmd('A','errata',{i:0})
 const changes=db.prepare('select total_changes() n').get().n
 for(const send of old)a.throws(send)
 for(const name of targets)a.throws(()=>c.read(s,name))
 a.equal(db.prepare('select total_changes() n').get().n,changes)
 store.close();store=openStores(dir);db=store.workspace;c=connect(db)
 for(const name of targets)a.deepEqual(c.read(s,name),[5000])
 a.ok(db.prepare("select count(*) n from causal_events where concept_ids='[\"course\",\"unit\"]'").get().n>0)
 console.log('PASS snapshot ancestors, revoked inflight reads, zero read writes and restart')
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
