import { withQuestionId } from '@tutor/md-dsl';

export function makeLegacyUnitSourceReader(db, hasTable, fallbackQuestion) {
  const query = table => hasTable(db, table)
    ? db.prepare(`SELECT id, source_md, "order", deleted_at FROM ${table} WHERE teacher_id=? AND unit_id=? ORDER BY "order", id`)
    : undefined;
  const materials = query('materials');
  const groups = query('question_groups');

  return function buildUnitMarkdown(unit, questions) {
    const key = [unit.teacher_id, unit.id];
    // These are the original DSL blocks saved by v2. Emit each definition once;
    // the group block itself is authoritative for the order of its members.
    const definitions = [
      ...[materials, groups].flatMap(statement => (statement?.all(...key) ?? [])
        .filter(row => unit.deleted_at || !row.deleted_at)
        .map(row => ({ id: row.id, source: row.source_md?.trim() }))),
      ...questions.map(row => ({
        ...row, source: row.source_md?.trim() ? withQuestionId(row.source_md.trim(), row.id) : fallbackQuestion(row),
      })),
    ];
    const header = ['---', 'kind: practice', `unit: ${JSON.stringify(unit.title || unit.id)}`,
      ...(unit.topic ? [`topic: ${JSON.stringify(unit.topic)}`] : []), '---'];
    const missing = definitions.find(block => !block.source);
    if (missing) throw new Error(`Legacy unit ${unit.id} is missing stored DSL for ${missing.id}`);
    return [header.join('\n'), ...definitions.map(block => block.source), ''].join('\n\n');
  };
}
