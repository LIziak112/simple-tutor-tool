import fs from 'node:fs';
import path from 'node:path';
import { offsetToLineCol, tokenizeTypeScriptCode, walkAllFiles } from './check-hygiene-gates.mjs';
import { collectErasureTargets, validateErasurePolicy } from './v22-erasure-rules.mjs';

const CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const DECL_EXT_RE = /\.d\.[cm]?ts$/i;
const TEST_SPEC_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mjs|js|mts|cts|jsx|cjs)$/i;
const TEST_OR_FIXTURE_SEG_RE =
  /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|__mocks__|__snapshots__)(?:\/|$)/;
const GENERATED_HEADER_RE = /@generated|AUTO-GENERATED|自动生成/;

const RAW_BODY_METHODS = new Set(['json', 'text', 'arrayBuffer', 'formData', 'blob']);
const ALLOWED_CSRF_EXEMPT_PATHS = new Set([
  '/mcp',
  '/mcp/student',
  '/mcp/personal',
  '/api/teacher/backup/ops-snapshot',
]);
const EXEMPT_DB_COPY_FILES = new Set([
  'packages/better-sqlite3/lib/index.js',
  'apps/server/src/offline-backup.ts',
  'ops/hot-backup.mjs',
]);
const ROUTE_REG_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'on', 'use']);
const GLOBAL_SCROLL_RECEIVERS = new Set(['window', 'globalThis', 'self', 'visualViewport']);
const HOLLOW_ATTEMPT_TARGETS = new Set([
  'KernelRunPage',
  'KernelAttemptWorkspace',
  'KernelAttemptHost',
  'KernelStudentAttemptPage',
  'KernelAssignmentPage',
  'KernelStandalonePages',
  'KernelCorrectionWorkspace',
  'PersonalLearningWorkspace',
  'PortalHost',
]);

const DB_COPY_ARG_RE =
  /(?:\.db(?:\b|-)|\.sqlite[0-9]*\b|-wal\b|-shm\b|\b[A-Za-z0-9_$]*(?:db|database|sqlite|wal|shm|workspacePath|authorityPath|cognitivePath|annotationPath|mediaPublicPath|artifactsPrincipalPath)[A-Za-z0-9_$]*\b)/i;

const COMMENT_OR_STR_RE =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g;

function stripCommentsOnly(src) {
  if (!src.includes('/')) return src;
  return src.replace(COMMENT_OR_STR_RE, (m, str) => (str !== undefined ? str : ' '));
}

function hasGeneratedMarkFirst5(rawText) {
  return GENERATED_HEADER_RE.test(rawText.split('\n', 5).join('\n'));
}

function isTestOrFixturePath(rel) {
  return TEST_SPEC_FILE_RE.test(rel) || TEST_OR_FIXTURE_SEG_RE.test(rel);
}

function unquoteTokenStr(tok) {
  if (!tok || tok.kind !== 'str' || tok.val.length < 2) return '';
  const q = tok.val[0];
  if ((q !== "'" && q !== '"' && q !== '`') || tok.val[tok.val.length - 1] !== q) return '';
  return tok.val.slice(1, -1);
}

function findMatchingToken(tokens, openIdx, openVal, closeVal) {
  if (openIdx < 0 || openIdx >= tokens.length) return -1;
  if (tokens[openIdx].kind !== 'punct' || tokens[openIdx].val !== openVal) return -1;
  let depth = 1;
  for (let i = openIdx + 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind !== 'punct') continue;
    if (t.val === openVal) depth += 1;
    else if (t.val === closeVal) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function skipOptionalGenericArgs(tokens, idx) {
  if (idx >= tokens.length || tokens[idx].kind !== 'punct' || tokens[idx].val !== '<') return idx;
  let depth = 1;
  for (let i = idx + 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind === 'punct') {
      if (t.val === '<') depth += 1;
      else if (t.val === '>') {
        depth -= 1;
        if (depth === 0) return i + 1;
      } else if (t.val === ';' || t.val === '{' || t.val === '}') {
        return idx;
      }
    }
  }
  return idx;
}

function afterCallParenIndex(tokens, afterIdentIdx) {
  let idx = afterIdentIdx;
  if (idx < tokens.length && tokens[idx].kind === 'punct' && tokens[idx].val === '?.') {
    idx += 1;
  }
  idx = skipOptionalGenericArgs(tokens, idx);
  if (idx < tokens.length && tokens[idx].kind === 'punct' && tokens[idx].val === '(') {
    return idx;
  }
  return -1;
}

function isCallFollowing(tokens, afterIdentIdx) {
  return afterCallParenIndex(tokens, afterIdentIdx) >= 0;
}

