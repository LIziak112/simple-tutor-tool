import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { authorityStorePathForDatabase } from '../../apps/server/dist/multikernel-coordinator.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

function parseWorkflowJobSteps(workflowYaml, jobName) {
  const lines = workflowYaml.split(/\r?\n/);
  let inJobs = false;
  let inTargetJob = false;
  let inSteps = false;
  const steps = [];
  let currentStep = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;

    if (indent === 0) {
      inJobs = trimmed === 'jobs:';
      inTargetJob = false;
      inSteps = false;
      continue;
    }
    if (!inJobs) continue;

    if (indent === 2) {
      if (inSteps) break;
      inTargetJob = trimmed === `${jobName}:`;
      inSteps = false;
      continue;
    }
    if (!inTargetJob) continue;

    if (indent === 4) {
      if (inSteps) break;
      inSteps = trimmed === 'steps:';
      continue;
    }
    if (!inSteps) continue;

    if (indent === 6 && line.startsWith('      - ')) {
      currentStep = [line.slice(8)];
      steps.push(currentStep);
    } else if (indent > 6 && currentStep) {
      currentStep.push(line.slice(8));
    }
  }

  return steps.map((stepLines) => stepLines.join('\n'));
}

const checkDatabase = String.raw`
  import assert from 'node:assert/strict';
  import { realpathSync } from 'node:fs';
  import { createRequire } from 'node:module';
  import { resolve } from 'node:path';
  import { DatabaseSync } from 'node:sqlite';

  const require = createRequire(resolve('packages/kernel-runtime/package.json'));
  const expected = realpathSync('packages/better-sqlite3/lib/index.js');
  assert.equal(require.resolve('better-sqlite3'), expected);
  const Database = require('better-sqlite3');
  const [operation, path] = process.argv.slice(1);
  const reading = operation === 'read';
  const db = new Database(path, { readonly: reading, fileMustExist: reading });
  try {
    assert.ok(db._raw instanceof DatabaseSync, 'workspace adapter must use node:sqlite');
    if (!reading) {
      db.exec('CREATE TABLE smoke (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      const inserted = db.prepare('INSERT INTO smoke VALUES (?, ?)').run(1, 'workspace');
      assert.equal(inserted.changes, 1);
    }
    assert.deepEqual(db.prepare('SELECT id, value FROM smoke').get(), { id: 1, value: 'workspace' });
  } finally {
    db.close();
  }
  console.log(operation, 'pid=' + process.pid, expected, 'engine=node:sqlite/DatabaseSync');
`;

test('226-SQLITE: workspace adapter writes, closes, and reopens the same file in a new process', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ownclass-sqlite-smoke-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'smoke.sqlite');
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.OWNCLASS_SQLITE_ADDON;

  for (const operation of ['write', 'read']) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', checkDatabase, operation, path], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    t.diagnostic(result.stdout.trim());
    assert.equal(readFileSync(path).toString('ascii', 0, 16), 'SQLite format 3\0');
  }
});

test('PR-10 Redline 3 runtime proof: createOwnClassV3Server maintains exactly 1 open connection to authority.db', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ownclass-authority-single-conn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'ownclass.db');
  const authorityDbPath = authorityStorePathForDatabase(databasePath);

  const server = createOwnClassV3Server({
    databasePath,
    blobDir: join(dir, 'blobs'),
    backupDir: join(dir, 'backups'),
    adminPrincipalIds: ['teacher_admin'],
  });
  try {
    assert.equal(server.authorityStore.dbPath, authorityDbPath);
    assert.equal(
      Database.countOpenConnections(authorityDbPath),
      1,
      'createOwnClassV3Server must hold exactly 1 open SQLite connection to authority.db',
    );
  } finally {
    server.close();
  }
  assert.equal(
    Database.countOpenConnections(authorityDbPath),
    0,
    'closing V3 server must release the single authority.db connection',
  );
});

test('CI cold-build gate: kernel-phase0-gates.yml runs npm run build before sqlite-workspace-smoke.test.mjs in gates-and-unit', () => {
  const workflowYaml = readFileSync(join(root, '.github/workflows/kernel-phase0-gates.yml'), 'utf8');
  const steps = parseWorkflowJobSteps(workflowYaml, 'gates-and-unit');
  assert.ok(steps.length > 0, 'gates-and-unit job must define steps');

  const buildStepIndex = steps.findIndex((step) =>
    /(?:^|\n)run:\s*npm run build(?:\s*#.*)?(?:\n|$)/.test(step),
  );
  const smokeStepIndex = steps.findIndex((step) =>
    /(?:^|\n)run:[^\n]*tests\/gates\/sqlite-workspace-smoke\.test\.mjs(?:\s|$)/.test(step),
  );

  assert.notEqual(buildStepIndex, -1, 'gates-and-unit must include a `run: npm run build` step');
  assert.notEqual(
    smokeStepIndex,
    -1,
    'gates-and-unit must include a step running tests/gates/sqlite-workspace-smoke.test.mjs',
  );
  assert.ok(
    buildStepIndex < smokeStepIndex,
    `expected npm run build (step ${buildStepIndex}) to run before sqlite-workspace-smoke.test.mjs (step ${smokeStepIndex})`,
  );
});
