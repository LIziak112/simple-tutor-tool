import { computeLegacyOwnerKeyHash } from '../../../packages/authority-store/v22/storage.mjs';
import { transaction } from '../../../packages/ownclass-l1/assets.mjs';

export function replay({ authority, workspace: db, store, legacyReadOnly = false }) {
  const rows = (q, ...args) => db.prepare(q).all(...args);
  const run = (q, ...args) => db.prepare(q).run(...args);
  const hasTable = (name) =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));

  db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS replayed(op TEXT PRIMARY KEY) STRICT;`);

  const executeReplay = () => {
    const ledger = store.listAllErasures();
    const memoTombstones = typeof store.listLegacyMemoTombstones === 'function' ? store.listLegacyMemoTombstones() : [];
    transaction(db, () => {
      if (ledger.length && rows("select 1 from causal_events where event_id like 'run:%' limit 1").length) {
        throw new Error('LEGACY_LINKS_REQUIRE_MIGRATION');
      }
      db.exec(`CREATE TABLE IF NOT EXISTS erased_mark_edges(
        seq INTEGER PRIMARY KEY REFERENCES causal_events(seq),
        attempt INTEGER REFERENCES causal_events(seq) CHECK(attempt<seq),
        slot INTEGER NOT NULL,
        epoch INTEGER NOT NULL,
        human INTEGER NOT NULL CHECK(human IN (0,1))
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS edge_keep BEFORE DELETE ON erased_mark_edges BEGIN SELECT RAISE(ABORT,'IMMUTABLE');END;
      CREATE TRIGGER IF NOT EXISTS edge_freeze BEFORE UPDATE ON erased_mark_edges BEGIN SELECT RAISE(ABORT,'IMMUTABLE');END;
      CREATE TRIGGER IF NOT EXISTS edge_once BEFORE INSERT ON erased_mark_edges
        WHEN EXISTS(SELECT 1 FROM erased_mark_edges WHERE seq=NEW.seq) BEGIN SELECT RAISE(ABORT,'IMMUTABLE');END;`);

      function wipeRun(id) {
        const runRow = db.prepare('SELECT space, student FROM oc_runs WHERE id=?').get(id);
        run(
          `INSERT OR IGNORE INTO erased_mark_edges(seq,attempt,slot,epoch,human)
           SELECT seq,attempt,slot,epoch,human FROM oc_marks WHERE run=?`,
          id,
        );
        if (hasTable('learner_calibrations')) {
          run('DELETE FROM learner_calibrations WHERE target_event_seq IN (SELECT seq FROM event_links WHERE run=?)', id);
        }
        if (hasTable('entity_facets')) {
          if (runRow) {
            run(
              "UPDATE entity_facets SET target_version = target_version + 1, status = 'pending', facet_json = '{}' WHERE space_id=? AND principal_id=?",
              runRow.space,
              runRow.student,
            );
          }
          run(
            "UPDATE entity_facets SET target_version = target_version + 1, status = 'pending', facet_json = '{}' WHERE instr(facet_json, ?) > 0",
            `"runId":${JSON.stringify(id)}`,
          );
        }
        run('UPDATE causal_events SET payload=NULL WHERE seq IN (SELECT seq FROM event_links WHERE run=?)', id);
        for (const t of ['event_links', 'oc_deps', 'oc_pages', 'oc_marks', 'staging_proposals_v22', 'participant_draft_meta']) {
          if (hasTable(t)) run(`DELETE FROM ${t} WHERE run=?`, id);
        }
        for (const t of ['pending_release_keys', 'slot_self_reviews', 'slot_reflections', 'run_lineage', 'cognitive_records_v22']) {
          if (hasTable(t)) run(`DELETE FROM ${t} WHERE run_id=?`, id);
        }
        run("DELETE FROM oc_commands WHERE json_extract(k,'$[3]')=?", id);
        run('DELETE FROM run_order WHERE rid=?', id);
        run('DELETE FROM oc_runs WHERE id=?', id);
      }

      function resolveSubjectAliases(ns, learnerOpaqueId) {
        const matched = new Set([learnerOpaqueId]);
        const targetSpaces = new Set([ns]);
        const hasAliasTable = Boolean(
          authority.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='alias_history'").get(),
        );
        const hasAuthTombstoneIdx = Boolean(
          authority.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tombstone_key_index'").get(),
        );
        const hasWsTombstoneIdx = hasTable('tombstone_key_index');
        let grew = true;
        while (grew) {
          grew = false;
          for (const candidate of [...matched]) {
            if (!candidate.includes('\0') && !ns.includes('\0')) {
              const keyHash = computeLegacyOwnerKeyHash(ns, candidate);
              if (hasAuthTombstoneIdx) {
                for (const r of authority
                  .prepare('SELECT principal_id FROM tombstone_key_index WHERE ns=? AND key_hash=?')
                  .all(ns, keyHash)) {
                  if (!matched.has(r.principal_id)) {
                    matched.add(r.principal_id);
                    targetSpaces.add(`personal_${r.principal_id}`);
                    grew = true;
                  }
                }
              }
              if (hasWsTombstoneIdx) {
                for (const r of rows('SELECT principal_id FROM tombstone_key_index WHERE ns=? AND key_hash=?', ns, keyHash)) {
                  if (!matched.has(r.principal_id)) {
                    matched.add(r.principal_id);
                    targetSpaces.add(`personal_${r.principal_id}`);
                    grew = true;
                  }
                }
              }
            }
            if (hasAliasTable) {
              for (const r of authority
                .prepare(
                  `WITH RECURSIVE ids(id) AS (
                    SELECT ?
                    UNION SELECT current_id FROM alias_history JOIN ids ON old_id=id WHERE ns=?
                    UNION SELECT old_id FROM alias_history JOIN ids ON current_id=id WHERE ns=?
                  ) SELECT id FROM ids`,
                )
                .all(candidate, ns, ns)) {
                if (!matched.has(r.id)) {
                  matched.add(r.id);
                  targetSpaces.add(`personal_${r.id}`);
                  grew = true;
                }
              }
            }
          }
        }
        return { aliases: [...matched], spaces: [...targetSpaces] };
      }

      for (const mt of memoTombstones) {
        if (mt.memo_id && hasTable('entities')) {
          if (mt.namespace_id) {
            run('DELETE FROM entities WHERE space_id=? AND id=?', mt.namespace_id, mt.memo_id);
            run('DELETE FROM entity_revisions WHERE space_id=? AND id=?', mt.namespace_id, mt.memo_id);
          } else {
            run("DELETE FROM entities WHERE id=? OR id=?", mt.memo_id, `memo_${mt.memo_id}`);
            run("DELETE FROM entity_revisions WHERE id=? OR id=?", mt.memo_id, `memo_${mt.memo_id}`);
          }
        }
      }

      for (const { namespaceId: ns, scope: s, eraseOpId: op } of ledger) {
        if (rows('SELECT 1 FROM replayed WHERE op=?', op).length) continue;
        run('UPDATE _erasure_gate SET opened=1,active_erase_op_id=? WHERE id=1', op);
        if (s.kind === 'subject') {
          const { aliases, spaces } = resolveSubjectAliases(ns, s.learnerOpaqueId);
          for (const spaceId of spaces) {
            const isMergedPersonalSpace = spaceId.startsWith('personal_') && spaceId !== ns;
            for (const id of aliases) {
              for (const r of rows(
                'SELECT id FROM oc_runs JOIN run_order ON id=rid WHERE space=? AND student=? AND seq<=?',
                spaceId,
                id,
                s.erasedThroughSeq,
              )) {
                wipeRun(r.id);
              }
              const links =
                'SELECT event_links.seq FROM event_links JOIN oc_runs ON run=id JOIN run_order o ON o.rid=id WHERE space=? AND actor=? AND o.seq<=?';
              run(`UPDATE causal_events SET payload=NULL WHERE seq IN (${links})`, spaceId, id, s.erasedThroughSeq);
              run(`DELETE FROM event_links WHERE seq IN (${links})`, spaceId, id, s.erasedThroughSeq);
              run("DELETE FROM oc_commands WHERE json_extract(k,'$[0]')=? AND json_extract(k,'$[2]')=?", spaceId, id);
              for (const r of rows(
                `SELECT o.event_id AS e FROM submission_owner o JOIN causal_events USING(event_id)
                 JOIN snapshot_locks USING(lock_id) WHERE snapshot_locks.space_id=? AND principal=?`,
                spaceId,
                id,
              )) {
                run("UPDATE causal_events SET payload=NULL WHERE event_id IN (?, 'review:'||?)", r.e, r.e);
                run('DELETE FROM submission_owner WHERE event_id=?', r.e);
              }
              if (hasTable('private_files')) {
                for (const f of rows('SELECT key FROM private_files WHERE space=? AND id=?', spaceId, id)) {
                  store.unlink(id, f.key);
                }
                run('DELETE FROM private_files WHERE space=? AND id=?', spaceId, id);
              }
              for (const t of ['memberships', 'staging_proposals_v22']) {
                if (hasTable(t)) run(`DELETE FROM ${t} WHERE space=? AND id=?`, spaceId, id);
              }
              for (const t of [
                'learner_calibrations',
                'entity_facets',
                'pending_release_keys',
                'space_member_profiles',
                'ai_connections_v22',
                'cognitive_records_v22',
                'run_lineage',
              ]) {
                if (hasTable(t)) run(`DELETE FROM ${t} WHERE space_id=? AND principal_id=?`, spaceId, id);
              }
              if (hasTable('principal_credentials')) {
                run('DELETE FROM principal_credentials WHERE principal_id=? AND space_id=?', id, spaceId);
              }
              if (isMergedPersonalSpace) {
                if (hasTable('spaces_v22')) run('DELETE FROM spaces_v22 WHERE space_id=? AND owner_principal_id=?', spaceId, id);
                if (hasTable('entities')) run('DELETE FROM entities WHERE space_id=?', spaceId);
                if (hasTable('entity_revisions')) run('DELETE FROM entity_revisions WHERE space_id=?', spaceId);
              }
              if (hasTable('principals') && hasTable('memberships')) {
                const remaining = rows('SELECT 1 FROM memberships WHERE id=?', id).length;
                if (!remaining) {
                  if (hasTable('principal_credentials')) run('DELETE FROM principal_credentials WHERE principal_id=?', id);
                  if (hasTable('principal_prefs_v22')) run('DELETE FROM principal_prefs_v22 WHERE principal_id=?', id);
                  if (hasTable('admin_principals')) run('DELETE FROM admin_principals WHERE principal_id=?', id);
                  if (hasTable('disabled_principals')) run('DELETE FROM disabled_principals WHERE principal_id=?', id);
                  if (hasTable('spaces_v22')) run('UPDATE spaces_v22 SET owner_principal_id=NULL WHERE owner_principal_id=?', id);
                  run('DELETE FROM principals WHERE id=?', id);
                  store.purgePool(id);
                }
              }
            }
          }
        } else if (s.kind === 'run') {
          if (rows('SELECT 1 FROM oc_runs WHERE id=? AND space=?', s.runId, ns).length) wipeRun(s.runId);
        } else if (s.kind === 'space') {
          if (ns !== s.spaceId) throw new Error('SPACE_MISMATCH');
          for (const r of rows('SELECT id FROM oc_runs WHERE space=?', ns)) wipeRun(r.id);
          if (hasTable('submission_owner') && hasTable('snapshot_locks')) {
            for (const r of rows(
              `SELECT o.event_id AS e FROM submission_owner o JOIN causal_events USING(event_id)
               JOIN snapshot_locks USING(lock_id) WHERE snapshot_locks.space_id=?`,
              ns,
            )) {
              run("UPDATE causal_events SET payload=NULL WHERE event_id IN (?, 'review:'||?)", r.e, r.e);
              run('DELETE FROM submission_owner WHERE event_id=?', r.e);
            }
          }
          if (hasTable('snapshot_locks')) {
            run('UPDATE causal_events SET payload=NULL WHERE lock_id IN (SELECT lock_id FROM snapshot_locks WHERE space_id=?)', ns);
          }
          if (db.prepare("SELECT 1 FROM pragma_table_info('causal_events') WHERE name='event_space'").get()) {
            run('UPDATE causal_events SET payload=NULL WHERE event_space=?', ns);
          }
          if (hasTable('cohort_sessions')) run('DELETE FROM cohort_sessions WHERE space_id=?', ns);
          if (hasTable('private_files')) {
            for (const f of rows('SELECT id,key FROM private_files WHERE space=?', ns)) store.unlink(f.id, f.key);
            run('DELETE FROM private_files WHERE space=?', ns);
          }
          for (const t of ['memberships', 'staging_proposals_v22']) {
            if (hasTable(t)) run(`DELETE FROM ${t} WHERE space=?`, ns);
          }
          for (const t of [
            'learner_calibrations',
            'entity_facets',
            'pending_release_keys',
            'principal_credentials',
            'space_member_profiles',
            'space_settings_v22',
            'ai_connections_v22',
            'cognitive_records_v22',
            'media_public_assets',
            'run_lineage',
            'spaces_v22',
          ]) {
            if (hasTable(t)) run(`DELETE FROM ${t} WHERE space_id=?`, ns);
          }
          if (hasTable('principals') && hasTable('memberships')) {
            const orphanedPrincipals = rows('SELECT id FROM principals WHERE id NOT IN (SELECT id FROM memberships)');
            if (hasTable('principal_credentials')) {
              db.exec('DELETE FROM principal_credentials WHERE principal_id NOT IN (SELECT id FROM memberships)');
            }
            for (const p of orphanedPrincipals) {
              if (hasTable('principal_prefs_v22')) run('DELETE FROM principal_prefs_v22 WHERE principal_id=?', p.id);
              if (hasTable('admin_principals')) run('DELETE FROM admin_principals WHERE principal_id=?', p.id);
              if (hasTable('disabled_principals')) run('DELETE FROM disabled_principals WHERE principal_id=?', p.id);
              if (hasTable('spaces_v22')) run('UPDATE spaces_v22 SET owner_principal_id=NULL WHERE owner_principal_id=?', p.id);
              run('DELETE FROM principals WHERE id=?', p.id);
              store.purgePool(p.id);
            }
          }
          for (const t of ['entities', 'entity_revisions']) {
            if (hasTable(t)) run(`DELETE FROM ${t} WHERE space_id=?`, ns);
          }
        } else if (s.kind === 'entity') {
          for (const t of ['entities', 'entity_revisions']) {
            if (hasTable(t)) run(`DELETE FROM ${t} WHERE space_id=? AND id=?`, ns, s.entityId);
          }
          if (hasTable('media_public_assets')) run('DELETE FROM media_public_assets WHERE space_id=? AND entity_id=?', ns, s.entityId);
          if (hasTable('entity_facets')) run('DELETE FROM entity_facets WHERE space_id=? AND target_key=?', ns, s.entityId);
        } else {
          throw new Error('INVALID_SCOPE');
        }
        db.exec(`DELETE FROM oc_outbox WHERE target NOT IN (SELECT target FROM oc_deps);
          DELETE FROM oc_views WHERE target NOT IN (SELECT target FROM oc_deps);
          UPDATE oc_views SET v=v+1,body='[]';
          UPDATE _erasure_gate SET opened=0,active_erase_op_id=NULL WHERE id=1`);
        run('INSERT INTO replayed VALUES(?)', op);
      }
    });
  };

  if (legacyReadOnly) {
    executeReplay();
  } else {
    transaction(authority, executeReplay);
  }
}