function isEnsureSchemaIdent(name) {
  return name.length > 12 && name.startsWith('ensure') && name.endsWith('Schema');
}

function inAnySpan(idx, spans) {
  for (const [start, end] of spans) {
    if (idx >= start && idx <= end) return true;
  }
  return false;
}

function findFunctionBodySpanAfterParams(tokens, openParamIdx) {
  const closeParam = findMatchingToken(tokens, openParamIdx, '(', ')');
  if (closeParam < 0) return null;
  let k = closeParam + 1;
  while (k < tokens.length) {
    const t = tokens[k];
    if (t.kind === 'punct' && t.val === '{') {
      const closeBrace = findMatchingToken(tokens, k, '{', '}');
      return closeBrace > k ? [k, closeBrace] : null;
    }
    if (t.kind === 'punct' && (t.val === ';' || t.val === '=>')) return null;
    k += 1;
  }
  return null;
}

function checkV22Gateway(root, violations) {
  const read = (rel) => {
    const file = path.join(root, rel);
    return fs.existsSync(file) ? stripCommentsOnly(fs.readFileSync(file, 'utf8')) : '';
  };
  const server = 'apps/server/v22/server.mjs';
  const session = 'packages/ownclass-l4/session.mjs';
  const routes = 'apps/server/v22/portal-routes.mjs';
  const main = read(server);
  const guard = read(session);
  const portal = read(routes);
  const transport = /\btransport\s*\(\s*req\s*,/;
  if (!transport.test(main.slice(main.search(/\bcreateServer\s*\(/))) ||
      !/\bfunction\s+resolveRequestActor\s*\([^)]*\)\s*\{[^;]*\btransport\s*\(\s*req\s*,/.test(main)) {
    violations.push(server + ':1:1 [CSRF_ROUTE_BYPASS] Fix: 写请求和会话解析都必须执行 transport 来源校验。');
  }
  if (!/\bfunction\s+handleRestRoute\s*\([^)]*\)\s*\{[^;]*\bresolveRequestActor\s*\(\s*req\s*\)/.test(portal)) {
    violations.push(routes + ':1:1 [CSRF_ROUTE_BYPASS] Fix: 分发门户请求前先通过服务端解析请求人。');
  }
  if (!/\bexport\s+function\s+transport\s*\(/.test(guard) ||
      !/\breq\.headers\.origin\s*!==[^;]*\breq\.headers\.host[^;]*\bthrow\b/.test(guard)) {
    violations.push(session + ':1:1 [CSRF_ROUTE_BYPASS] Fix: 请求来源与主机不一致时必须拒绝请求。');
  }
  for (const [, route] of guard.matchAll(/['"](\/[^'"]*)['"]/g)) {
    if (route !== '/mcp') violations.push(session + ':1:1 [CSRF_ROUTE_BYPASS] ' + route + '. Fix: 新服务只允许统一的 /mcp 入口。');
  }
}

function checkCsrfGatewayRedline(root, violations) {
  const hasServerPkg = fs.existsSync(path.join(root, 'apps/server/package.json'));

  const v3AppRel = 'apps/server/src/v3-app.ts';
  const v3AppAbs = path.join(root, v3AppRel);
  const v3MissingMsg =
    "Root app.use('*', ...) middleware in apps/server/src/v3-app.ts must invoke checkCsrfRequest(). Fix: Enforce checkCsrfRequest(c.req.raw, ...) inside the root app.use('*', ...) gateway middleware.";
  if (!fs.existsSync(v3AppAbs)) {
    if (hasServerPkg) {
      violations.push(`${v3AppRel}:1:1 [CSRF_ROUTE_BYPASS] ${v3MissingMsg}`);
    }
  } else {
    const raw = fs.readFileSync(v3AppAbs, 'utf8');
    const { tokens, lineStarts } = tokenizeTypeScriptCode(raw);
    let firstStarOff = -1;
    let foundCsrf = false;
    for (let i = 0; i + 4 < tokens.length; i += 1) {
      if (
        tokens[i].kind === 'ident' &&
        tokens[i].val === 'app' &&
        tokens[i + 1].kind === 'punct' &&
        tokens[i + 1].val === '.' &&
        tokens[i + 2].kind === 'ident' &&
        tokens[i + 2].val === 'use' &&
        tokens[i + 3].kind === 'punct' &&
        tokens[i + 3].val === '(' &&
        tokens[i + 4].kind === 'str' &&
        unquoteTokenStr(tokens[i + 4]) === '*'
      ) {
        if (firstStarOff < 0) firstStarOff = tokens[i].offset;
        const closeParen = findMatchingToken(tokens, i + 3, '(', ')');
        if (closeParen > i + 4) {
          for (let k = i + 5; k < closeParen; k += 1) {
            if (tokens[k].kind === 'ident' && tokens[k].val === 'checkCsrfRequest' && isCallFollowing(tokens, k + 1)) {
              foundCsrf = true;
              break;
            }
          }
        }
      }
    }
    if (!foundCsrf) {
      const loc = firstStarOff >= 0 ? offsetToLineCol(raw, lineStarts, firstStarOff) : { line: 1, col: 1 };
      violations.push(`${v3AppRel}:${loc.line}:${loc.col} [CSRF_ROUTE_BYPASS] ${v3MissingMsg}`);
    }
  }

  const boundaryRel = 'apps/server/src/http-boundary.ts';
  const boundaryAbs = path.join(root, boundaryRel);
  const boundaryMissingMsg =
    "Missing exported checkCsrfRequest() in apps/server/src/http-boundary.ts. Fix: Keep checkCsrfRequest() and lock exemptions strictly to {'/mcp', '/mcp/student', '/mcp/personal', '/api/teacher/backup/ops-snapshot'}.";
  if (!fs.existsSync(boundaryAbs)) {
    if (hasServerPkg) {
      violations.push(`${boundaryRel}:1:1 [CSRF_ROUTE_BYPASS] ${boundaryMissingMsg}`);
    }
    return;
  }

  const raw = fs.readFileSync(boundaryAbs, 'utf8');
  const { tokens, lineStarts } = tokenizeTypeScriptCode(raw);
  let checkFnSpan = null;
  let reqFnSpan = null;

  for (let i = 0; i + 2 < tokens.length; i += 1) {
    if (tokens[i].kind === 'ident' && tokens[i].val === 'function' && tokens[i + 1].kind === 'ident') {
      const fnName = tokens[i + 1].val;
      const openParam = afterCallParenIndex(tokens, i + 2);
      if (openParam < 0) continue;
      const bodySpan = findFunctionBodySpanAfterParams(tokens, openParam);
      if (!bodySpan) continue;
      if (fnName === 'checkCsrfRequest' && i > 0 && tokens[i - 1].kind === 'ident' && tokens[i - 1].val === 'export') {
        checkFnSpan = bodySpan;
      } else if (fnName === 'requiresCsrfCheck') {
        reqFnSpan = bodySpan;
      }
    }
  }

  let hasCrossSiteGuard = false;
  if (checkFnSpan) {
    for (let k = checkFnSpan[0] + 1; k < checkFnSpan[1]; k += 1) {
      if (tokens[k].kind === 'str' && unquoteTokenStr(tokens[k]).toLowerCase() === 'cross-site') {
        hasCrossSiteGuard = true;
        break;
      }
    }
  }
  if (!checkFnSpan || !hasCrossSiteGuard) {
    violations.push(`${boundaryRel}:1:1 [CSRF_ROUTE_BYPASS] ${boundaryMissingMsg}`);
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== 'str') continue;
    const val = unquoteTokenStr(tok);
    if (val.length < 2 || val[0] !== '/' || val[1] === '/') continue;
    const inRequiresFn = reqFnSpan !== null && i >= reqFnSpan[0] && i <= reqFnSpan[1];
    if (inRequiresFn) {
      if (val === '/api/teacher/backup/download') continue;
    } else if (ALLOWED_CSRF_EXEMPT_PATHS.has(val)) {
      continue;
    }
    const { line, col } = offsetToLineCol(raw, lineStarts, tok.offset);
    violations.push(
      `${boundaryRel}:${line}:${col} [CSRF_ROUTE_BYPASS] Unauthorized CSRF path exemption "${val}" in apps/server/src/http-boundary.ts. Fix: Restrict CSRF exemptions strictly to {'/mcp', '/mcp/student', '/mcp/personal', '/api/teacher/backup/ops-snapshot'}.`,
    );
  }
}

function hasNonEmptyExportedConst(tokens, targetName) {
  for (let i = 0; i + 3 < tokens.length; i += 1) {
    if (
      tokens[i].kind === 'ident' &&
      tokens[i].val === 'export' &&
      tokens[i + 1].kind === 'ident' &&
      tokens[i + 1].val === 'const' &&
      tokens[i + 2].kind === 'ident' &&
      tokens[i + 2].val === targetName
    ) {
      let eqIdx = -1;
      for (let k = i + 3; k < tokens.length; k += 1) {
        if (tokens[k].kind === 'punct' && tokens[k].val === '=') {
          eqIdx = k;
          break;
        }
        if (tokens[k].kind === 'punct' && tokens[k].val === ';') break;
      }
      if (eqIdx < 0) return false;
      let depth = 0;
      let hasEntry = false;
      for (let k = eqIdx + 1; k < tokens.length; k += 1) {
        const t = tokens[k];
        if (t.kind === 'punct') {
          if (t.val === '(' || t.val === '[' || t.val === '{') depth += 1;
          else if (t.val === ')' || t.val === ']' || t.val === '}') {
            if (depth > 0) depth -= 1;
          } else if (t.val === ';' && depth === 0) {
            break;
          }
        } else if (t.kind === 'str' && unquoteTokenStr(t).length > 0) {
          hasEntry = true;
        } else if (t.kind === 'ident' && (t.val === 'HOST_RUN_ERASURE_TABLES' || t.val === 'HOST_SUBJECT_ERASURE_TABLES')) {
          hasEntry = true;
        }
      }
      return hasEntry;
    }
  }
  return false;
}

function checkErasureRegistryExportRedline(root, violations) {
  const hasServerPkg = fs.existsSync(path.join(root, 'apps/server/package.json'));
  const erasureRel = 'apps/server/src/host-blob-erasure.ts';
  const erasureAbs = path.join(root, erasureRel);
  const msg =
    'Missing exported ERASURE_REGISTERED_TABLES or ERASURE_EXEMPT_TABLES ledger in apps/server/src/host-blob-erasure.ts. Fix: Export ERASURE_REGISTERED_TABLES and ERASURE_EXEMPT_TABLES in apps/server/src/host-blob-erasure.ts and register every student/run table.';
  if (!fs.existsSync(erasureAbs)) {
    if (hasServerPkg) {
      violations.push(`${erasureRel}:1:1 [UNREGISTERED_ERASURE_TABLE] ${msg}`);
    }
    return;
  }
  const raw = fs.readFileSync(erasureAbs, 'utf8');
  const { tokens } = tokenizeTypeScriptCode(raw);
  if (
    !hasNonEmptyExportedConst(tokens, 'ERASURE_REGISTERED_TABLES') ||
    !hasNonEmptyExportedConst(tokens, 'ERASURE_EXEMPT_TABLES')
  ) {
    violations.push(`${erasureRel}:1:1 [UNREGISTERED_ERASURE_TABLE] ${msg}`);
  }
}

function stripModuleBasename(spec) {
  const noQuery = spec.split(/[?#]/, 1)[0] ?? '';
  const slashIdx = noQuery.lastIndexOf('/');
  const base = slashIdx >= 0 ? noQuery.slice(slashIdx + 1) : noQuery;
  return base.replace(/\.(?:tsx|ts|jsx|js|mjs|cjs|mts|cts)$/i, '');
}

function scanHollowAttemptMock(relFile, rawText, violations) {
  const { tokens, lineStarts } = tokenizeTypeScriptCode(rawText);
  for (let i = 0; i + 4 < tokens.length; i += 1) {
    if (
      tokens[i].kind === 'ident' &&
      tokens[i].val === 'vi' &&
      tokens[i + 1].kind === 'punct' &&
      tokens[i + 1].val === '.' &&
      tokens[i + 2].kind === 'ident' &&
      (tokens[i + 2].val === 'mock' || tokens[i + 2].val === 'doMock') &&
      tokens[i + 3].kind === 'punct' &&
      tokens[i + 3].val === '(' &&
      tokens[i + 4].kind === 'str'
    ) {
      const targetName = stripModuleBasename(unquoteTokenStr(tokens[i + 4]));
      if (HOLLOW_ATTEMPT_TARGETS.has(targetName)) {
        const { line, col } = offsetToLineCol(rawText, lineStarts, tokens[i].offset);
        violations.push(
          `${relFile}:${line}:${col} [HOLLOW_ATTEMPT_MOCK] Hollow vi.mock() on ${targetName} hollow-mocks core attempt lifecycle state. Fix: Mount the real ${targetName} component against an OwnClassKernelClient / in-process harness instead of vi.mock().`,
        );
      }
    }
  }
}

function scanRawBodyParseBypass(relFile, rawText, tokens, lineStarts, violations) {
  for (let i = 1; i < tokens.length; i += 1) {
    const prev = tokens[i - 1];
    const tok = tokens[i];
    if (
      prev.kind === 'punct' &&
      (prev.val === '.' || prev.val === '?.') &&
      tok.kind === 'ident' &&
      RAW_BODY_METHODS.has(tok.val)
    ) {
      // 新服务先限流读取请求，再将内存中的有限字节交给表单解码器。
      if (relFile.startsWith('apps/server/v22/') && !/^(?:req|request|raw)$/.test(tokens[i - 2]?.val)) continue;
      const openParen = afterCallParenIndex(tokens, i + 1);
      if (openParen >= 0 && openParen + 1 < tokens.length) {
        const closeTok = tokens[openParen + 1];
        if (closeTok.kind === 'punct' && closeTok.val === ')') {
          const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
          violations.push(
            `${relFile}:${line}:${col} [RAW_BODY_PARSE_BYPASS] Direct zero-arg .${tok.val}() body parse bypasses streaming byte limits. Fix: Route request/multipart body reads through bounded helpers in apps/server/src/http-boundary.ts.`,
          );
        }
      }
    }
  }
}

function scanRawDbCopyFileSync(relFile, rawText, tokens, lineStarts, violations) {
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind === 'ident' && tok.val === 'copyFileSync' && tokens[i + 1].kind === 'punct' && tokens[i + 1].val === '(') {
      const closeParen = findMatchingToken(tokens, i + 1, '(', ')');
      if (closeParen > i + 1) {
        const argSlice = stripCommentsOnly(rawText.slice(tokens[i + 1].offset, tokens[closeParen].offset + 1));
        if (DB_COPY_ARG_RE.test(argSlice)) {
          const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
          violations.push(
            `${relFile}:${line}:${col} [RAW_DB_COPYFILESYNC] Direct copyFileSync() on SQLite database/WAL/SHM path risks torn hot-WAL corruption. Fix: Use VACUUM INTO / SQLite backup API or atomic offline replacement in packages/better-sqlite3/lib/index.js.`,
          );
        }
      }
    }
  }
}

function isAllowedRouteInitFnName(name) {
  return name.startsWith('mount') || isEnsureSchemaIdent(name);
}

function collectHotPathRouteSpans(tokens, v22) {
  const spans = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (v22 && tok.val === 'createServer' && tokens[i + 1]?.val === '(') {
      const end = findMatchingToken(tokens, i + 1, '(', ')');
      if (end > i) spans.push([i + 1, end]);
    }
    if (
      i > 0 &&
      tok.kind === 'ident' &&
      ROUTE_REG_METHODS.has(tok.val) &&
      tokens[i - 1].kind === 'punct' &&
      (tokens[i - 1].val === '.' || tokens[i - 1].val === '?.')
    ) {
      const openParen = afterCallParenIndex(tokens, i + 1);
      if (openParen >= 0) {
        const closeParen = findMatchingToken(tokens, openParen, '(', ')');
        if (closeParen > openParen) spans.push([openParen, closeParen]);
      }
    }
    if (tok.kind === 'ident' && tok.val === 'function' && i + 1 < tokens.length && tokens[i + 1].kind === 'ident') {
      const fnName = tokens[i + 1].val;
      if (!isAllowedRouteInitFnName(fnName) && (!v22 || fnName.startsWith('handle'))) {
        const openParam = afterCallParenIndex(tokens, i + 2);
        if (openParam >= 0) {
          const bodySpan = findFunctionBodySpanAfterParams(tokens, openParam);
          if (bodySpan) spans.push(bodySpan);
        }
      }
    }
    if (
      tok.kind === 'ident' &&
      (tok.val === 'const' || tok.val === 'let' || tok.val === 'var') &&
      i + 1 < tokens.length &&
      tokens[i + 1].kind === 'ident' &&
      !isAllowedRouteInitFnName(tokens[i + 1].val)
    ) {
      let eqIdx = -1;
      for (let k = i + 2; k < tokens.length; k += 1) {
        if (tokens[k].kind === 'punct' && tokens[k].val === '=') {
          eqIdx = k;
          break;
        }
        if (tokens[k].kind === 'punct' && (tokens[k].val === ';' || tokens[k].val === ',')) break;
      }
      if (eqIdx >= 0) {
        let ptr = eqIdx + 1;
        if (ptr < tokens.length && tokens[ptr].kind === 'ident' && tokens[ptr].val === 'async') ptr += 1;
        if (ptr < tokens.length && tokens[ptr].kind === 'punct' && tokens[ptr].val === '(') {
          const closeParam = findMatchingToken(tokens, ptr, '(', ')');
          if (closeParam > ptr) {
            let arrowIdx = -1;
            for (let k = closeParam + 1; k < tokens.length; k += 1) {
              if (tokens[k].kind === 'punct' && tokens[k].val === '=>') {
                arrowIdx = k;
                break;
              }
              if (tokens[k].kind === 'punct' && (tokens[k].val === ';' || tokens[k].val === '{')) break;
            }
            if (arrowIdx >= 0 && arrowIdx + 1 < tokens.length) {
              if (tokens[arrowIdx + 1].kind === 'punct' && tokens[arrowIdx + 1].val === '{') {
                const closeBrace = findMatchingToken(tokens, arrowIdx + 1, '{', '}');
                if (closeBrace > arrowIdx + 1) spans.push([arrowIdx + 1, closeBrace]);
              } else {
                let endIdx = arrowIdx + 1;
                let depth = 0;
                while (endIdx < tokens.length) {
                  const et = tokens[endIdx];
                  if (et.kind === 'punct') {
                    if (et.val === '(' || et.val === '[' || et.val === '{') depth += 1;
                    else if (et.val === ')' || et.val === ']' || et.val === '}') {
                      if (depth === 0) break;
                      depth -= 1;
                    } else if ((et.val === ';' || et.val === ',') && depth === 0) {
                      break;
                    }
                  }
                  endIdx += 1;
                }
                spans.push([arrowIdx + 1, endIdx]);
              }
            }
          }
        }
      }
    }
  }
  return spans;
}

function scanHotPathSchemaInit(relFile, rawText, tokens, lineStarts, violations) {
  const forbiddenSpans = collectHotPathRouteSpans(tokens, relFile.startsWith('apps/server/v22/'));
  if (forbiddenSpans.length === 0) return;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== 'ident' || !isEnsureSchemaIdent(tok.val)) continue;
    if (i > 0 && tokens[i - 1].kind === 'ident' && tokens[i - 1].val === 'function') continue;
    if (!isCallFollowing(tokens, i + 1)) continue;
    if (inAnySpan(i, forbiddenSpans)) {
      const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
      violations.push(
        `${relFile}:${line}:${col} [HOT_PATH_SCHEMA_INIT] Hot-path ${tok.val}() inside route request handler causes per-request DDL contention. Fix: Run schema initialization once during startup/mount/reinitializeHostAfterRestore instead of route handlers.`,
      );
    }
  }
}

