import a from 'node:assert/strict'
import {resolve} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2])
const {listen}=await import(root+'/apps/server/v22/server.mjs')
const {openStores}=await import(root+'/packages/authority-store/v22/storage.mjs')
const K=await import(root+'/packages/ownclass-l2/kernel.mjs')
const {connect}=await import(root+'/packages/ownclass-l3/flow.mjs')
const dir=mkdtempSync(tmpdir()+'/oc-live-')
const store=openStores(dir),db=store.workspace
K.install(db)
K.save(db,'X','q',{type:'fill',stemMd:'Solar',answers:{kind:'fill',blanks:[['Mercury']]}})
const c=connect(db)
for(const space of ['B','C']){
 K.lock(db,'X','q',space,space,[10000])
 c.create({space,id:'t',role:'teacher'},space,'s',space,'q',['auto'])
}
const svc=await listen(dir,{trustProxy:false})
try{
const ask=async(cookie,path,data,code=200)=>{
 const r=await fetch(svc.url+'/'+path,{method:'POST',headers:{cookie,'x-forwarded-proto':'https'},body:JSON.stringify(data)})
 a.equal(r.status,code,path);return r
}
const login=async(id,space)=>{
 const password='global-'+id,credential='local-'+id+space
 await svc.enroll(id,space,id==='s'?'student':'teacher',password,credential)
 const header=(await ask('','session',{id,space,password,credential})).headers.get('set-cookie')
 a.match(header,/^ownclass_v22_sid=/);a.doesNotMatch(header,/Secure|__Host-/);return header.split(';')[0]
}
const s=await login('s','B'),t=await login('t','B'),other=await login('s','C')
let n=0
const cmd=(cookie,type,opt={})=>ask(cookie,'write',{run:'B',nonce:String(++n),command:{type,...opt}})
const view=async()=>await (await ask(s,'view',{run:'B'})).json()
await cmd(s,'begin')
await ask(other,'view',{run:'B'},403)
const key=(await (await ask(s,'save',{text:'abc'})).json()).key
await ask(other,'artifacts_principal',{key},403)
const count=()=>db.prepare('SELECT count(*) n FROM causal_events').get().n
let before=count()
const snapshot=()=>['causal_events','oc_runs','oc_marks','oc_pages','entities'].map(table=>db.prepare('SELECT * FROM '+table).all())
const frozen=snapshot(),expected=await view()
await ask(s,'ai',{run:'B',suggestion:'tamper',bp:9999},403)
await ask(other,'ai',{run:'B',suggestion:'other'},403)
const ai=await (await ask(s,'ai',{run:'B',suggestion:'test'})).json()
a.ok(!JSON.stringify(ai).includes('Mercury'))
a.equal(count(),before)
a.deepEqual(ai.context,expected)
a.deepEqual(snapshot(),frozen)
const rows=db.prepare('SELECT * FROM staging_proposals_v22').all()
a.equal(rows.length,1)
a.deepEqual({...rows[0]},{key:ai.key,id:'s',space:'B',run:'B',suggestion:'test'})
await cmd(s,'seal');await cmd(t,'grade',{i:0,bp:4000,epoch:0});await cmd(t,'publish')
a.equal((await view()).score,4000)
await ask(s,'zip',{entity:'q'})
await cmd(t,'errata',{i:0})
a.equal((await view()).score,undefined)
a.deepEqual(await (await ask(s,'scores',{entity:'q'})).json(),[])
await cmd(t,'grade',{i:0,bp:3000,epoch:1})
a.deepEqual(await (await ask(s,'scores',{entity:'q'})).json(),[3000])
console.log('PASS HTTP cross-space, AI isolation, release, withdrawal, regrade')
}finally{await svc.close();store.close();rmSync(dir,{recursive:true,force:true})}
