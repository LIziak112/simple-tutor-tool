import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve} from 'node:path'
const root=resolve(process.argv[2])+'/packages/'
const {reduce}=await import(root+'ownclass-l3/flow.mjs')
const {install,save,lock}=await import(root+'ownclass-l2/kernel.mjs')
const {openStores}=await import(root+'authority-store/v22/storage.mjs')
function* permute(xs){
 if(!xs.length) yield []
 for(const x of xs)for(const rest of permute(xs.filter(y=>x!==y)))yield [x,...rest]
}
const mark={i:0,attempt:1,epoch:0,human:true,weight:2}
let count=0
for(const p of permute([{i:0,seq:1},{...mark,seq:2,bp:1},{...mark,seq:3,bp:8100,overrides:[2]},{...mark,seq:4,bp:0,weight:1,epoch:1,human:false}])){
 assert.deepEqual(reduce([10000],[1],[...p,...p],true),{status:'EVALUATED',score:8100,needs_human_recheck:true})
 count++
}
assert.equal(count,24)
const dir=mkdtempSync(tmpdir()+'/walls-'),s=openStores(dir),db=s.workspace
try{
 install(db)
 save(db,'x','q',{type:'choice',stemMd:'Question',options:['a','b'],answers:{kind:'choice',index:0}})
 for(const w of [[4999,5000],[5001,5000]])assert.throws(()=>lock(db,'x','q','y','bad',w),/WEIGHTS/)
 for(const body of ['{"answers":"private"}','{"type":"choice","stemMd":"Q","options":[{"text":"a","correct":true}]}','{"type":"choice","stemMd":"Q","rubric":{}}']){
  assert.throws(()=>db.prepare("update entity_components set body=? where slot='public'").run(body),/PUBLIC_SLOT/)
  assert.throws(()=>db.prepare("insert or replace into entity_components values('x','q','public',?)").run(body),/PUBLIC_SLOT/)
 }
 lock(db,'x','q','y','good',[10000])
 console.log('PASS 24 duplicate permutations at epoch 1, 9999/10001 rejected, public DML x6 blocked')
}finally{s.close();rmSync(dir,{recursive:true,force:true})}
