import a from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {resolve} from 'node:path'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2]),dir=mkdtempSync(resolve(tmpdir(),'manual-'))
const {openStores}=await import(root+'/packages/authority-store/v22/storage.mjs')
const {install,save,lock,submit,pending,review,result,redact}=await import(root+'/packages/ownclass-l2/kernel.mjs')
let s=openStores(dir),db=s.workspace
const teacher={role:'teacher',space:'B',id:'T'},student={role:'student',space:'B',id:'S'}
try{
 install(db)
 save(db,'A','f',{type:'fill',stemMd:'Q',answers:{kind:'fill',blanks:[['1'],['2']]}})
 lock(db,'A','f','B','L',[6000,4000])
 db.exec("delete from entities")
 for(const [i,values] of [['x',['1','0']],['y',null],['z',['1','2']]]){
  a.equal(submit(db,student,i,'L',values?{kind:'fill',values}:undefined),null)
 }
 s.close();s=openStores(dir);db=s.workspace;install(db)
 a.equal(pending(db,teacher).length,3)
 a.deepEqual(pending(db,teacher)[0].answer.values,['1','0'])
 a.throws(()=>pending(db,student))
 a.throws(()=>result(db,{...student,id:'other'},'x'))
 for(const who of [student,{...teacher,space:'A'}])a.throws(()=>review(db,who,'x',[6000,0]))
 for(const points of [[6001,0],[-1,0],[1.5,0],[6000]])a.throws(()=>review(db,teacher,'x',points))
 a.equal(result(db,student,'x'),null)
 for(const [i,p,b] of [['x',[6000,0],6000],['y',[0,0],0],['z',[6000,4000],10000]]){
  a.equal(review(db,teacher,i,p),b)
  a.throws(()=>review(db,teacher,i,p))
 }
 a.equal(pending(db,teacher).length,0)
 s.close();s=openStores(dir);db=s.workspace
 a.equal(result(db,student,'x'),6000)
 a.equal(db.prepare('select count(*) n from causal_events').get().n,6)
 redact(db,'submit:x')
 a.equal(result(db,student,'x'),6000)
 a.equal(db.prepare("select payload from causal_events where event_id='submit:x'").get().payload,null)
 console.log('PASS manual: pending, ACL, rubric, final, restart, redaction')
}finally{s.close();rmSync(dir,{recursive:true,force:true})}
