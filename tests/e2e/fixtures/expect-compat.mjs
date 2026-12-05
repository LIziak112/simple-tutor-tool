import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { it as nodeIt } from 'node:test';
import { checkpointAndCloseV3Server } from '../../harness/in-process-v3-server.mjs';

function formatEachTitle(template, item) {
  let text = String(template);
  if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
    text = text.replace(/\$([A-Za-z0-9_]+)/g, (m, key) => (key in item ? String(item[key]) : m));
  }
  if (text.includes('%j')) text = text.replace(/%j/g, () => JSON.stringify(item));
  if (text.includes('%s')) text = text.replace(/%s/g, () => String(item));
  return text;
}

export const it = Object.assign(
  (name, optionsOrFn, maybeFn) => {
    if (typeof optionsOrFn === 'function') return nodeIt(name, optionsOrFn);
    return nodeIt(name, optionsOrFn, maybeFn);
  },
  {
    each(cases) {
      return (titleTemplate, fn) => {
        for (const item of cases) {
          const title = formatEachTitle(titleTemplate, item);
          nodeIt(title, async () => fn(item));
        }
      };
    },
  },
);

function assertSubset(actual, expected, message) {
  if (Object.is(actual, expected)) return;
  if (expected === null || typeof expected !== 'object') {
    assert.strictEqual(actual, expected, message);
    return;
  }
  assert.ok(actual !== null && typeof actual === 'object', message || `Expected object matching ${JSON.stringify(expected)}, got ${String(actual)}`);
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), message || 'Expected array');
    assert.strictEqual(actual.length, expected.length, message);
    for (let i = 0; i < expected.length; i += 1) {
      assertSubset(actual[i], expected[i], message);
    }
    return;
  }
  for (const key of Object.keys(expected)) {
    assert.ok(key in actual, message || `Expected key "${key}" in object`);
    assertSubset(actual[key], expected[key], message);
  }
}

function makeMatchers(actual, message, negated = false) {
  return {
    toBe(expected) {
      if (negated) assert.notStrictEqual(actual, expected, message);
      else assert.strictEqual(actual, expected, message);
    },
    toEqual(expected) {
      if (negated) assert.notDeepStrictEqual(actual, expected, message);
      else assert.deepStrictEqual(actual, expected, message);
    },
    toBeNull() {
      if (negated) assert.notStrictEqual(actual, null, message);
      else assert.strictEqual(actual, null, message);
    },
    toBeUndefined() {
      if (negated) assert.notStrictEqual(actual, undefined, message);
      else assert.strictEqual(actual, undefined, message);
    },
    toBeDefined() {
      if (negated) assert.strictEqual(actual, undefined, message);
      else assert.notStrictEqual(actual, undefined, message);
    },
    toBeGreaterThan(num) {
      if (negated) assert.ok(!(actual > num), message || `Expected ${actual} not > ${num}`);
      else assert.ok(actual > num, message || `Expected ${actual} > ${num}`);
    },
    toHaveLength(len) {
      assert.ok(actual != null, message || 'Expected value with length');
      if (negated) assert.notStrictEqual(actual.length, len, message);
      else assert.strictEqual(actual.length, len, message);
    },
    toHaveProperty(prop) {
      const has = actual != null && prop in Object(actual);
      if (negated) assert.strictEqual(has, false, message || `Expected object not to have property "${prop}"`);
      else assert.strictEqual(has, true, message || `Expected object to have property "${prop}"`);
    },
    toContain(sub) {
      let found = false;
      if (typeof actual === 'string') {
        found = actual.includes(String(sub));
      } else if (Array.isArray(actual)) {
        found = actual.some((el) => {
          if (Object.is(el, sub)) return true;
          try {
            assert.deepStrictEqual(el, sub);
            return true;
          } catch {
            return false;
          }
        });
      } else {
        assert.fail(message || `toContain expects string or array, got ${typeof actual}`);
      }
      if (negated) assert.strictEqual(found, false, message || `Expected ${JSON.stringify(actual)} not to contain ${JSON.stringify(sub)}`);
      else assert.strictEqual(found, true, message || `Expected ${JSON.stringify(actual)} to contain ${JSON.stringify(sub)}`);
    },
    toMatchObject(subset) {
      if (negated) {
        let matched = false;
        try {
          assertSubset(actual, subset, message);
          matched = true;
        } catch {
          matched = false;
        }
        assert.strictEqual(matched, false, message || 'Expected object not to match subset');
      } else {
        assertSubset(actual, subset, message);
      }
    },
    toThrow(expectedErr) {
      assert.strictEqual(typeof actual, 'function', 'toThrow expects a function');
      if (negated) {
        assert.doesNotThrow(actual, message);
      } else if (expectedErr !== undefined) {
        assert.throws(actual, expectedErr, message);
      } else {
        assert.throws(actual, message);
      }
    },
  };
}

export function expect(actual, message) {
  return {
    ...makeMatchers(actual, message, false),
    not: makeMatchers(actual, message, true),
    rejects: {
      async toThrow(expectedErr) {
        const fn = typeof actual === 'function' ? actual : () => actual;
        if (expectedErr !== undefined) await assert.rejects(fn, expectedErr, message);
        else await assert.rejects(fn, message);
      },
    },
  };
}

export function createViCompat() {
  const restores = [];
  const envRestores = [];
  return {
    spyOn(target, prop) {
      const hadOwn = Object.prototype.hasOwnProperty.call(target, prop);
      const origDesc = Object.getOwnPropertyDescriptor(target, prop);
      const origVal = target[prop];
      let restored = false;
      const restore = () => {
        if (restored) return;
        restored = true;
        if (hadOwn && origDesc) Object.defineProperty(target, prop, origDesc);
        else {
          delete target[prop];
          if (!hadOwn && target[prop] !== origVal) target[prop] = origVal;
        }
      };
      restores.push(restore);
      const spy = {
        mockImplementation(fn) {
          Object.defineProperty(target, prop, {
            value: fn,
            configurable: true,
            writable: true,
          });
          return spy;
        },
        mockRestore: restore,
      };
      return spy;
    },
    stubEnv(key, value) {
      const had = Object.prototype.hasOwnProperty.call(process.env, key);
      const prev = process.env[key];
      process.env[key] = value;
      envRestores.push(() => {
        if (had) process.env[key] = prev;
        else delete process.env[key];
      });
    },
    restoreAllMocks() {
      while (restores.length > 0) restores.pop()();
    },
    unstubAllEnvs() {
      while (envRestores.length > 0) envRestores.pop()();
    },
  };
}

export function captureEnvKey(key) {
  const had = Object.prototype.hasOwnProperty.call(process.env, key);
  const prev = process.env[key];
  return () => {
    if (had) process.env[key] = prev;
    else delete process.env[key];
  };
}

export function createSeededTemplateCache(prefix, buildFn) {
  let cached = null;
  return async () => {
    if (cached && fs.existsSync(cached.dir)) return cached;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}${process.pid}-${randomUUID().slice(0, 8)}-`));
    process.once('exit', () => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { server, meta } = await buildFn(dir);
    checkpointAndCloseV3Server(server, dir);
    cached = { dir, meta };
    return cached;
  };
}
