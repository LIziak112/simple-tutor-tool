import { eventRegistry, immutable, redactable } from './contracts-ledger.ts';
import { compactReport, components, learningReport, rubric } from './contracts-components.ts';

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const events = eventRegistry({ compactReport, learningReport, rubric });
export const fieldRegistry = freeze({ version: 2, immutable, redactable, events, components });
