import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,statSync,realpathSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {tmpdir} from 'node:os'
const {openStores}=await import(resolve(process.argv[2],'packages/authority-store/v22/storage.mjs'))
const dir=mkdtempSync(join(tmpdir(),'dual-store-'))
function check(s){
 const ids=['authority','workspace'].map(name=>{
  const path=join(dir,name+'.db')
  const db=s[name], file=statSync(path,{bigint:true})
  assert(file.isFile())
  assert.equal(db.prepare('pragma database_list').get().file,realpathSync(path))
  const tables=db.prepare("select name from sqlite_schema where type='table'").all().map(r=>r.name)
  assert.equal(tables.includes('erasure_ledger'),name==='authority')
  assert.equal(tables.includes('_erasure_gate'),name==='workspace')
  return [file.dev,file.ino]
 })
 assert.notDeepEqual(ids[0],ids[1])
}
try{
 for(let i=0;i<2;i++){
  const s=openStores(dir)
  try{
   check(s)
   if(!i)s.store.append({namespaceId:'A',eraseOpId:'first',scope:{kind:'run',runId:'r'}})
   assert.equal(s.store.listAllErasures().length,1)
   assert.equal(s.workspace.prepare('select count(*) n from _erasure_gate').get().n,1)
  }finally{s.close()}
 }
 console.log('PASS distinct physical files and table ownership before/after reopen; ledger persisted')
}finally{rmSync(dir,{recursive:true,force:true})}
