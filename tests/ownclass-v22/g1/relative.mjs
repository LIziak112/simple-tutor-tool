import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {spawnSync,execFileSync} from 'node:child_process'
import {createV22Project} from '../../gates/fixtures/p02-v22-project.mjs'
const cwd=resolve(process.argv[2]), dir=mkdtempSync(join(tmpdir(),'g1-check-'))
try{
createV22Project(dir)
const bin=join(dir,process.platform==='win32'?'guard.exe':'guard'),src=join(dir,'packages/ownclass-l2/src')
mkdirSync(src,{recursive:true})
execFileSync('go',['build','-o',bin,'.'],{cwd:join(cwd,'tools/oc-guard')})
for(const [name,expected] of [['@ownclass/l1',''],['@ownclass/workspace-shell','REVERSE'],['@ownclass/authority-store-legacy','LEGACY'],['../../ownclass-plugins/src/index.js','LEGACY'],['../../ownclass-web-sdk/src/index.js','LEGACY'],['../../kernel-core','LEGACY'],['../../ownclass-l3/index.js','REVERSE'],['@ownclass/l1','']]){
 writeFileSync(join(src,'case.ts'),`import "${name}"`)
 for(const cmd of [[process.execPath,'scripts/v22-guard.mjs',dir],[bin,'--v22',dir]]){
 const r=spawnSync(cmd[0],cmd.slice(1),{cwd,encoding:'utf8'})
 console.log(name,r.status,r.stdout.trim())
 assert.equal(r.status,expected?1:0)
 assert.equal(JSON.parse(r.stdout).reason,expected)
 }
}
execFileSync(process.execPath,['--input-type=module','-e',`
import {fieldRegistry} from '@ownclass/l0'
import {openStores} from './packages/authority-store/v22/storage.mjs'
import assert from 'node:assert/strict'
assert(Object.isFrozen(fieldRegistry.immutable))
const s=openStores(process.argv[1])
try{
 for(const db of [s.workspace,s.authority]){
 for(const key of ['journal_mode','busy_timeout','foreign_keys'])console.log(db.prepare('pragma '+key).get())
 }
 const a=s.put('A','x','private')
 for(const actor of [null,'B'])assert.throws(()=>s.get(actor,a),{code:'POOL_MISMATCH'})
 assert.throws(()=>s.put('A','../x','bad'),{code:'INVALID_PATH'})
 assert.equal(s.get('A',a).toString(),'private')
 console.log('runtime, pool and traversal checks OK')
}finally{s.close()}` ,dir],{cwd,stdio:'inherit'})
}finally{rmSync(dir,{recursive:true,force:true})}
