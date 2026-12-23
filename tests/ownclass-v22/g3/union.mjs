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
 db.exec("INSERT INTO lock_concepts VALUES('L','old')")
 c.create(t,'M','s','L','q',['auto'])
 cmd('M','begin');cmd('M','seal');cmd('M','publish');cmd('M','grade',{i:0,epoch:0,bp:5000})
 const old=c.prepare(s,'old')
 a.deepEqual(old(),[5000])
 db.exec("DELETE FROM lock_concepts WHERE concept='old'; INSERT INTO lock_concepts VALUES('L','new')")
 c.pause(true);cmd('M','errata',{i:0})
 a.throws(old)
 for(const target of ['old','new','q']){
  const row=db.prepare('select v,applied from oc_views where target=?').get(JSON.stringify(['B','s',target]))
  a.ok(row&&row.v>row.applied,target)
  a.throws(()=>c.read(s,target))
 }
 c.drain()
 for(const target of ['old','new','q'])a.deepEqual(c.read(s,target),[])
 cmd('M','grade',{epoch:1,i:0,bp:9000});c.drain()
 a.deepEqual(c.read(s,'old'),[])
 a.deepEqual(c.read(s,'new'),[9000])
 console.log('PASS old and new projection keys; stale subscription removed')
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
