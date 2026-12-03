import { dispatchIsAnswered, studentAnswerSchema } from '@tutor/contract';

export function decodeLegacyResponseAnswer(raw) {
  if (raw == null) return { kind: 'empty', value: null };
  if (typeof raw !== 'string') return { kind: 'unreadable' };
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { return { kind: 'unreadable' }; }
  if (parsed === null) return { kind: 'empty', value: null };

  const known = studentAnswerSchema.safeParse(parsed);
  if (known.success) {
    return { kind: dispatchIsAnswered(known.data) ? 'text' : 'empty', value: JSON.stringify(known.data), answer: known.data };
  }

  let value;
  if (Array.isArray(parsed)) value = parsed.map(String);
  else if (typeof parsed !== 'object') value = String(parsed);
  else if (typeof parsed.finalAnswer === 'string') value = parsed.finalAnswer;
  else if (typeof parsed.value === 'string' || typeof parsed.value === 'boolean' || typeof parsed.value === 'number') value = String(parsed.value);
  else value = JSON.stringify(parsed);
  const kind = (Array.isArray(value) ? value.length > 0 : value.trim().length > 0) ? 'text' : 'empty';
  return { kind, value };
}

export function hasHandwritingOnlyAnswer(response, answer) {
  return answer.kind === 'empty' && Number(response.answered) === 1 && response.ink_id != null;
}
