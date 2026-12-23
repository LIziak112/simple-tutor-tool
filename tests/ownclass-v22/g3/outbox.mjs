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
 const notice=c.next(s)
 a.deepEqual(notice,{entity:'q',version:1})
 a.equal(c.next({...s,id:'other'}),null)
 a.throws(()=>c.ack({...s,id:'other'},notice))
 a.throws(()=>c.next(t))
 a.throws(()=>c.ack(s,{...notice,version:99}))
 store.close();store=openStores(dir);db=store.workspace;c=connect(db)
 a.deepEqual(c.next(s),notice)
 cmd('M','confirm',{i:0,epoch:0,bp:8000})
 a.throws(()=>c.ack(s,notice))
 const latest=c.next(s)
 a.equal(latest.version,2)
 c.ack(s,latest);c.ack(s,latest)
 a.equal(c.next(s),null)
 a.deepEqual(c.read(s,'q'),[8000])
 console.log('PASS scoped invalidations, retry, stale ack, idempotent ack')
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
