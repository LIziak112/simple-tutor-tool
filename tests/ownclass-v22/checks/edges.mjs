import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {mkdtempSync,copyFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2]),source=resolve(process.argv[3]||root)
const {openStores}=await import(root+'/packages/authority-store/v22/storage.mjs')
const {restoreWithAuthority}=await import(root+'/apps/server/v22/server.mjs')
const {listen}=await import(source+'/apps/server/v22/server.mjs')
const K=await import(source+'/packages/ownclass-l2/kernel.mjs')
const {connect}=await import(source+'/packages/ownclass-l3/flow.mjs')
const home=mkdtempSync(tmpdir()+'/edge-'),dir=home+'/active'
let s
try{
 const svc=await listen(dir);await svc.close()
 s=openStores(dir)
 const db=s.workspace,c=connect(db)
 K.save(db,'B','q',{type:'fill',stemMd:'Q',answers:{kind:'fill',blanks:[['1']]}})
 K.lock(db,'B','q','B','L',[10000])
 const t={space:'B',role:'teacher',id:'t'},a={space:'B',role:'student',id:'alice'}
 c.create(t,'x','alice','L','q',['manual'])
 c.write(a,'x','1',{type:'begin'})
 c.write(a,'x','2',{type:'seal'})
 c.write(t,'x','3',{type:'grade',i:0,bp:7300,epoch:0})
 const query='SELECT m.seq,m.attempt,m.slot,m.epoch,m.human,e.bp FROM oc_marks m JOIN causal_events e USING(seq) ORDER BY m.seq'
 const expected=db.prepare(query).all()
 assert.equal(expected.length,2)
 assert.equal(expected[1].attempt,expected[0].seq)
 assert.equal(expected[1].bp,7300)
 s.close()
 copyFileSync(dir+'/workspace.db',home+'/backup')
 s=openStores(dir)
 s.store.append({namespaceId:'B',eraseOpId:'op',scope:{kind:'subject',learnerOpaqueId:'alice',erasedThroughSeq:100}})
 s.close()
 for(let i=0;i<2;i++){
  copyFileSync(home+'/backup',dir+'/workspace.db')
  restoreWithAuthority(dir);restoreWithAuthority(dir)
  s=openStores(dir)
  const w=s.workspace
  for(const table of ['oc_marks','event_links','oc_runs'])assert.equal(w.prepare('SELECT count(*) n FROM '+table).get().n,0)
  assert.equal(w.prepare('SELECT count(payload) n FROM causal_events').get().n,0)
  assert.deepEqual(w.prepare(query.replace('oc_marks','erased_mark_edges')).all(),expected)
  assert.deepEqual(w.prepare('PRAGMA table_info(erased_mark_edges)').all().map(r=>r.name),['seq','attempt','slot','epoch','human'])
  for(const sql of ['UPDATE erased_mark_edges SET epoch=1','DELETE FROM erased_mark_edges','INSERT OR REPLACE INTO erased_mark_edges SELECT * FROM erased_mark_edges'])
   assert.throws(()=>w.exec(sql),/IMMUTABLE/)
  assert.deepEqual(w.prepare('PRAGMA foreign_key_check').all(),[])
  assert.equal(s.gateOpen(),false)
  s.close()
 }
 console.log('PASS subject restore x2 + replay: 7300 -> original attempt; payload and identity links removed')
}finally{rmSync(home,{recursive:true,force:true})}
