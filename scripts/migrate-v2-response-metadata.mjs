const historicalResponseColumns = [
  'hints_used', 'hints_opened_json', 'rubric_self_json', 'rubric_agent_json', 'rubric_final_json',
  'answer_mutation_id', 'settlement_seq', 'practice_mutation_id', 'practice_request_digest',
  'self_review_verdict', 'self_review_at', 'self_review_revision', 'self_review_mutation_id',
  'review_policy', 'review_eligible', 'self_correct', 'review_revision', 'review_mutation_id', 'review_mutation_hash', 'reviewed_at',
];

export function legacyResponseMetadata(response, ink) {
  const fields = Object.fromEntries(historicalResponseColumns.flatMap(column =>
    Object.hasOwn(response, column) ? [[column, response[column]]] : []));
  const reflections = ink.readReflections(response);
  return Object.keys(fields).length || reflections.length ? { fields, reflections } : undefined;
}
