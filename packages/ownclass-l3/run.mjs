export function start(kinds){
 if(!kinds.length||!kinds.every(k=>['auto','manual'].includes(k)))throw Error('SLOTS')
 return {phase:'NOT_STARTED',published:false,slots:kinds.map(kind=>({kind,epoch:0,bp:null,unlocked:false,needs_human_recheck:false}))}
}
export function releaseIfReady(state,events){
 if(state.phase==='SUBMITTED_FROZEN'&&state.published&&state.slots.every(s=>!s.submitted||s.bp!==null)){
  state.phase='RELEASED'
  events.push('Govern.RunReleased')
 }
}
export function step(previous,{type,i,epoch,bp}){
 const state=structuredClone(previous),slot=state.slots[i],events=[],dispatch=[]
 const p=state.phase
 switch(type){
 case 'attempt':
  if(p!=='IN_PROGRESS'||!slot)throw Error('NOT_OPEN')
  if(slot.submitted)slot.epoch++
  Object.assign(slot,{submitted:true,bp:null,needs_human_recheck:false});break
 case 'hint':
  if(p!=='IN_PROGRESS')throw Error('NOT_OPEN')
  state.exposure=Math.max(state.exposure??0,2);break
 case 'confirm':
  if(!slot?.submitted||slot.kind!=='manual'||slot.bp===null||slot.epoch!==epoch||!Number.isInteger(bp)||bp<0||bp>10000)throw Error('REVIEW')
  slot.bp=bp;slot.needs_human_recheck=false;break
 case 'begin':
  if(p==='NOT_STARTED')state.phase='IN_PROGRESS'
  break
 case 'expire':
  if(['NOT_STARTED','IN_PROGRESS'].includes(p))state.phase='LOCKED_EXPIRED'
  break
 case 'extend':
  if(p==='LOCKED_EXPIRED'&&!state.published)state.phase='IN_PROGRESS'
  break
 case 'seal':
  if(['IN_PROGRESS','LOCKED_EXPIRED'].includes(p))state.phase='SUBMITTED_FROZEN'
  break
 case 'publish':state.published=true;break
 case 'errata':
  if(p==='NOT_STARTED')break
  slot.epoch++
  if(!slot.submitted)break
  if(slot.kind==='manual'&&slot.bp!==null)slot.needs_human_recheck=true
  else{
   slot.bp=null
   dispatch.push({i,epoch:slot.epoch})
   if(p==='RELEASED'){
    events.push('Govern.RunUnpublished')
    state.phase='SUBMITTED_FROZEN'
   }
  }
  break
 case 'grade':
  if(!Number.isInteger(bp)||bp<0||bp>10000)throw Error('BP')
  if(!slot?.submitted)throw Error('INVALID_OR_DENIED')
  if(p==='NOT_STARTED'||epoch!==slot.epoch||slot.bp!==null)break
  slot.bp=bp;break
 default:throw Error('ACTION')
 }
 if(state.phase==='IN_PROGRESS')for(const s of state.slots)if(s.bp!==null)s.unlocked=true
 releaseIfReady(state,events)
 return {state,events,dispatch}
}
