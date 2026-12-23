import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {writeFileSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
const cwd=process.argv[2]
function gate(bad){
 const r=spawnSync('npm',['run','gate:deps'],{cwd,encoding:'utf8'})
 const report=r.stdout+r.stderr
 assert.equal(r.status,bad?1:0,report)
 if(bad)assert.match(report,/REVERSE/)
}
gate(false)
for(const [layer,ref,bad] of [[2,'@ownclass/l3',true],[2,'../ownclass-l3/run.mjs',true],[3,'../ownclass-l4/session.mjs',true],[4,'../ownclass-l3/run.mjs',false]]){
 const file=join(cwd,`packages/ownclass-l${layer}/probe.mjs`)
 writeFileSync(file,`import '${ref}'`,{flag:'wx'})
 try{gate(bad)}finally{unlinkSync(file)}
}
console.log('PASS production npm gate, package and relative imports, L4')
