import assert from 'node:assert/strict'
import {mkdtempSync,copyFileSync,cpSync,existsSync,rmSync} from 'node:fs'
import {resolve} from 'node:path'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2])
const {openStores}=await import(root+'/packages/authority-store/v22/storage.mjs')
const {listen,restoreWithAuthority}=await import(root+'/apps/server/v22/server.mjs')
const K=await import(root+'/packages/ownclass-l2/kernel.mjs')
const {connect}=await import(root+'/packages/ownclass-l3/flow.mjs')
const home=mkdtempSync(tmpdir()+'/ratchet-'),dir=home+'/active'
try{
 let svc=await listen(dir)
 for(const id of ['alice','bob','teacher'])await svc.enroll(id,'B',id==='teacher'?'teacher':'student','global'+id,'local'+id+'B')
 await svc.close()
 let s=openStores(dir),db=s.workspace,c=connect(db)
 const rows=sql=>db.prepare(sql).all()
 for(const space of ['B','C'])K.save(db,space,'note',{type:'fill',stemMd:'Solar',answers:{kind:'fill',blanks:[['Mercury']]}})
 for(const [id,space,student] of [['x','B','alice'],['y','B','bob'],['z','C','bob'],['w','B','bob']]){
  K.lock(db,space,'note',space,id,[10000])
  const t={id:'teacher',role:'teacher',space},a={id:student,role:'student',space}
  c.create(t,id,student,id,'note',['auto'])
  c.write(a,id,'1',{type:'begin'});c.write(a,id,'2',{type:'seal'})
  c.write(t,id,'3',{type:'grade',i:0,bp:7500,epoch:0})
  c.write(t,id,'4',{type:'publish'})
 }
 const skeleton=()=>rows('select seq,lock_id,bp,occurred_at,recorded_at,concept_ids from causal_events order by seq')
 const original=skeleton()
 const ref=s.put(null,'shared','public'),other=s.put('bob','kept','other')
 s.put('alice','secret','private')
 s.close()
 copyFileSync(dir+'/workspace.db',home+'/backup')
 cpSync(dir+'/artifacts_principal',home+'/pool',{recursive:true})
 s=openStores(dir)
 for(const [n,scope] of [
 ['B',{kind:'subject',learnerOpaqueId:'historic',erasedThroughSeq:100}],
 ['B',{kind:'run',runId:'w'}],['C',{kind:'space',spaceId:'C'}],
 ['B',{kind:'entity',entityId:'note'}]].entries()){
  s.store.append({namespaceId:scope[0],eraseOpId:'op'+n,scope:scope[1]})
 }
 s.store.bindAlias('B','historic','alice')
 s.close()
 for(let i=0;i<2;i++){
  copyFileSync(home+'/backup',dir+'/workspace.db')
  cpSync(home+'/pool',dir+'/artifacts_principal',{recursive:true})
  if(i===0)await restoreWithAuthority(dir)
  svc=await listen(dir);await svc.close()
  s=openStores(dir);db=s.workspace
  assert.deepEqual(skeleton(),original)
  assert.equal(s.store.listAllErasures().length,4)
  assert.equal(s.gateOpen(),false)
  assert.equal(rows('select * from entities').length,0)
  assert.deepEqual(rows('select id,score from oc_runs').map(r=>[r.id,r.score]),[['y',7500]])
  assert.deepEqual(rows('select distinct lock_id from causal_events where payload is not null').map(r=>r.lock_id),['y'])
  assert.equal(rows("select * from causal_events where event_id like '%alice%'").length,0)
  assert.equal(rows("select * from oc_commands where k like '%alice%'").length,0)
  assert.equal(rows("select * from memberships where space='B' and id in ('teacher','bob')").length,2)
  assert.equal(existsSync(dir+'/artifacts_principal/alice'),false)
  assert.equal(String(s.get(null,ref)),'public');assert.equal(String(s.get('bob',other)),'other')
  assert.throws(()=>s.get('alice',other))
  assert.deepEqual(rows('pragma foreign_key_check'),[])
  s.close()
 }
 s=openStores(dir)
 s.authority.exec("pragma ignore_check_constraints=ON;update erasure_ledger set scope_kind='future' where erasure_seq=4")
 assert.throws(()=>s.store.listAllErasures(),/INVALID_SCOPE/)
 s.close()
 await assert.rejects(listen(dir),/INVALID_SCOPE/)
 console.log('PASS backup x2, alias, 4 scopes, skeletons, roster, pools, unknown scope')
}finally{rmSync(home,{force:true,recursive:true})}