function scanReadPathSyncMutation(relFile, rawText, tokens, lineStarts, violations) {
  const getRouteSpans = [];
  const authorizeRunSpans = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.val === 'function' && /^(?:handleGet|handleBinaryGet)$/.test(tokens[i + 1]?.val)) {
      const span = findFunctionBodySpanAfterParams(tokens, i + 2);
      if (span) getRouteSpans.push(span);
    }
    if (
      tok.kind === 'ident' &&
      tok.val === 'app' &&
      i + 3 < tokens.length &&
      tokens[i + 1].kind === 'punct' &&
      tokens[i + 1].val === '.' &&
      tokens[i + 2].kind === 'ident' &&
      tokens[i + 2].val === 'get'
    ) {
      const openParen = afterCallParenIndex(tokens, i + 3);
      if (openParen >= 0) {
        const closeParen = findMatchingToken(tokens, openParen, '(', ')');
        if (closeParen > openParen) getRouteSpans.push([openParen, closeParen]);
      }
    }
    if (
      tok.kind === 'ident' &&
      tok.val === 'authorizeRun' &&
      !(i > 0 && tokens[i - 1].kind === 'punct' && (tokens[i - 1].val === '.' || tokens[i - 1].val === '?.'))
    ) {
      const openParam = afterCallParenIndex(tokens, i + 1);
      if (openParam >= 0) {
        const bodySpan = findFunctionBodySpanAfterParams(tokens, openParam);
        if (bodySpan) authorizeRunSpans.push(bodySpan);
      }
    }
  }

  if (getRouteSpans.length === 0 && authorizeRunSpans.length === 0) return;
  const v22 = relFile.startsWith('apps/server/v22/');
  const isRoutesFile = v22 || relFile.endsWith('-routes.ts');

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== 'ident' || !isCallFollowing(tokens, i + 1)) continue;
    const isSyncOrResolve = tok.val === 'withSynchronousPersistence' || tok.val === 'resolveActorOpaqueId';
    const dbExec = tok.val === 'exec' && /^(?:db|workspace|authority)$/.test(tokens[i - 2]?.val);
    const isExecCmd = (isRoutesFile && tok.val === 'executeCommand') ||
      (v22 && (dbExec || /^(?:run|append|save|submit)$/.test(tok.val)));
    if (!isSyncOrResolve && !isExecCmd) continue;

    const hit =
      (isSyncOrResolve && (inAnySpan(i, getRouteSpans) || inAnySpan(i, authorizeRunSpans))) ||
      (isExecCmd && inAnySpan(i, getRouteSpans));
    if (hit) {
      const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
      violations.push(
        `${relFile}:${line}:${col} [READ_PATH_SYNC_MUTATION] Synchronous write/command mutation ${tok.val}() is forbidden inside GET route handlers or authorizeRun(). Fix: Use read-only getPrincipalOpaqueId() on GET paths and keep synchronous persistence mutations out of read/authorization paths.`,
      );
    }
  }
}

