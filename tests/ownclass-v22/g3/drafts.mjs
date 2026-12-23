import a from 'node:assert/strict'
import {resolve} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2])
const {connect}=await import(root+'/packages/ownclass-l3/flow.mjs')
const {openStores}=await import(root+'/packages/authority-store/v22/storage.mjs')
const K=await import(root+'/packages/ownclass-l2/kernel.mjs')
const dir=mkdtempSync(tmpdir()+'/draft-')
let store=openStores(dir),db=store.workspace
try{
 K.install(db);K.save(db,'X','q',{type:'fill',stemMd:'Q',answers:{kind:'fill',blanks:[['1']]}})
 K.lock(db,'X','q','B','L',[10000])
 let c=connect(db)
 const t={space:'B',role:'teacher',id:'t'},s={space:'B',role:'student',id:'s'}
 c.create(t,'A','s','L','q',['auto'])
 const edit=(layer,rev,text,actor=s)=>c.write(actor,'A',JSON.stringify([layer,rev,text]),{type:'draft',i:0,layer,rev,text})
 const read=(layer,actor=s)=>c.page(actor,'A',0,layer)
 const seal=()=>c.write(s,'A','end',{type:'seal'})
 a.throws(()=>edit('exam',0,'one'))
 c.write(s,'A','b',{type:'begin'})
 edit('exam',0,'one');edit('exam',0,'one')
 a.throws(()=>edit('exam',0,'two'))
 a.throws(()=>edit('red',0,'two'))
 for(const x of [t,{...s,id:'other'},{...s,space:'X'}]){
  a.throws(()=>read('exam',x));a.throws(()=>edit('exam',1,'wrong',x))
 }
 c.write(t,'A','ex',{type:'expire'})
 a.throws(()=>edit('exam',1,'two'))
 c.write(t,'A','extend',{type:'extend'})
 edit('exam',1,'two')
 db.exec("CREATE TEMP TRIGGER abortSeal BEFORE UPDATE ON oc_runs BEGIN SELECT RAISE(ABORT,'rollback');END;")
 a.throws(seal,/rollback/)
 db.exec('DROP TRIGGER abortSeal')
 edit('exam',2,'three')
 seal();seal()
 a.throws(()=>edit('exam',3,'four'))
 edit('red',0,'correction');edit('book',0,'note')
 store.close();store=openStores(dir);db=store.workspace;c=connect(db)
 a.deepEqual(read('exam'),{rev:3,text:'three'})
 a.equal(read('red').text,'correction')
 a.equal(read('book').text,'note')
 a.equal(db.prepare("SELECT count(*) n FROM causal_events WHERE json_extract(payload,'$.body.snapshot.text')='three'").get().n,1)
 console.log('PASS private revision CAS, rollback, freeze, replay and restart')
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
