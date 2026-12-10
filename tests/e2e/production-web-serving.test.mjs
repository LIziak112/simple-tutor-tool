import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

test('production server serves built web and deep links, streams large static assets, and never serves HTML or cacheable 404s for missing API/assets or private files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-web-serving-'));
  const root = path.join(dir, 'web');fs.mkdirSync(path.join(root, 'assets'),{recursive:true});
  fs.writeFileSync(path.join(root,'index.html'), '<!doctype html><title>production-shell</title>');
  fs.writeFileSync(path.join(root,'assets','test.js'),'export const ready = true;');
  const fontBytes = crypto.randomBytes(128 * 1024);
  fs.writeFileSync(path.join(root,'assets','math.woff2'), fontBytes);
  fs.writeFileSync(path.join(dir,'secret.key'),'private-file');
  const server=createOwnClassV3Server({databasePath:path.join(dir,'ownclass.db'),blobDir:path.join(dir,'blobs'),backupDir:path.join(dir,'backups'),webRoot:root});
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  for(const url of ['/','/s/assignments/123','/t/data']){
    const r=await server.app.request('http://localhost'+url,{headers:{Accept:'text/html'}});
    assert.equal(r.status,200,url);assert.match(await r.text(),/production-shell/);assert.match(r.headers.get('cache-control'),/no-cache/);
  }
  const js=await server.app.request('http://localhost/assets/test.js');assert.equal(js.status,200);assert.match(js.headers.get('content-type'),/javascript/);
  const font=await server.app.request('http://localhost/assets/math.woff2');
  assert.equal(font.status,200);assert.equal(font.headers.get('content-type'),'font/woff2');assert.equal(font.headers.get('content-length'),String(fontBytes.length));
  assert.deepEqual(Buffer.from(await font.arrayBuffer()),fontBytes);
  for(const url of ['/api/missing','/assets/missing.js','/secret.key','/%2e%2e%2fsecret.key','/assets/%2e%2e%2f%2e%2e%2fsecret.key']){
    const r=await server.app.request('http://localhost'+url,{headers:{Accept:'text/html'}});assert.equal(r.status,404,url);assert.doesNotMatch(await r.text(),/private-file|production-shell/);
    if (!url.startsWith('/api/')) assert.equal(r.headers.get('cache-control'), 'no-store', url);
  }
  assert.equal((await server.app.request('http://localhost/api/public/health')).status,200);
});

test('startup refuses a legacy tutor.db directory instead of silently creating an empty v3 database', { timeout: 10000 }, async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ownclass-legacy-start-'));
  fs.writeFileSync(path.join(dir,'tutor.db'),'synthetic legacy sentinel');
  const child=spawn(process.execPath,['apps/server/dist/start.js'],{env:{...process.env,OWNCLASS_DATA_DIR:dir,PORT:'0'},stdio:['ignore','pipe','pipe']});
  let error='';child.stderr.on('data',chunk=>{error+=chunk;});
  const exit=once(child,'exit');
  try {
    const listening = new Promise(resolve => child.stdout.on('data', chunk => { if (chunk.toString().includes('listening on')) resolve(['accepted traffic']); }));
    const result = await Promise.race([exit, listening, new Promise(resolve => { const timer = setTimeout(() => resolve(['startup timeout']), 5000); timer.unref(); })]);
    assert.notEqual(result[0], 'accepted traffic', 'legacy data must be refused before serving');
    assert.notEqual(result[0], 'startup timeout');
    assert.notEqual(result[0], 0);
    assert.match(error,/migrat/i);assert.equal(fs.existsSync(path.join(dir,'ownclass.db')),false);
    assert.equal(fs.readFileSync(path.join(dir,'tutor.db'),'utf8'),'synthetic legacy sentinel');
  } finally {if(child.exitCode===null) child.kill();await exit;fs.rmSync(dir,{recursive:true,force:true});}
});

test('production startup rejects a missing encryption key before opening any database', { timeout: 10000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-missing-secret-'));
  const child = spawn(process.execPath, ['apps/server/dist/start.js'], { env: { ...process.env, NODE_ENV: 'production', OWNCLASS_SECRET_KEY: '', OWNCLASS_DATA_DIR: dir, HOST: '127.0.0.1', PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  const exit = once(child, 'exit');
  try {
    const result = await Promise.race([exit, new Promise(resolve => { const timer = setTimeout(() => resolve(['still running']), 3000); timer.unref(); })]);
    assert.notEqual(result[0], 'still running', 'missing production key must fail before accepting traffic');
    assert.notEqual(result[0], 0);
    assert.match(error, /OWNCLASS_SECRET_KEY/);
    assert.equal(fs.existsSync(path.join(dir, 'ownclass.db')), false);
  } finally { if (child.exitCode === null) child.kill(); await exit; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('production entrypoint serves the build and releases the DB lock on graceful shutdown', { timeout: 20000 }, async () => {
  assert.ok(fs.existsSync(new URL('../../apps/web/dist/index.html', import.meta.url)), 'Build the production fixture with npm run build --workspace web');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ownclass-production-start-'));
  // IPC emits the same signal event on Windows, whose kill(SIGTERM) otherwise force-kills.
  const child=spawn(process.execPath,['--input-type=module','-e',"process.on('message',()=>process.emit('SIGTERM'));await import('./apps/server/dist/start.js');"],{cwd:process.cwd(),env:{...process.env,NODE_ENV:'production',OWNCLASS_SECRET_KEY:'synthetic-production-key-32-characters-only',HOST:'127.0.0.1',PORT:'0',OWNCLASS_DATA_DIR:dir},stdio:['ignore','pipe','pipe','ipc']});
  const exit=once(child,'exit');
  try {
    const url=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('startup timed out')),10000);
      child.stdout.on('data',chunk=>{const match=chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/);if(match){clearTimeout(timer);resolve(match[0]);}});
      child.once('exit',code=>{clearTimeout(timer);reject(new Error('early exit '+code));});
      child.once('error',reject);
    });
    const res=await fetch(url+'/s/login',{headers:{Accept:'text/html'}});
    assert.equal(res.status,200);assert.match(await res.text(),/OwnClass/);
    child.send('shutdown');
    const code=await Promise.race([exit,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('shutdown timed out')),5000);timer.unref();})]);
    assert.equal(code[0],0);assert.equal(fs.existsSync(path.join(dir,'ownclass.db.lock')),false);
  } finally { if(child.exitCode===null) child.kill(); await exit; fs.rmSync(dir,{recursive:true,force:true}); }
});
