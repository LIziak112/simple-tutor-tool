import {readdirSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
export function scan(root){
  let scanned=0
  const result=reason=>({reason,scanned})
  for(const file of readdirSync(join(root,'packages'),{recursive:true}).sort()){
    if(file.startsWith("ownclass-plugins/")||file.startsWith("ownclass-web-sdk/"))continue
    if(!/^(ownclass-[^/]+|authority-store|workspace-shell)\//.test(file)||/(^|\/)(node_modules|tests|dist)\//.test(file)||!/(?:\.[cm]?[jt]sx?|\/package\.json)$/.test(file))continue
    const src=readFileSync(join(root,'packages',file),'utf8')
    if(!file.endsWith('.json'))scanned++
    if(/['"][^'"\n]*(?:@learning-kernel\/|kernel-core|ownclass-plugins|ownclass-web-sdk|@ownclass\/(?:plugins|web-sdk|authority-store-legacy))/.test(src))return result('LEGACY')
    const layer=file.match(/^ownclass-l([0-4])\//)?.[1]
    if(layer && layer<="2" && /["\x27][^"\x27\n]*workspace-shell/.test(src))return result("REVERSE")
    if(layer)for(const [,target] of src.matchAll(/['"][^'"\n]*?(?:@ownclass\/l|ownclass-l)([0-4])/g))
      if(target>layer)return result('REVERSE')
  }
  return result(scanned?'':'EMPTY')
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const r=scan(process.argv[2]??process.cwd())
  console.log(JSON.stringify(r))
  if(r.reason)process.exitCode=1
}
