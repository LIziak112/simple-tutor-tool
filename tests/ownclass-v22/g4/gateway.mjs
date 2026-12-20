import a from 'node:assert/strict'
import {resolve} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2])
const {listen}=await import(root+'/apps/server/v22/server.mjs')
const dir=mkdtempSync(tmpdir()+'/oc4-')
for(const proxy of [false,true]){
 const svc=await listen(dir,{trustProxy:proxy})
 try{
 const ask=async(path,data,cookie='',code=200)=>{
  const r=await fetch(svc.url+'/'+path,{method:'POST',body:JSON.stringify(data),headers:{cookie,'x-forwarded-proto':'https'}})
  a.equal(r.status,code,path);return r
 }
 const login=async(id,space,code=200)=>{
  const r=await ask('session',{id,space,password:'global'+id,credential:'local'+id+space},'tutor_session=x',code)
  if(code!==200)return
  const h=r.headers.get('set-cookie')
  a.ok(h.startsWith(proxy?'__Host-ownclass_v22_sid=':'ownclass_v22_sid='))
  a.equal(h.includes('Secure'),proxy);a.match(h,/HttpOnly/);a.match(h,/Path=\//);a.doesNotMatch(h,/tutor_|Domain=/)
  return h.split(';')[0]
 }
 if(!proxy)for(const id of ['a','b','t'])svc.enroll(id,'B',id==='t'?'teacher':'student','global'+id,'local'+id+'B')
 const s=await login('a','B'),b=await login('b','B'),t=await login('t','B')
 await login('a','X',403)
 await ask('session',{id:'a',space:'B',password:'globala',credential:'localbB'},'',403)
 for(const path of ['mcp','view','artifacts_principal'])await ask(path,{},'tutor_student_session=a',401)
 for(const cookie of [b,t]){
  const key=(await (await ask('save',{text:'private'},cookie)).json()).key
  await ask('artifacts_principal',{key},s,403)
  a.equal((await (await ask('artifacts_principal',{key},cookie)).json()).text,'private')
 }
 await ask('artifacts_principal',{key:'../a'},s,403)
 await ask('ai',{type:'grade',bp:5000},s,403)
 await ask('mcp',{role:'teacher',q:'abc'},s,403)
 await ask('logout',{},s)
 await ask('mcp',{q:'abc'},s,401)
 console.log('PASS principal session and artifacts proxy=',proxy)
 }finally{await svc.close()}
}
rmSync(dir,{recursive:true,force:true})
