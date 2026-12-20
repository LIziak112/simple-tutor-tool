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
 const read=()=>c.read(s,'q')
 a.deepEqual(read(),[10000,5000])
 const send=c.prepare(s,'q')
 c.pause(true);cmd('A','errata',{i:0})
 a.throws(send);a.throws(read);a.deepEqual(c.read(s,'other'),[5000])
 c.drain();a.deepEqual(read(),[5000])
 cmd('A','grade',{i:0,epoch:1,bp:2000})
 store.close();store=openStores(dir);db=store.workspace;c=connect(db)
 a.deepEqual(read(),[2000,5000]);c.drain();a.deepEqual(read(),[2000,5000])
 const times=[]
 for(let i=2;i<=51;i++){
  const start=performance.now()
  cmd('A','errata',{i:0});a.deepEqual(read(),[5000])
  times.push(performance.now()-start)
  cmd('A','grade',{i:0,epoch:i,bp:i})
 }
 times.sort((a,b)=>a-b);a.ok(times.at(-1)<500)
 console.log('PASS flow; milliseconds p95/max',times[47],times.at(-1))
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
