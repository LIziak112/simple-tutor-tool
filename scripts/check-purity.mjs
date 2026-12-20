#!/usr/bin/env node
/**
 * Static Purity & Determinism Gate (v2.7 Acceptance Check #1 + CCR-002(1) Plane 3 Layer 0)
 *
 * Enforces:
 * 1. Plane 1 Layer 0 (packages/kernel-core/src) imports ZERO I/O modules, ZERO Layer 1 modules.
 * 2. Plane 1 Layer 0 contains ZERO references to global `outboxSeq` / `outbox_seq`.
 * 3. Entire Plane 1 kernel (core + runtime src) forbids bare `Date.now()`, `new Date()`, `Math.random()`.
 * 4. Plane 1 Layer 0 contains ZERO domain/product/role/question-type vocabulary in code or string literals.
 * 5. Plane 3 Layer 0 (packages/workspace-shell/src/core) imports ZERO DOM, React, network, or Node I/O.
 */

import fs from 'node:fs';
import path from 'node:path';

function resolveRoot() {
  const idx = process.argv.indexOf('--root');
  if (idx >= 0 && process.argv[idx + 1]) {
    return path.resolve(process.argv[idx + 1]);
  }
  return process.cwd();
}

const ROOT = resolveRoot();
const CORE_SRC = path.join(ROOT, 'packages', 'kernel-core', 'src');
const RUNTIME_SRC = path.join(ROOT, 'packages', 'kernel-runtime', 'src');
const WORKSPACE_CORE_SRC = path.join(ROOT, 'packages', 'workspace-shell', 'src', 'core');

const FORBIDDEN_CORE_IMPORTS = [
  /^node:/,
  /^(fs|path|http|https|net|tls|dns|dgram|child_process|worker_threads|cluster|os|crypto|stream|zlib)$/,
  /sqlite/i,
  /^pg$/,
  /kernel-runtime/,
];

const FORBIDDEN_WORKSPACE_CORE_IMPORTS = [
  /^react($|\/|-dom)/,
  /^node:/,
  /^(fs|path|http|https|net|tls|dns|child_process|os|crypto|stream)$/,
  /sqlite/i,
  /kernel-runtime/,
  /cognitive-core/,
  /ownclass-plugins/,
  /^idb-keyval$/,
];

const FORBIDDEN_DOMAIN_TERMS = [
  'simple-tutor-tool',
  'simple_tutor_tool',
  'student',
  'teacher',
  'proctor',
  'parent',
  'homework',
  'flashcard',
  'vocabulary',
  'multiple_choice',
  'fill_in_blank',
  'essay',
  'fsrs',
  'answer_key',
  'hidden_test_cases',
];

function walkTsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Strip line and block comments while preserving line numbers. */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '');
}

const violations = [];

function addViolation(file, line, rule, detail) {
  violations.push(`${path.relative(ROOT, file)}:${line} [${rule}] ${detail}`);
}

