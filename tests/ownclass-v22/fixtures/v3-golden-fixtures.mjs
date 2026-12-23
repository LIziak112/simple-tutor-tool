import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE_PATH = path.join(THIS_DIR, 'v3-golden-bundle.json');

let cachedBundle = null;

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function loadGoldenBundle() {
  if (!cachedBundle) {
    cachedBundle = JSON.parse(fs.readFileSync(BUNDLE_PATH, 'utf8'));
    assert.equal(cachedBundle.schemaVersion, 1, 'Unsupported v3-golden-bundle schemaVersion');
  }
  return cachedBundle;
}

export function checkpointAndCleanSqliteDir(dirPath) {
  if (!fs.existsSync(dirPath)) return;
  for (const name of fs.readdirSync(dirPath)) {
    if (!name.endsWith('.db')) continue;
    const dbFile = path.join(dirPath, name);
    const db = new DatabaseSync(dbFile);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
  }
  for (const name of fs.readdirSync(dirPath)) {
    if (name.endsWith('.db-wal') || name.endsWith('.db-shm')) {
      fs.rmSync(path.join(dirPath, name), { force: true });
    }
  }
}

function materializeScenario(scenarioKey, targetDir) {
  const bundle = loadGoldenBundle();
  const sc = bundle.scenarios?.[scenarioKey];
  assert.ok(sc, `Missing V3 golden scenario: ${scenarioKey}`);

  const gzBytes = Buffer.from(sc.payloadGzipBase64, 'base64');
  assert.equal(
    sha256Hex(gzBytes),
    sc.payloadSha256,
    `Golden fixture payload SHA-256 mismatch for ${scenarioKey}`,
  );

  const decoded = JSON.parse(gunzipSync(gzBytes).toString('utf8'));
  fs.mkdirSync(targetDir, { recursive: true });

  for (const [relPath, entry] of Object.entries(decoded.files)) {
    const outPath = path.join(targetDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const bytes = Buffer.from(entry.base64, 'base64');
    assert.equal(
      sha256Hex(bytes),
      entry.sha256,
      `Golden file SHA-256 mismatch for ${scenarioKey}:${relPath}`,
    );
    fs.writeFileSync(outPath, bytes);
    if (relPath === 'secret.key' || typeof entry.mode === 'number') {
      fs.chmodSync(outPath, relPath === 'secret.key' ? 0o600 : entry.mode);
    }
  }

  return structuredClone(decoded.meta);
}

export function materializeTierAGoldenV3Fixture(sourceDir) {
  return materializeScenario('tierA', sourceDir);
}

export function materializeG7MinimalV3Fixture(sourceDir) {
  return materializeScenario('g7Minimal', sourceDir);
}

export function materializeG8AcceptanceV3Fixture(sourceDir) {
  const meta = materializeScenario('g8Acceptance', sourceDir);
  return {
    stuLink: meta.stuLink,
    runRow: meta.runRow,
    voiceBytes: Buffer.from(meta.voiceBase64, 'base64'),
  };
}
