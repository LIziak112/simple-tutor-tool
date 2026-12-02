import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { request } from 'node:http';

// This launcher never mounts the checkout's data directory or any deployment files.
const dir = mkdtempSync(join(tmpdir(), 'ownclass-container-qa-'));
const suffix = randomBytes(6).toString('hex');
const container = `ownclass-qa-${suffix}`;
const volume = `ownclass-qa-data-${suffix}`;
const gitOpenSsl = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/mingw64/bin/openssl.exe');
const openssl = existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl';
const key = join(dir, 'localhost.key');
const cert = join(dir, 'localhost.crt');
execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
const docker = (args, options = {}) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000, ...options });
const imageId = docker(['image', 'inspect', 'ownclass-v3-qa:local', '--format', '{{.Id}}']).trim();
const runtime = { container, volume, imageId, url: 'https://localhost:15176', backend: 'http://127.0.0.1:15177' };
docker(['run', '--detach', '--name', container, '--label', 'ownclass.qa=disposable', '--publish', '127.0.0.1:15177:8787', '--mount', `type=volume,source=${volume},target=/app/data`, '--env', 'OWNCLASS_SECRET_KEY', '--env', 'PUBLIC_URL=https://localhost:15176', 'ownclass-v3-qa:local'], { env: { ...process.env, OWNCLASS_SECRET_KEY: randomBytes(32).toString('hex') } });
mkdirSync('reports/portal-retest/container', { recursive: true });
writeFileSync('reports/portal-retest/container/runtime.json', JSON.stringify(runtime, null, 2) + '\n');
let proxy;
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  proxy?.close();
  try { docker(['stop', '--time', '20', container]); }
  catch (error) { process.stderr.write(String(error) + '\n'); process.exitCode = 1; }
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    const running = docker(['inspect', '--format', '{{.State.Running}}', container]).trim();
    if (running !== 'true') throw new Error('Isolated container exited during startup.');
    try {
      const health = await fetch(runtime.backend + '/api/public/health', { signal: AbortSignal.timeout(1000) });
      if (health.ok) { ready = true; break; }
    } catch { /* Container is not listening yet. */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!ready) throw new Error('Isolated container health deadline exceeded.');
  proxy = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const upstream = request({ hostname: '127.0.0.1', port: 15177, path: req.url, method: req.method, headers: { ...req.headers, 'x-forwarded-proto': 'https' } }, response => {
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('Test container unavailable'); });
    req.pipe(upstream);
  });
  proxy.listen(15176, '127.0.0.1', () => process.stdout.write(`Isolated Linux container ready: ${runtime.url}\nContainer: ${container}\nVolume: ${volume}\n`));
} catch (error) {
  process.stderr.write(docker(['logs', container]));
  stop();
  throw error;
}
