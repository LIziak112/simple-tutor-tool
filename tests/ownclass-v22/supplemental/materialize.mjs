import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve} from 'node:path'
const root=resolve(process.argv[2]), dir=mkdtempSync(resolve(tmpdir(),'g2-'))
const {openStores}=await import(root+'/packages/authority-store/v22/storage.mjs')
const {install,save,lock,score,append,redact}=await import(root+'/packages/ownclass-l2/kernel.mjs')
const s=openStores(dir), db=s.workspace
try{
install(db)
const {createHash}=await import('node:crypto')
const data=Buffer.from('fixture-image')
const key=createHash('sha256').update(data).digest('hex')
const q={type:'fill',stemMd:`Question ![figure](media_public/${key})`,answers:{kind:'fill',blanks:[['yes']]}}
const issue=(name,id='a')=>lock(db,'study',id,'class',name,[10000],s)
save(db,'study','a',q)
assert.throws(()=>issue('missing'))
s.put('student',key,data)
assert.throws(()=>issue('private'))
assert.throws(()=>save(db,'study','bad',{...q,rubric:[{points:3}]}))
s.put(null,key,data)
issue('ok')
const row=db.prepare('SELECT * FROM snapshot_locks WHERE lock_id=?').get('ok')
assert(row.public.includes(key))
assert.equal(db.prepare('SELECT body FROM entity_revisions WHERE space_id=? AND id=? AND rev=?').get('class','a',row.rev).body,row.restricted)
const {writeFileSync}=await import('node:fs')
writeFileSync(resolve(dir,'media_public',key),'corrupt')
assert.throws(()=>issue('tampered'))
assert.equal(db.prepare('SELECT count(*) n FROM snapshot_locks').get().n,1)
console.log('PASS materialize')
}finally{s.close();rmSync(dir,{recursive:true,force:true})}
