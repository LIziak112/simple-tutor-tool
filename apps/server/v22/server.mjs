import {transport} from '../../../packages/ownclass-l4/session.mjs'
import {replay} from './replay.mjs'
import {createServer} from 'node:http'
import {randomBytes,scrypt,timingSafeEqual} from 'node:crypto'
import {promisify} from 'node:util'
import {once} from 'node:events'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {openStores} from '../../../packages/authority-store/v22/storage.mjs'
import {install} from '../../../packages/ownclass-l2/kernel.mjs'
import {connect} from '../../../packages/ownclass-l3/flow.mjs'
const derive=promisify(scrypt)
const token=()=>randomBytes(32).toString('hex')
const check=x=>{if(!x)throw Error('denied')}
const valid=x=>typeof x==='string'&&/^[\w-]{1,96}$/.test(x)
async function hash(secret,encoded){
 check(typeof secret==='string'&&secret.length>=6&&secret.length<=512)
 const salt=encoded?.split(':')[0]??token()
 return salt+':'+(await derive(secret,salt,32)).toString('hex')
}
async function verify(secret,encoded){
 const result=await hash(secret,encoded)
 return encoded&&timingSafeEqual(Buffer.from(encoded),Buffer.from(result))
}
function recover(dir){
 const stores=openStores(dir),db=stores.workspace
 try{
 install(db)
 connect(db)
 db.exec(`CREATE TABLE IF NOT EXISTS principals(id TEXT PRIMARY KEY, password TEXT NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS memberships(id TEXT REFERENCES principals(id),space TEXT,role TEXT,credential TEXT,PRIMARY KEY(id,space)) STRICT;
 CREATE TABLE IF NOT EXISTS private_files(key TEXT PRIMARY KEY,id TEXT,space TEXT,content TEXT) STRICT;
 CREATE TABLE IF NOT EXISTS staging_proposals_v22(key TEXT PRIMARY KEY,id TEXT,space TEXT,run TEXT,suggestion TEXT) STRICT;`)
 replay(stores)
 return {stores,db,core:connect(db)}
 }catch(e){stores.close();throw e}
}
export function restoreWithAuthority(dir){recover(dir).stores.close()}
export async function listen(dir,{port=0,trustProxy=process.env.TRUST_PROXY==='true'}={}){
 const {stores,db,core}=recover(dir),sessions=new Map()
 const get=(sql,...args)=>db.prepare(sql).get(...args)
 const run=(sql,...args)=>db.prepare(sql).run(...args)
 async function provision(id,space,role,password,credential){
  check(valid(id)&&valid(space)&&['teacher','student'].includes(role)&&password!==credential)
  const principal=get('SELECT password FROM principals WHERE id=?',id)
  const digest=principal?.password??await hash(password)
  check(await verify(password,digest))
  const local=await hash(credential)
  db.exec('BEGIN IMMEDIATE')
  try{
   run('INSERT OR IGNORE INTO principals VALUES(?,?)',id,digest)
   check(get('SELECT password FROM principals WHERE id=?',id).password===digest)
   run('INSERT INTO memberships VALUES(?,?,?,?)',id,space,role,local)
   db.exec('COMMIT')
  }catch(e){db.exec('ROLLBACK');throw e}
 }
 let ready=Promise.resolve()
 const server=createServer(async(req,res)=>{
  const deny=(code=403)=>{res.writeHead(code);res.end()}
  const reply=obj=>res.end(JSON.stringify(obj))
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Type','application/json')
  try{
   await ready
   check(req.method==='POST')
   const {tls,name,attrs}=transport(req,trustProxy)
   const chunks=[]
   let size=0
   for await(const b of req){size+=b.length;check(size<=1048576);chunks.push(b)}
   const body=JSON.parse(Buffer.concat(chunks))
   check(body&&Object.getPrototypeOf(body)===Object.prototype)
   const only=(...fields)=>check(Object.keys(body).every(k=>fields.includes(k)))
   const {space,id,password,credential,key,text,q,run:rid}=body
   if(req.url==='/session'){
    only('space','id','password','credential')
    check(valid(space)&&valid(id))
    const member=get('SELECT * FROM principals JOIN memberships USING(id) WHERE id=? AND space=?',id,space)
    const globalOK=await verify(password,member?.password)
    const localOK=await verify(credential,member?.credential)
    check(globalOK&&localOK)
    const sid=token()
    for(const [k,v] of sessions)if(v.until<=Date.now())sessions.delete(k)
    sessions.set(sid,{actor:{id,space,role:member.role},tls,until:Date.now()+3600000})
    res.setHeader('Set-Cookie',name+'='+sid+attrs+'; Max-Age=3600')
    return reply({space,id})
   }
   const cookies=(req.headers.cookie??'').split(/;\s*/).filter(x=>x.startsWith(name+'='))
   const sid=cookies.length===1&&cookies[0].slice(name.length+1)
   const session=sessions.get(sid)
   if(!session||session.tls!==tls||session.until<=Date.now())return deny(401)
   const a=session.actor
   switch(req.url){
    case '/logout':
     sessions.delete(sid);res.setHeader('Set-Cookie',name+'='+attrs+'; Max-Age=0');return reply({})
    case '/save':{
     only('text');check(typeof text==='string')
     const key=token()
     stores.put(a.id,key,text)
     run('INSERT INTO private_files VALUES(?,?,?,?)',key,a.id,a.space,null)
     return reply({key})
    }
    case '/artifacts_principal':{
     only('key');check(typeof key==='string'&&/^[a-f0-9]{64}$/.test(key))
     const row=get('SELECT content AS text FROM private_files WHERE key=? AND id=? AND space=?',key,a.id,a.space)
     check(row);return reply({text:row.text??stores.get(a.id,{actor:a.id,key}).toString()})
    }
    case '/mcp':only('q');return reply(core.search(a,q))
    case '/view':only('run');return reply(core.view(a,rid))
    case '/write':only('run','nonce','command');return reply(core.write(a,rid,body.nonce,body.command))
    case '/ai':{
     only('run','suggestion')
     check(typeof body.suggestion==='string')
     const context=core.view(a,rid)
     const key=token()
     run('INSERT INTO staging_proposals_v22 VALUES(?,?,?,?,?)',key,a.id,a.space,rid,body.suggestion)
     return reply({key,context})
    }
    case '/scores':case '/zip':{
     only('entity')
     const zip=req.url==='/zip'
     if(zip)res.setHeader('Content-Type','application/zip')
     return await core.output(a,body.entity,zip?'zip':'api')(b=>res.end(b))
    }
    default:return deny(404)
   }
  }catch{deny()}
 })
 server.listen(port,'127.0.0.1')
 await once(server,'listening')
 return {url:`http://127.0.0.1:${server.address().port}`,
  enroll(...args){ready=ready.then(()=>provision(...args));return ready},
  async close(){await new Promise(done=>server.close(done));sessions.clear();stores.close()}}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 const svc=await listen(resolve(process.argv[2]),{port:Number(process.env.PORT??8080)})
 console.log(svc.url)
}
