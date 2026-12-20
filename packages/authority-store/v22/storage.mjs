import SQLite from 'better-sqlite3'
import {DatabaseSync} from 'node:sqlite'
import {rmSync,mkdirSync,realpathSync,lstatSync,openSync,closeSync,readFileSync,writeFileSync,constants} from 'node:fs'
import {join,resolve} from 'node:path'

function fail(code){throw Object.assign(new Error(code),{code})}
function segment(s){
  if(typeof s!=='string'||!/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,199}$/.test(s))fail('INVALID_PATH')
  return s
}
function decode(r){
  const kind=r.scope_kind
  switch(kind){
    case 'run':return {kind,runId:segment(r.run_id)}
    case 'subject':
      if(!Number.isSafeInteger(r.erased_through_seq)||r.erased_through_seq<0)fail('INVALID_SCOPE')
      return {kind,learnerOpaqueId:segment(r.learner_opaque_id),erasedThroughSeq:r.erased_through_seq}
    case 'entity':return {kind,entityId:segment(r.entity_id)}
    case 'space':return {kind,spaceId:segment(r.space_id)}
    default:fail('INVALID_SCOPE')
  }
}
function list(db){
  return db.prepare('SELECT * FROM erasure_ledger ORDER BY erasure_seq').all().map(r=>({
    erasureSeq:r.erasure_seq,namespaceId:r.namespace_id,eraseOpId:r.erase_op_id,
    scope:decode(r),requiredParticipants:JSON.parse(r.required_participants_json),acceptedAtMs:r.accepted_at_ms
  }))
}
export function inspectLegacy(path){
  const db=new DatabaseSync(path,{readOnly:true})
  try{return list(db)}finally{db.close()}
}
export function openStores(path){
  mkdirSync(path,{recursive:true,mode:0o700})
  const root=realpathSync(path)
  if(root!==resolve(path))fail('INVALID_PATH')
  function folder(...parts){
    let dir=root
    for(const part of parts){
      dir=join(dir,segment(part))
      try{mkdirSync(dir,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
      if(!lstatSync(dir).isDirectory())fail('INVALID_PATH')
    }
    return dir
  }
  function file(actor,key){
    segment(key)
    return join(actor===null?folder('media_public'):folder('artifacts_principal',actor),key)
  }
  function safe(name){
    const f=join(root,name)
    const st=lstatSync(f,{throwIfNoEntry:false})
    if(st&&(!st.isFile()||st.nlink!==1))fail('INVALID_PATH')
    return f
  }
  folder('media_public');folder('artifacts_principal')
  let authority,workspace
  function close(){try{workspace?.close()}finally{authority?.close()}}
  try{
    const path=safe('authority.db')
    if(lstatSync(path,{throwIfNoEntry:false})?.size){
      const probe=new DatabaseSync(path,{readOnly:true})
      try{if(probe.prepare('PRAGMA application_id').get().application_id!==22001)fail('LEGACY_READ_ONLY')}
      finally{probe.close()}
    }
    authority=SQLite.openManagedDatabase(path,'authority_full')
    authority.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS erasure_ledger(
        erasure_seq INTEGER PRIMARY KEY AUTOINCREMENT, erase_op_id TEXT UNIQUE NOT NULL,
        namespace_id TEXT NOT NULL,scope_kind TEXT NOT NULL CHECK(scope_kind IN ('run','subject','space','entity')),
        run_id TEXT, learner_opaque_id TEXT, erased_through_seq INTEGER, entity_id TEXT,space_id TEXT,
        required_participants_json TEXT NOT NULL, accepted_at_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS alias_history(ns TEXT,old_id TEXT,current_id TEXT,PRIMARY KEY(ns,old_id)) STRICT;
      PRAGMA application_id=22001; COMMIT;`)
    workspace=SQLite.openManagedDatabase(safe('workspace.db'),'normal')
    workspace.exec(`CREATE TABLE IF NOT EXISTS _erasure_gate(id INTEGER PRIMARY KEY CHECK(id=1),opened INTEGER NOT NULL CHECK(opened IN(0,1)));
      INSERT OR IGNORE INTO _erasure_gate(id,opened) VALUES(1,0);`)
    if(!workspace.prepare("pragma table_info(_erasure_gate)").all().some(c=>c.name==='active_erase_op_id'))
      workspace.exec("ALTER TABLE _erasure_gate ADD COLUMN active_erase_op_id TEXT CHECK(length(active_erase_op_id)>0)")
    const gateOpen=()=>workspace.prepare('SELECT (opened OR active_erase_op_id IS NOT NULL) AS opened FROM _erasure_gate WHERE id=1').get()?.opened===1
    if(gateOpen())fail('GATE_OPEN')
    return {workspace,authority,gateOpen,close,
      store:{
        listAllErasures:()=>list(authority),
        bindAlias(ns,oldId,currentId){
          authority.prepare('INSERT INTO alias_history VALUES(?,?,?)').run(segment(ns),segment(oldId),segment(currentId))
        },
        unlink(id,key){rmSync(file(segment(id),key),{force:true})},
        purgePool(id){rmSync(folder('artifacts_principal',id),{recursive:true})},
        append({namespaceId,eraseOpId,scope,participants=[]}){
          const {kind,runId,learnerOpaqueId,erasedThroughSeq,entityId,spaceId}=scope
          decode({scope_kind:kind,run_id:runId,learner_opaque_id:learnerOpaqueId,erased_through_seq:erasedThroughSeq,entity_id:entityId,space_id:spaceId})
          return authority.prepare(`INSERT INTO erasure_ledger(erase_op_id,namespace_id,scope_kind,run_id,learner_opaque_id,erased_through_seq,entity_id,space_id,required_participants_json,accepted_at_ms)
            VALUES(?,?,?,?,?,?,?,?,?,?)`).run(segment(eraseOpId),segment(namespaceId),kind,kind==='run'?runId:null,kind==='subject'?learnerOpaqueId:null,kind==='subject'?erasedThroughSeq:null,kind==='entity'?entityId:null,kind==='space'?spaceId:null,JSON.stringify([...new Set(participants)].sort()),Date.now()).lastInsertRowid
        }
      },
      put(actor,key,data){
        writeFileSync(file(actor,key),data,{flag:'wx',mode:0o600})
        return Object.freeze({actor,key})
      },
      get(actor,ref){
        if(actor!==ref.actor)fail('POOL_MISMATCH')
        const name=file(actor,ref.key)
        const st=lstatSync(name)
        if(!st.isFile()||st.nlink!==1)fail('INVALID_PATH')
        const fd=openSync(name,constants.O_RDONLY|constants.O_NOFOLLOW)
        try{return readFileSync(fd)}finally{closeSync(fd)}
      }
    }
  }catch(e){close();throw e}
}
