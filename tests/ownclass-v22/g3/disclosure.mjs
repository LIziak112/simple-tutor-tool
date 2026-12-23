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
 K.install(db)
 const item={type:'fill',stemMd:'Solar',answers:{kind:'fill',blanks:[['Mercury']]}}
 for(const space of ['B','X'])K.save(db,space,'q',item)
 K.save(db,'B','planet',{...item,stemMd:'Planet'})
 db.exec("INSERT INTO knowledge_edges VALUES('B','q','planet','Assesses')")
 K.lock(db,'B','q','B','L',[10000])
 const c=connect(db),t={space:'B',role:'teacher',id:'t'},s={space:'B',role:'student',id:'s'}
 const search=(who,q,kind='public')=>c.search(who,q,kind)
 a.deepEqual(search(s,'Solar'),['q'])
 a.deepEqual(search(s,'Mercury'),[])
 a.throws(()=>search(s,'Mercury','restricted'))
 a.deepEqual(search(t,'Mercury','restricted'),['planet','q'])
 a.throws(()=>search(t,'Solar','unknown'))
 c.create(t,'A','s','L','q',['auto'])
 let n=0
 const cmd=(who,type,opts={})=>c.write(who,'A',String(++n),{type,...opts})
 cmd(s,'begin')
 for(const who of [{...s,id:'x'},{...s,space:'X'}])a.throws(()=>c.view(who,'A'))
 a.deepEqual(c.view(s,'A'),{question:{type:'fill',stemMd:'Solar'}})
 a.deepEqual(search(s,'Solar'),[])
 a.deepEqual(search({...s,id:'x'},'Solar'),['q'])
 a.deepEqual(c.view(t,'A').concepts,['planet'])
 cmd(s,'seal');cmd(t,'grade',{i:0,bp:2500,epoch:0})
 a.equal(c.view(s,'A').score,undefined)
 cmd(t,'publish')
 a.equal(c.view(s,'A').score,2500)
 a.deepEqual(c.view(s,'A').concepts,['planet'])
 a.equal(c.view(s,'A').question.answers,undefined)
 c.pause(true);cmd(t,'errata',{i:0})
 a.deepEqual(c.view(s,'A'),{question:{type:'fill',stemMd:'Solar'}})
 K.save(db,'B','q',{...item,stemMd:'Changed'})
 a.deepEqual(search(t,'Solar'),[])
 a.equal(c.view(s,'A').question.stemMd,'Solar')
 console.log('PASS disclosure, search isolation, rollback and immutable question')
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
