import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { request } from 'node:http';

// Test keys and all four databases remain in a new disposable directory.
const dir = mkdtempSync(join(tmpdir(), 'ownclass-production-qa-'));
const gitOpenSsl = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/mingw64/bin/openssl.exe');
const openssl = existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl';
const key = join(dir, 'localhost.key');
const cert = join(dir, 'localhost.crt');
execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
Object.assign(process.env, { NODE_ENV: 'production', OWNCLASS_SECRET_KEY: randomBytes(32).toString('hex'), OWNCLASS_DATA_DIR: dir, HOST: '127.0.0.1', PORT: '15175', PUBLIC_URL: 'https://localhost:15174' });
await import('../apps/server/dist/start.js');
createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
  const upstream = request({ hostname: '127.0.0.1', port: 15175, path: req.url, method: req.method, headers: { ...req.headers, 'x-forwarded-proto': 'https' } }, response => {
    res.writeHead(response.statusCode ?? 502, response.headers);
    response.pipe(res);
  });
  upstream.on('error', () => { res.writeHead(502); res.end('Test upstream unavailable'); });
  req.pipe(upstream);
}).listen(15174, '127.0.0.1', () => process.stdout.write('Isolated production HTTPS preview: https://localhost:15174\n'));