function scanKernelLocalStorageWrite(relFile, rawText, tokens, lineStarts, violations) {
  for (let i = 0; i + 2 < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== 'ident' || (tok.val !== 'localStorage' && tok.val !== 'sessionStorage')) continue;
    let matched = false;
    if (
      tokens[i + 1].kind === 'punct' &&
      (tokens[i + 1].val === '.' || tokens[i + 1].val === '?.') &&
      tokens[i + 2].kind === 'ident' &&
      tokens[i + 2].val === 'setItem' &&
      isCallFollowing(tokens, i + 3)
    ) {
      matched = true;
    } else if (
      i + 4 < tokens.length &&
      tokens[i + 1].kind === 'punct' &&
      tokens[i + 1].val === '[' &&
      tokens[i + 2].kind === 'str' &&
      unquoteTokenStr(tokens[i + 2]) === 'setItem' &&
      tokens[i + 3].kind === 'punct' &&
      tokens[i + 3].val === ']' &&
      isCallFollowing(tokens, i + 4)
    ) {
      matched = true;
    }
    if (matched) {
      const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
      violations.push(
        `${relFile}:${line}:${col} [KERNEL_LOCALSTORAGE_WRITE] Forbidden ${tok.val}.setItem() in kernel workspace module ${relFile}. Fix: Persist handwriting, draft, submission, and grading state via InkDraftVault / server APIs instead of ${tok.val}.`,
      );
    }
  }
}

