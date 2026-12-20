import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
const root=resolve(process.argv[2])
const {listen}=await import(root+'/apps/server/v22/server.mjs')
const K=await import(root+'/packages/ownclass-l2/kernel.mjs')
const dir=mkdtempSync(tmpdir()+'/restart-')
let svc,db
try{
 svc=await listen(dir);await svc.close();svc=null
 db=new DatabaseSync(dir+'/workspace.db')
 K.save(db,'x','q',{type:'fill',stemMd:'Q',answers:{kind:'fill',blanks:[['1']]}})
 db.exec('DROP TRIGGER public_shape_INSERT; DROP TRIGGER public_shape_UPDATE')
 db.close();db=null
 svc=await listen(dir)
 db=new DatabaseSync(dir+'/workspace.db')
 assert.equal(db.prepare('pragma journal_mode').get().journal_mode,'wal')
 const results=await Promise.all(Array.from({length:6},(_,i)=>promisify(execFile)(process.execPath,['--input-type=module','-e',`
 import {DatabaseSync} from 'node:sqlite'
 import assert from 'node:assert/strict'
 const d=new DatabaseSync(process.argv[1]);d.exec('pragma busy_timeout=5000')
 for(let j=0;j<40;j++){
 const stmt=d.prepare("UPDATE entity_components SET body=? WHERE slot='public'")
 if(${i}%2)assert.throws(()=>stmt.run('{"answers":"x"}'),/PUBLIC_SLOT/)
 else assert.equal(stmt.run('{"type":"fill","stemMd":"Q"}').changes,1)
 }
 d.close();console.log("ok")`,dir+'/workspace.db'])))
 for(const r of results)assert.equal(r.stdout.trim(),'ok')
 assert.equal(db.prepare("select body from entity_components where slot='public'").get().body,'{"type":"fill","stemMd":"Q"}')
 console.log('PASS old schema reopen, WAL 6 workers 120 allowed 120 denied')
}finally{db?.close();await svc?.close();rmSync(dir,{recursive:true,force:true})}
