import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, mkdtempSync, rmSync, realpathSync, statSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {tmpdir} from 'node:os'
import {createRequire} from 'node:module'
const root=realpathSync(process.argv[2])
const pkg=name=>JSON.parse(readFileSync(join(root,'packages',name,'package.json'),'utf8'))
assert.equal(process.versions.node.split('.')[0],'24')
for(const name of ['authority-store','workspace-shell','ownclass-l0']){
  test(`dependencies: ${name}`,()=>{
    const p=pkg(name)
    const names=['dependencies','optionalDependencies','peerDependencies','devDependencies'].flatMap(k=>Object.keys(p[k]??{}))
    assert.deepEqual(names.filter(n=>name==='ownclass-l0'||/^@learning-kernel\/|^@ownclass\/(plugins|web-sdk)$/.test(n)),[])
  })
}
const driver=()=>import(pathToFileURL(resolve(root,'tests/harness/g1-driver.mjs')))
async function sandbox(fn){
  const dir=mkdtempSync(join(tmpdir(),'oc-q1-'))
  try{await fn(dir)}finally{rmSync(dir,{force:true,recursive:true})}
}
test('both guards: reject mutations then recover',async()=>{
  const {guard}=await driver()
  for(const engine of ['node','go']){
    for(const [mutation,reason] of [['L2->L3','REVERSE'],['legacy','LEGACY'],['empty','EMPTY']]){
      await sandbox(async dir=>{
        const check=async m=>{
          const r=await guard(engine,dir,m)
          assert.ok(Number.isInteger(r.status))
          if(m===null){
            assert.equal(r.status,0)
            assert.ok(Number.isSafeInteger(r.scanned)&&r.scanned>0)
          }else{
            assert.ok(r.status>0)
            assert.equal(r.reason,reason)
          }
        }
        await check(null); await check(mutation); await check(null)
      })
    }
  }
})
test('physical stores, live pragmas, closed gate and pool isolation',async()=>{
  const {open}=await driver()
  await sandbox(async dir=>{
    const s=await open(dir)
    try{
      const SQLite=createRequire(join(root,'packages/authority-store/package.json'))('better-sqlite3')
      for(const key of ['workspace','authority']){
        const db=s[key]
        assert.ok(db instanceof SQLite)
        const path=join(dir,key+'.db')
        assert.ok(statSync(path).isFile())
        assert.equal(realpathSync(db.prepare('PRAGMA database_list').all().find(r=>r.name==='main').file),path)
        const pragma=k=>Object.values(db.prepare('PRAGMA '+k).get())[0]
        assert.equal(pragma('journal_mode'),'wal')
        assert.equal(pragma('foreign_keys'),1)
        assert.ok(pragma('busy_timeout')>0)
      }
      assert.notEqual(statSync(join(dir,'workspace.db')).ino,statSync(join(dir,'authority.db')).ino)
      assert.equal(s.gateOpen(),false)
      const put=(actor,key,value)=>s.put(actor,key,Buffer.from(value))
      const pub=await put(null,'same','public')
      const priv=await put('A','same','private')
      for(const [actor,ref,path,value] of [[null,pub,'media_public/same','public'],['A',priv,'artifacts_principal/A/same','private']]){
        assert.equal(realpathSync(join(dir,path)),join(dir,path))
        assert.equal(readFileSync(join(dir,path),'utf8'),value)
        assert.equal(Buffer.from(await s.get(actor,ref)).toString(),value)
      }
      for(const [actor,ref] of [[null,priv],['A',pub],['B',priv]])
        await assert.rejects(async()=>s.get(actor,ref),{code:'POOL_MISMATCH'})
      for(const [actor,key] of [[null,'../escape'],['../B','x'],['A','../B/x']])
        await assert.rejects(async()=>put(actor,key,'bad'),{code:'INVALID_PATH'})
      assert.equal(Buffer.from(await s.get('A',priv)).toString(),'private')
    }finally{await s.close()}
  })
})
test('authority: persisted scopes, unknown must fail closed',async()=>{
  const {open}=await driver()
  await sandbox(async dir=>{
    const kinds=['run','subject','entity','space']
    let s=await open(dir)
    try{for(const kind of kinds)await s.seedErasure(kind)}finally{await s.close()}
    s=await open(dir)
    try{
      const list=()=>s.store.listAllErasures().map(x=>x.scope.kind)
      assert.deepEqual(list().sort(),[...kinds].sort())
      s.authority.exec("PRAGMA ignore_check_constraints=ON; UPDATE erasure_ledger SET scope_kind='invalid' WHERE scope_kind='run'; PRAGMA ignore_check_constraints=OFF")
      assert.equal(s.authority.prepare("SELECT count(*) AS n FROM erasure_ledger WHERE scope_kind='invalid'").get().n,1)
      assert.throws(list,/scope_kind|INVALID_SCOPE/)
    }finally{await s.close()}
  })
})