function isJsxPrecedingIdent(val) {
  return val === 'return' || val === 'yield' || val === 'else' || val === 'throw' || val === 'case';
}

function scanCanvasGpuLeak(relFile, rawText, tokens, lineStarts, violations) {
  let firstCanvasOffset = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (
      tok.kind === 'punct' &&
      tok.val === '<' &&
      i + 1 < tokens.length &&
      tokens[i + 1].kind === 'ident' &&
      tokens[i + 1].val === 'canvas' &&
      !(i > 0 && tokens[i - 1].kind === 'ident' && !isJsxPrecedingIdent(tokens[i - 1].val))
    ) {
      firstCanvasOffset = tok.offset;
      break;
    }
    if (
      tok.kind === 'ident' &&
      tok.val === 'createElement' &&
      i + 3 < tokens.length &&
      tokens[i + 1].kind === 'punct' &&
      tokens[i + 1].val === '(' &&
      tokens[i + 2].kind === 'str' &&
      unquoteTokenStr(tokens[i + 2]).toLowerCase() === 'canvas'
    ) {
      firstCanvasOffset = tok.offset;
      break;
    }
  }

  if (firstCanvasOffset < 0) return;

  let hasRelease = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind === 'ident' && tok.val === 'useInkCanvasSurface') {
      hasRelease = true;
      break;
    }
    if (
      i + 3 < tokens.length &&
      tok.kind === 'punct' &&
      (tok.val === '.' || tok.val === '?.') &&
      tokens[i + 1].kind === 'ident' &&
      tokens[i + 1].val === 'width' &&
      tokens[i + 2].kind === 'punct' &&
      tokens[i + 2].val === '=' &&
      tokens[i + 3].kind === 'num' &&
      tokens[i + 3].val === '0'
    ) {
      hasRelease = true;
      break;
    }
  }

  if (!hasRelease) {
    const { line, col } = offsetToLineCol(rawText, lineStarts, firstCanvasOffset);
    violations.push(
      `${relFile}:${line}:${col} [CANVAS_GPU_LEAK] Canvas surface created without useInkCanvasSurface or explicit .width = 0 GPU texture release in ${relFile}. Fix: Manage <canvas> via useInkCanvasSurface or explicitly zero canvas.width = 0 and canvas.height = 0 in cleanup/finally.`,
    );
  }
}

