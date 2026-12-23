import a from 'node:assert/strict'
import {resolve} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2])
const {reduce,connect}=await import(root+'/packages/ownclass-l3/flow.mjs')
const {openStores}=await import(root+'/packages/authority-store/v22/storage.mjs')
const K=await import(root+'/packages/ownclass-l2/kernel.mjs')
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
const t={space:'B',role:'teacher',id:'t'},s={space:'B',role:'student',id:'s'}
if(process.argv[3]){
 const db=openStores(process.argv[3]).workspace
 K.install(db)
 K.save(db,'X','q',{type:'fill',stemMd:'Q',answers:{kind:'fill',blanks:[['1']]}})
 K.lock(db,'X','q','B','L',[10000])
 const c=connect(db)
 c.create(t,'A','s','L','q',['auto'])
 const server=createServer(async(req,res)=>{
  let data=''
  for await(const chunk of req)data+=chunk
  try{
   const cmd=JSON.parse(data)
   if(cmd.type==='grade')c.pause(true)
   const result=c.write(cmd.type==='grade'||cmd.type==='publish'?t:s,'A',req.url,cmd)
   res.end(JSON.stringify(result))
  }catch{res.writeHead(403);res.end()}
 })
 server.listen(0,'127.0.0.1',()=>process.send(server.address().port))
}else{
 const dir=mkdtempSync(tmpdir()+'/oc-http-')
 const p=fork(new URL(import.meta.url),[root,dir])
 try{
  const [port]=await once(p,'message')
  const post=async(cmd,status=200)=>{
   const r=await fetch(`http://127.0.0.1:${port}/${cmd.type}`,{method:'POST',body:JSON.stringify(cmd)})
   a.equal(r.status,status)
   return r.text()
  }
  for(const k of ['authority','exposure','ai','container'])await post({type:'begin',[k]:1},403)
  for(const type of ['begin','seal','publish'])await post({type})
  const grade={type:'grade',i:0,bp:4000,epoch:0}
  a.equal(await post(grade),await post(grade))
  const dead=once(p,'exit')
  p.kill('SIGKILL');await dead
  const store=openStores(dir),db=store.workspace
  const count=table=>db.prepare(`SELECT count(*) n FROM ${table}`).get().n
  const pending=()=>count('oc_views WHERE applied<v')
  a.equal(count('oc_commands'),4);a.ok(pending()>0)
  const events=count('causal_events'),c=connect(db)
  a.equal(pending(),0);a.deepEqual(c.read(s,'q'),[4000])
  c.write(t,'A','/grade',grade)
  a.equal(count('causal_events'),events)
  store.close()
  console.log('PASS loopback fixture: four rejected fields, retry, SIGKILL, restart catch-up')
 }finally{if(!p.killed)p.kill();rmSync(dir,{recursive:true,force:true})}
}
