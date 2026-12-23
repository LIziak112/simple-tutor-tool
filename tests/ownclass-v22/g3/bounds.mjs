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
 K.lock(db,'X','q','B','L',[10000])
 let c=connect(db),n=0
 const t={space:'B',role:'teacher',id:'t'},s={space:'B',role:'student',id:'s'}
 const cmd=(run,type,extra={},actor=type==='begin'||type==='seal'?s:t)=>c.write(actor,run,String(++n),{type,...extra})
 c.create(t,'M','s','L','q',['manual'])
 cmd('M','begin');cmd('M','seal');cmd('M','publish');cmd('M','grade',{i:0,epoch:0,bp:5000})
 const before=db.prepare('select total_changes() n').get().n
 for(const bp of [-1,1.5,10001,null,'1'])a.throws(()=>cmd('M','grade',{i:0,epoch:0,bp}),/BP/)
 a.equal(db.prepare('select total_changes() n').get().n,before)
 cmd('M','errata',{i:0})
 a.equal(c.inspect(t,'M').phase,'RELEASED')
 a.ok(c.inspect(t,'M').slots[0].needs_human_recheck)
 a.deepEqual(c.read(s,'q'),[5000])
 console.log('PASS invalid repeat grades rejected before writes; manual score retained')
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
