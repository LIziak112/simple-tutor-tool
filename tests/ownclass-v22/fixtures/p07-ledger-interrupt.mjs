import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import { recover } from '../../../apps/server/v22/server.mjs';
import { owner } from './p07-ledger-room.mjs';

const [dir, stage] = process.argv.slice(2);
assert.match(dir, /[/\\]oc-p05-[^/\\]+[/\\]active$/);
assert.ok(['before', 'after'].includes(stage));
const { core } = recover(dir);
if (stage === 'before') {
  core.onTxCommit(({ runId, events }) => {
    assert.equal(runId, 'interrupted');
    assert.ok(events.includes('Govern.RunReleased'));
    process.exit(71);
  });
} else {
  core.pause(true);
}
const ack = core.write(owner, 'interrupted', 'release', { type: 'publish' });
assert.equal(stage, 'after');
assert.equal(ack.phase, 'RELEASED');
writeSync(1, JSON.stringify(ack));
process.exit(72);
