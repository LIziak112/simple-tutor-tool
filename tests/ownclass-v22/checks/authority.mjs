import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const root=resolve(process.argv[2])+'/packages/'
const {connect}=await import(root+'ownclass-l3/flow.mjs')
const {openStores}=await import(root+'authority-store/v22/storage.mjs')
const K=await import(root+'ownclass-l2/kernel.mjs')
const dir=mkdtempSync(tmpdir()+'/context-')
let store=openStores(dir),db=store.workspace,c,n=0
const t={space:'B',role:'teacher',id:'t'},s={space:'B',role:'student',id:'s'}
const write=(actor,type,extra={})=>c.write(actor,'A',String(++n),{type,...extra})
const last=()=>JSON.parse(db.prepare('SELECT payload FROM causal_events ORDER BY seq DESC LIMIT 1').get().payload)

try{
 K.install(db)
 K.save(db,'X','q',{type:'fill',stemMd:'Q',answers:{kind:'fill',blanks:[['1']]}})
 K.lock(db,'X','q','B','L',[10000])
 c=connect(db)
 c.create(t,'A','s','L','q',['manual'])
 write(s,'begin')
 assert.equal(last().envelope.exposure,0)
 write(s,'hint')
 assert.equal(last().envelope.exposure,2)
 store.close()
 store=openStores(dir);db=store.workspace;c=connect(db)
 const changes=()=>db.prepare('SELECT total_changes() AS n').get().n
 function reject(actor,type,fields){
  const before=changes()
  for(const extra of [{weight:99},{authority:'external'},{exposure:0},{ai:3},{container:'queue'},{envelope:{weight:99,exposure:0}}]){
   assert.throws(()=>write(actor,type,{...fields,...extra}),{message:'INVALID_OR_DENIED'})
   assert.equal(changes(),before)
  }
 }
 reject(s,'seal',{})
 write(s,'seal')
 assert.equal(last().envelope.exposure,2)
 assert.equal(last().envelope.authority,'student')
 const grade={i:0,epoch:0,bp:7300}
 reject(t,'grade',grade)
 write(t,'grade',grade)
 assert.equal(last().envelope.authority,'teacher')
 assert.equal(last().envelope.exposure,2)
 console.log('PASS 12 reserved-field rejections, zero DB changes, valid seal and grade after reopen')
}finally{store.close();rmSync(dir,{recursive:true,force:true})}
