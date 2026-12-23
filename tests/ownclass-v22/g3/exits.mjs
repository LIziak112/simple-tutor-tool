import a from 'node:assert/strict'
import {resolve} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2])
const {reduce,connect}=await import(root+'/packages/ownclass-l3/flow.mjs')
const {openStores}=await import(root+'/packages/authority-store/v22/storage.mjs')
const K=await import(root+'/packages/ownclass-l2/kernel.mjs')
const slots=[6000,4000],one={seq:1,i:0},human={seq:2,i:0,attempt:1,weight:9,epoch:0,human:true,bp:5000},bot={...human,seq:3,weight:4,human:false,epoch:1,bp:0,overrides:[2]}
const r=(events,sealed=true)=>reduce(slots,[1,0],events,sealed)
a.equal(r([],false).status,'UNATTEMPTED')
a.equal(r([]).score,0)
a.equal(r([one],false).status,'PARTIAL_IN_PROGRESS')
a.equal(r([one]).status,'PENDING_EVAL')
const expected=r([one,human,bot])
a.equal(expected.score,3000);a.equal(expected.needs_human_recheck,true)
for(const p of [[bot,human,one],[human,one,bot],[one,bot,human],[bot,one,human],[human,bot,one]])a.deepEqual(r([...p,...p]),expected)
a.equal(r([one,human,bot,{...one,seq:4}]).score,null)
a.equal(r([one,{...bot,epoch:0,overrides:[]}]).score,null)
a.equal(r([one,human,bot,{...human,seq:4,epoch:1,overrides:[2]}]).needs_human_recheck,false)
a.throws(()=>r([one,human,{...bot,overrides:[3]}]))
const dir=mkdtempSync(tmpdir()+'/flow-')
let store=openStores(dir),db=store.workspace
try{
 K.install(db);K.save(db,'X','q',{type:'fill',stemMd:'Q',answers:{kind:'fill',blanks:[['1']]}})
 K.lock(db,'X','q','B','L',[10000])
 let c=connect(db),n=0
 const t={space:'B',role:'teacher',id:'t'},s={space:'B',role:'student',id:'s'}
 const cmd=(run,type,extra={},actor=type==='begin'||type==='seal'?s:t)=>c.write(actor,run,String(++n),{type,...extra})
 for(const run of ['A','B','C']){
  c.create(t,run,'s','L',run==='C'?'other':'q',['auto'])
  for(const k of ['authority','exposure','ai','container'])a.throws(()=>cmd(run,'begin',{[k]:1}))
  a.throws(()=>cmd(run,'begin',{}, {...s,id:'bad'}))
  cmd(run,'begin');cmd(run,'seal');cmd(run,'publish')
  const g={type:'grade',i:0,bp:run==='A'?10000:5000,epoch:0}
  const ack=c.write(t,run,'grade',g)
  a.deepEqual(c.write(t,run,'grade',g),ack)
  a.throws(()=>c.write(t,run,'grade',{...g,bp:2}))
 }
 const routes=['cache','ai','mcp','zip','api']
 const read=(name,entity='q')=>c.output(s,entity,name)
 const verify=async(name,scores)=>{
  const chunks=[]
  await read(name)(b=>chunks.push(b))
  const data=Buffer.concat(chunks)
  const plain=name==='zip'?execFileSync('python3',['-c',`import zipfile,sys,io;sys.stdout.buffer.write(zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).read('scores.json'))`],{input:data}):data
  a.deepEqual(JSON.parse(plain),scores)
 }
 for(const name of routes)await verify(name,[10000,5000])
 a.throws(()=>read('unknown'))
 a.throws(()=>c.output({...s,id:'other'},'q','api'))
 const sends=routes.map(name=>read(name))
 const stale=[]
 const inflight=sends.map(send=>send(b=>stale.push(b)))
 c.pause(true);cmd('A','errata',{i:0})
 const changes=()=>db.prepare('select total_changes() n').get().n
 const before=changes()
 for(const result of await Promise.allSettled(inflight))a.equal(result.status,'rejected')
 for(const name of routes){
  a.throws(()=>read(name))
  await read(name,'other')(()=>{})
 }
 a.equal(changes(),before);a.equal(stale.length,0)
 c.drain()
 for(const send of sends)await a.rejects(send(b=>stale.push(b)))
 for(const name of routes)await verify(name,[5000])
 cmd('A','grade',{i:0,epoch:1,bp:2000})
 store.close();store=openStores(dir);db=store.workspace;c=connect(db)
 for(const name of routes)await verify(name,[2000,5000])
 a.equal(stale.length,0)
 console.log('PASS five adapters, inflight invalidation, ZIP decoding, read-only checks and restart')
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
import {execFileSync} from 'node:child_process'