function scanCommonNondeterminism(file, stripped) {
  const lines = stripped.split('\n');
  lines.forEach((text, idx) => {
    const lineNo = idx + 1;
    if (/\bDate\s*\.\s*now\s*\(/.test(text)) {
      addViolation(file, lineNo, 'NO_BARE_CLOCK', 'Bare Date.now() is forbidden; inject Clock instead.');
    }
    if (/\bnew\s+Date\s*\(\s*\)/.test(text)) {
      addViolation(file, lineNo, 'NO_BARE_CLOCK', 'Zero-arg new Date() is forbidden; inject Clock instead.');
    }
    if (/\bMath\s*\.\s*random\s*\(/.test(text)) {
      addViolation(file, lineNo, 'NO_BARE_RANDOM', 'Math.random() is forbidden; inject deterministic PRNG.');
    }
  });
}

function extractLineImports(text) {
  return [
    ...text.matchAll(/\bfrom\s+['"`]([^'"`]+)['"`]/g),
    ...text.matchAll(/\bimport\s+['"`]([^'"`]+)['"`]/g),
    ...text.matchAll(/\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g),
    ...text.matchAll(/\brequire\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g),
  ].map((m) => m[1]);
}

function scanCoreFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const stripped = stripComments(raw);
  scanCommonNondeterminism(file, stripped);

  const lines = stripped.split('\n');
  lines.forEach((text, idx) => {
    const lineNo = idx + 1;

    for (const spec of extractLineImports(text)) {
      if (FORBIDDEN_CORE_IMPORTS.some((rx) => rx.test(spec))) {
        addViolation(file, lineNo, 'CORE_ZERO_IO', `Forbidden import "${spec}" in Layer 0.`);
      }
    }

    if (/\b(outboxSeq|outbox_seq)\b/.test(text)) {
      addViolation(file, lineNo, 'CORE_NO_OUTBOX_SEQ', 'Global outboxSeq is forbidden in Layer 0; use runSeq.');
    }

    const lower = text.toLowerCase();
    for (const term of FORBIDDEN_DOMAIN_TERMS) {
      const rx = new RegExp(`(?<![a-z0-9_])${term.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}(?![a-z0-9_])`, 'i');
      if (rx.test(lower)) {
        addViolation(file, lineNo, 'DOMAIN_PURITY', `Forbidden business/domain term "${term}" found in Layer 0.`);
      }
    }
  });
}

function scanRuntimeFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const stripped = stripComments(raw);
  scanCommonNondeterminism(file, stripped);
}

function scanWorkspaceCoreFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const stripped = stripComments(raw);
  const lines = stripped.split('\n');
  lines.forEach((text, idx) => {
    const lineNo = idx + 1;

    for (const spec of extractLineImports(text)) {
      if (FORBIDDEN_WORKSPACE_CORE_IMPORTS.some((rx) => rx.test(spec))) {
        addViolation(file, lineNo, 'PLANE3_L0_ZERO_DOM_IO', `Forbidden import "${spec}" in Plane 3 Layer 0.`);
      }
    }

    if (/\b(window|document|localStorage|sessionStorage|indexedDB)\b/.test(text)) {
      addViolation(file, lineNo, 'PLANE3_L0_ZERO_DOM_IO', 'Browser DOM/Storage global is forbidden in Plane 3 Layer 0.');
    }
    if (/\bfetch\s*\(/.test(text)) {
      addViolation(file, lineNo, 'PLANE3_L0_ZERO_DOM_IO', 'Network fetch() is forbidden in Plane 3 Layer 0.');
    }
  });
}

function walkCodeFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkCodeFiles(full));
    else if (entry.isFile() && /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function scanV22PureFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const stripped = stripComments(raw);
  scanCommonNondeterminism(file, stripped);
  const lines = stripped.split('\n');
  lines.forEach((text, idx) => {
    const lineNo = idx + 1;
    for (const spec of extractLineImports(text)) {
      if (FORBIDDEN_CORE_IMPORTS.some((rx) => rx.test(spec))) {
        addViolation(file, lineNo, 'CORE_ZERO_IO', `Forbidden import "${spec}" in Layer 0.`);
      }
    }
  });
}

for (const f of walkTsFiles(CORE_SRC)) scanCoreFile(f);
for (const f of walkTsFiles(RUNTIME_SRC)) scanRuntimeFile(f);
for (const f of walkTsFiles(WORKSPACE_CORE_SRC)) scanWorkspaceCoreFile(f);
for (const f of walkCodeFiles(path.join(ROOT, 'packages', 'ownclass-l0')).sort()) scanV22PureFile(f);
for (const rel of ['packages/ownclass-l3/run.mjs', 'packages/ownclass-l3/rollup.mjs', 'packages/ownclass-l4/classifier.mjs']) {
  const full = path.join(ROOT, rel);
  if (fs.existsSync(full)) scanV22PureFile(full);
}

if (violations.length > 0) {
  console.error('PURITY GATE FAILED:\n' + violations.map((v) => '  - ' + v).join('\n'));
  process.exit(1);
}

console.log('PURITY GATE PASSED (Plane 1 Layer 0 zero-I/O & domain-neutral + Plane 3 Layer 0 zero-DOM/React/I/O).');
