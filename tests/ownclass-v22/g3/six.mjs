import a from 'node:assert/strict'
import {resolve} from 'node:path'
const {start,step}=await import(resolve(process.argv[2],'packages/ownclass-l3/run.mjs'))
let s=step(start(['auto','auto']),{type:'begin'}).state
for(let i=0;i<2;i++)s=step(s,{type:'attempt',i}).state
let q=[s], seen=new Set(),hits=Array(6).fill(0)
for(let d=0;d<9;d++){
 const next=[]
 for(const src of q){
  const k=JSON.stringify(src)
  if(seen.has(k))continue
  seen.add(k)
  for(const type of ['expire','extend','publish','seal','grade','errata'])for(const i of [0,1]){
   const x=src.slots[i],p=src.phase
   const {state:r,events,dispatch}=step(src,{type,i,epoch:x.epoch,bp:4000})
   const y=r.slots[i],f=r.phase
   const released=f==='RELEASED'
   a.equal(released,['RELEASED','SUBMITTED_FROZEN'].includes(f)&&r.published&&r.slots.every(v=>v.bp!==null))
   if(released&&p!=='RELEASED'){a.deepEqual(events,['Govern.RunReleased']);hits[0]++}
   if(type==='extend'){
    if(p==='LOCKED_EXPIRED'&&!src.published){a.equal(f,'IN_PROGRESS');hits[1]++}
    else a.deepEqual(src,r)
   }
   a.equal(y.unlocked,x.unlocked||f==='IN_PROGRESS'&&y.bp!==null)
   if(p==='LOCKED_EXPIRED'&&f==='IN_PROGRESS'&&x.bp!==null&&!x.unlocked)hits[2]++
   if(type==='grade'&&p==='SUBMITTED_FROZEN'&&src.published&&x.bp===null){
    a.equal(y.bp,4000)
    if(r.slots.some(v=>v.bp===null)){a.equal(f,'SUBMITTED_FROZEN');hits[3]++}
    else a.ok(released)
   }
   if(type==='errata'){
    a.deepEqual(dispatch,[{i,epoch:x.epoch+1}])
    a.deepEqual(step(r,{type:'grade',i,epoch:x.epoch,bp:1}).state,r)
    if(x.bp===null)hits[4]++
    if(p==='RELEASED'){
     a.deepEqual(events,['Govern.RunUnpublished']);a.equal(f,'SUBMITTED_FROZEN')
     const again=step(r,{type:'grade',i,epoch:y.epoch,bp:1})
     a.equal(again.state.phase,'RELEASED');a.deepEqual(again.events,['Govern.RunReleased']);hits[5]++
    }
   }
   next.push(r)
  }
 }
 q=next
}
a.ok(hits.every(n=>n>0))
console.log('PASS rules 1–6 witnesses',hits,'states',seen.size)
