import a from 'node:assert/strict'
import {resolve} from 'node:path'
const {start,step}=await import(resolve(process.argv[2],'packages/ownclass-l3/run.mjs'))
const actions=['begin','expire','extend','seal','publish','errata','grade','stale']
const apply=(s,type,i=0)=>step(s,{type:type==='stale'?'grade':type,i,epoch:s.slots[i].epoch-(type==='stale'?1:0),bp:5000})
let queue=[start(['auto','auto'])],seen=new Set(),edges=0
const flags=new Set()
for(let d=0;d<9;d++){
 const next=[]
 for(const s of queue){
  const key=JSON.stringify(s);if(seen.has(key))continue;seen.add(key)
  for(const type of actions)for(const i of [0,1]){
   const {state:r,events}=apply(s,type,i)
   a.equal(JSON.stringify(s),key)
   const f=r.phase==='SUBMITTED_FROZEN',p=r.phase==='RELEASED'
   a.equal(p,(f||p)&&r.published&&r.slots.every(x=>x.bp!==null))
   const was=s.phase==='RELEASED'
   a.deepEqual(events,p===was?[]:[p?'Govern.RunReleased':'Govern.RunUnpublished'])
   if(type==='stale')a.deepEqual(r,s)
   if(type==='extend'){
    if(s.phase==='LOCKED_EXPIRED'&&!s.published){
     a.equal(r.phase,'IN_PROGRESS')
     if(s.slots[i].bp!==null&&!s.slots[i].unlocked){a.ok(r.slots[i].unlocked);flags.add('level')}
    }else a.deepEqual(r,s)
   }
   if(type==='errata'&&s.phase!=='NOT_STARTED'){
    a.equal(r.slots[i].bp,null);a.equal(r.slots[i].epoch,s.slots[i].epoch+1)
    if(was){a.ok(f);flags.add('retract')}
    if(s.slots[i].bp===null)flags.add('inflight')
   }
   if(type==='grade'&&s.phase!=='NOT_STARTED'&&s.slots[i].bp===null){
    a.equal(r.slots[i].bp,5000)
    if(f&&r.published)flags.add('partial')
    if(p&&s.slots[i].epoch>0)flags.add('republish')
   }
   for(let j=0;j<2;j++){
    const x=r.slots[j]
    a.equal(x.unlocked,s.slots[j].unlocked||(r.phase==='IN_PROGRESS'&&x.bp!==null))
   }
   if(f||p)a.ok(['seal','SUBMITTED_FROZEN','RELEASED'].includes(type==='seal'?type:s.phase))
   next.push(r);edges++
  }
 }
 queue=next
}
a.deepEqual([...flags].sort(),['inflight','level','partial','republish','retract'])
let m=start(['manual'])
for(const t of ['begin','seal','publish','grade','errata'])m=apply(m,t).state
a.equal(m.phase,'RELEASED');a.equal(m.slots[0].needs_human_recheck,true)
console.log({states:seen.size,edges,flags})
