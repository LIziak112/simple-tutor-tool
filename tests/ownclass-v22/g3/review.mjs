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
 cmd('M','begin')
 cmd('M','attempt',{i:0,answer:'test'},s)
 cmd('M','hint',{},s)
 cmd('M','grade',{i:0,bp:5000,epoch:0})
 cmd('M','seal');cmd('M','publish')
 a.deepEqual(c.read(s,'q'),[5000])
 const old=c.prepare(s,'q')
 cmd('M','errata',{i:0})
 a.deepEqual(c.read(s,'q'),[5000])
 a.equal(c.inspect(t,'M').slots[0].needs_human_recheck,true)
 a.throws(()=>cmd('M','confirm',{i:0,epoch:1,bp:8000},s))
 cmd('M','confirm',{i:0,epoch:1,bp:8000})
 a.throws(old)
 a.equal(c.inspect(t,'M').slots[0].needs_human_recheck,false)
 a.deepEqual(c.read(s,'q'),[8000])
 cmd('M','confirm',{i:0,epoch:1,bp:9000})
 a.deepEqual(c.read(s,'q'),[9000])
 a.throws(()=>c.inspect({...s,id:'other'},'M'))
 a.equal(db.prepare("select json_extract(payload,'$.envelope.exposure') e from causal_events order by seq desc limit 1").get().e,2)
 console.log('PASS early submission, recheck, override, exposure')
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