function scanDirectWindowScrollListener(relFile, rawText, tokens, lineStarts, violations) {
  for (let i = 0; i + 2 < tokens.length; i += 1) {
    const tok = tokens[i];
    if (
      tok.kind !== 'ident' ||
      tok.val !== 'addEventListener' ||
      tokens[i + 1].kind !== 'punct' ||
      tokens[i + 1].val !== '(' ||
      tokens[i + 2].kind !== 'str' ||
      unquoteTokenStr(tokens[i + 2]) !== 'scroll'
    ) {
      continue;
    }

    let anchorOffset = -1;
    if (i === 0 || !(tokens[i - 1].kind === 'punct' && (tokens[i - 1].val === '.' || tokens[i - 1].val === '?.'))) {
      anchorOffset = tok.offset;
    } else if (i >= 2 && tokens[i - 2].kind === 'ident' && GLOBAL_SCROLL_RECEIVERS.has(tokens[i - 2].val)) {
      anchorOffset = tokens[i - 2].offset;
      if (
        tokens[i - 2].val === 'visualViewport' &&
        i >= 4 &&
        tokens[i - 3].kind === 'punct' &&
        (tokens[i - 3].val === '.' || tokens[i - 3].val === '?.') &&
        tokens[i - 4].kind === 'ident' &&
        GLOBAL_SCROLL_RECEIVERS.has(tokens[i - 4].val)
      ) {
        anchorOffset = tokens[i - 4].offset;
      }
    }

    if (anchorOffset >= 0) {
      const { line, col } = offsetToLineCol(rawText, lineStarts, anchorOffset);
      violations.push(
        `${relFile}:${line}:${col} [DIRECT_WINDOW_SCROLL_LISTENER] Direct window scroll listener bypasses the shared single-rAF viewport scheduler. Fix: Subscribe through blockHostViewportScheduler in apps/web/src/kernel/block-host-scheduler.ts instead of window.addEventListener('scroll', ...).`,
      );
    }
  }
}

