import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2])+'/packages/'
const {connect}=await import(root+'ownclass-l3/flow.mjs')
const {openStores}=await import(root+'authority-store/v22/storage.mjs')
const K=await import(root+'ownclass-l2/kernel.mjs')
const dir=mkdtempSync(tmpdir()+'/context-')
let store=openStores(dir),db=store.workspace,c,n=0
const t={space:'B',role:'teacher',id:'t'},s={space:'B',role:'student',id:'s'}
const write=(actor,type,extra={})=>c.write(actor,'A',String(++n),{type,...extra})
const last=()=>JSON.parse(db.prepare('SELECT payload FROM causal_events ORDER BY seq DESC LIMIT 1').get().payload)
const slot=()=>JSON.parse(db.prepare("SELECT state FROM oc_runs WHERE id='A'").get().state).slots[0]
try{
 K.install(db)
 K.save(db,'X','q',{type:'fill',stemMd:'Q',answers:{kind:'fill',blanks:[['1']]}})
 K.lock(db,'X','q','B','L',[10000])
 c=connect(db)
 c.create(t,'A','s','L','q',['manual'])
 write(s,'begin')
 assert.equal(last().envelope.exposure,0)
 write(s,'hint')
 assert.equal(last().envelope.exposure,2)
 store.close()
 store=openStores(dir);db=store.workspace;c=connect(db)
 write(s,'seal')
 assert.equal(last().envelope.exposure,2)
 write(t,'grade',{i:0,epoch:0,bp:7300})
 assert.equal(last().envelope.exposure,2)
 assert.equal(last().envelope.authority,'teacher')
 console.log('PASS hint 0 -> 2 -> reopen -> seal -> grade: 2')
 write(t,'errata',{i:0})
 assert.equal(slot().needs_human_recheck,true)
 assert.equal(slot().epoch,1)
 assert.throws(()=>write(t,'confirm',{i:0,epoch:0,bp:100}),/REVIEW/)
 assert.equal(slot().bp,7300)
 write(t,'confirm',{i:0,epoch:1,bp:8200})
 assert.equal(slot().needs_human_recheck,false)
 assert.equal(slot().bp,8200)
 console.log('PASS manual 7300 retained, stale confirmation rejected, current 8200 accepted')
 const rows=()=>db.prepare('SELECT * FROM causal_events ORDER BY seq').all()
 const before=rows()
 assert.ok(before.length>0)
 for(const sql of ['UPDATE causal_events SET bp=0','DELETE FROM causal_events']){
  assert.throws(()=>db.exec(sql),sql.startsWith('UPDATE') ? /IMMUTABLE/ : /APPEND_ONLY/)
  assert.deepEqual(rows(),before)
 }
 console.log('PASS UPDATE and DELETE rejected, all events unchanged')
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
