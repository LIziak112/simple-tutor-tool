import {openStores} from '../../packages/authority-store/v22/storage.mjs'
import {createV22Project} from '../gates/fixtures/p02-v22-project.mjs'
export function open(dir){
  const s=openStores(dir)
  const ids={run:{runId:'R'},subject:{learnerOpaqueId:'U',erasedThroughSeq:1},entity:{entityId:'E'},space:{spaceId:'S'}}
  s.seedErasure=kind=>s.store.append({namespaceId:'N',eraseOpId:'erase-'+kind,scope:{kind,...ids[kind]}})
  return s
}
import {mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {spawnSync,execFileSync} from 'node:child_process'
import {resolve} from 'node:path'
const root=resolve(import.meta.dirname,'../..')
export function guard(engine,dir,mutation){
  const pkg=resolve(dir,'packages'),bin=resolve(dir,process.platform==='win32'?'guard.exe':'guard')
  rmSync(pkg,{force:true,recursive:true})
  mkdirSync(pkg)
  if(mutation!=='empty'){
    createV22Project(dir)
    const target=mutation==='legacy'?'@learning-kernel/core':mutation==='L2->L3'?'@ownclass/l3':'@ownclass/l1'
    writeFileSync(resolve(pkg,'ownclass-l2/kernel.mjs'),`import '${target}'`)
  }
  if(engine==='go')execFileSync('go',['build','-o',bin,'.'],{cwd:resolve(root,'tools/oc-guard')})
  const r=engine==='go'?spawnSync(bin,['--v22',dir]):spawnSync(process.execPath,[resolve(root,'scripts/v22-guard.mjs'),dir])
  if(!r.stdout?.length)throw r.error??Error(String(r.stderr))
  return {status:r.status,...JSON.parse(r.stdout)}
}