export function checkStructuralRedlines(root) {
  const violations = [];
  const hasV22 = fs.existsSync(path.join(root, 'apps/server/v22/server.mjs'));
  const erasure = { columns: new Set(), events: new Set(), pools: new Set() };
  if (hasV22) checkV22Gateway(root, violations);
  if (!hasV22 || fs.existsSync(path.join(root, 'apps/server/src'))) {
    checkCsrfGatewayRedline(root, violations);
    checkErasureRegistryExportRedline(root, violations);
  }

  const allRels = walkAllFiles(root, root).sort();
  for (const relFile of allRels) {
    if (!CODE_EXT_RE.test(relFile) || DECL_EXT_RE.test(relFile)) continue;

    if (TEST_SPEC_FILE_RE.test(relFile)) {
      let rawTest = '';
      try {
        rawTest = fs.readFileSync(path.join(root, relFile), 'utf8');
      } catch {
        continue;
      }
      scanHollowAttemptMock(relFile, rawTest, violations);
      continue;
    }

    if (isTestOrFixturePath(relFile)) continue;
    if (!relFile.startsWith('apps/') && !relFile.startsWith('packages/') && !relFile.startsWith('ops/')) {
      continue;
    }

    let rawText = '';
    try {
      rawText = fs.readFileSync(path.join(root, relFile), 'utf8');
    } catch {
      continue;
    }
    if (hasV22 && /^(?:apps\/server\/v22|packages\/(?:ownclass-l[0-4]|authority-store\/v22))\//.test(relFile)) {
      collectErasureTargets(relFile, stripCommentsOnly(rawText), erasure);
    }
    if (hasGeneratedMarkFirst5(rawText)) continue;

    const { tokens, lineStarts } = tokenizeTypeScriptCode(rawText);

    const serverV22 = relFile.startsWith('apps/server/v22/');
    const workspace = /^apps\/web\/src\/(?:kernel|portals|v22|features\/ink)\//.test(relFile);
    if (
      serverV22 || (relFile.startsWith('apps/server/src/') &&
      relFile.endsWith('.ts') && relFile !== 'apps/server/src/http-boundary.ts')
    ) {
      scanRawBodyParseBypass(relFile, rawText, tokens, lineStarts, violations);
    }

    if (!EXEMPT_DB_COPY_FILES.has(relFile)) {
      scanRawDbCopyFileSync(relFile, rawText, tokens, lineStarts, violations);
    }

    if (serverV22 || (relFile.startsWith('apps/server/src/') && relFile.endsWith('-routes.ts'))) {
      scanHotPathSchemaInit(relFile, rawText, tokens, lineStarts, violations);
    }

    if (serverV22 || (relFile.startsWith('apps/server/src/') && relFile.endsWith('.ts'))) {
      scanReadPathSyncMutation(relFile, rawText, tokens, lineStarts, violations);
    }

    if (workspace) {
      scanKernelLocalStorageWrite(relFile, rawText, tokens, lineStarts, violations);
    }

    if (
      (relFile.startsWith('apps/web/src/') || relFile.startsWith('packages/')) &&
      (relFile.endsWith('.ts') || relFile.endsWith('.tsx'))
    ) {
      scanCanvasGpuLeak(relFile, rawText, tokens, lineStarts, violations);
    }

    if (workspace && relFile !== 'apps/web/src/kernel/block-host-scheduler.ts') {
      scanDirectWindowScrollListener(relFile, rawText, tokens, lineStarts, violations);
    }
  }

  if (hasV22) {
    const file = 'scripts/v22-erasure-policy.json';
    let policy;
    try {
      policy = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    } catch {
      violations.push(`${file}:1:1 [INVALID_ERASURE_POLICY] Fix: 补齐可解析的双库、事件和文件池登记。`);
      return violations;
    }
    for (const { code, target } of validateErasurePolicy(policy, erasure)) {
      violations.push(`${file}:1:1 [${code}] ${target}. Fix: 登记对应处置动作和非空依据。`);
    }
  }
  return violations;
}
