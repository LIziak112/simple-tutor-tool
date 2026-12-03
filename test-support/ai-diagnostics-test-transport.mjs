// Test preload only. Keep the frozen global-fetch probe and the real loopback
// fixture offline when the app uses Node HTTPS with socket-level DNS checks.
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';

const loopback = process.env.OWNCLASS_TEST_AI_MOCK;
if (loopback) assert.match(loopback, /^http:\/\/127\.0\.0\.1:\d+$/);
const realRequest = https.request;
const realLookup = dns.lookup;
const nativeFetch = globalThis.fetch;

dns.lookup = (host, options, callback) => {
  if (host !== 'private-dns.invalid') return realLookup(host, options, callback);
  assert.equal(options.all, true);
  queueMicrotask(() => callback(null, [{ address: '127.0.0.1', family: 4 }]));
};

https.request = (url, options, callback) => {
  if (url.hostname === 'private-dns.invalid') return realRequest(url, options, callback);
  assert.equal(url.hostname, 'example.invalid', 'All diagnostic fixtures use an offline target.');
  if (loopback) {
    return http.request(new URL(url.pathname, loopback), {
      method: options.method, headers: options.headers, signal: options.signal, agent: false,
    }, callback);
  }

  const outgoing = new EventEmitter();
  outgoing.end = async (body) => {
    try {
      assert.notEqual(globalThis.fetch, nativeFetch, 'The frozen probe must install its offline fetch stub.');
      const result = await globalThis.fetch(url.href, { method: options.method, headers: options.headers, body });
      const response = Readable.from([Buffer.from(await result.arrayBuffer())]);
      response.statusCode = result.status;
      callback(response);
    } catch (error) {
      outgoing.emit('error', error);
    }
  };
  return outgoing;
};

syncBuiltinESMExports();
