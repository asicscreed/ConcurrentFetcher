// Run with:  npx tsx --test concurrentfetcher.test.ts   (Node 20+)
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  ConcurrentFetcher,
  FetchError,
  JsonParseError,
  type ConcurrentFetchResult,
} from '../src/concurrentfetcher.ts';

let server: http.Server;
let base = '';
let hits: Record<string, number> = {};

before(async () => {
  server = http.createServer((req, res) => {
    const p = req.url ?? '';
    hits[p] = (hits[p] ?? 0) + 1;
    switch (p) {
      case '/ok':
        res.setHeader('content-type', 'application/json');
        return void res.end('{"a":1}');
      case '/flaky':
        if (hits[p] < 3) {
          res.statusCode = 503;
          return void res.end('busy');
        }
        res.setHeader('content-type', 'text/plain');
        return void res.end('finally');
      case '/retry-after':
        if (hits[p] < 2) {
          res.statusCode = 429;
          res.setHeader('retry-after', '0');
          return void res.end();
        }
        res.setHeader('content-type', 'text/plain');
        return void res.end('ok');
      case '/404':
        res.statusCode = 404;
        return void res.end('nope body');
      case '/always503':
        res.statusCode = 503;
        return void res.end();
      case '/badjson':
        res.setHeader('content-type', 'application/json');
        return void res.end('{oops');
      case '/big':
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ x: 'y'.repeat(5000) }));
      case '/utf8':
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        return void res.end('håbløs ✓');
      case '/hang':
        return void setTimeout(() => res.end('late'), 2000);
      case '/short':
        return void setTimeout(() => {
          res.setHeader('content-type', 'text/plain');
          res.end('s');
        }, 150);
      default:
        res.statusCode = 500;
        return void res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  hits = {};
});

function failure(r: ConcurrentFetchResult) {
  assert.equal(r.ok, false);
  if (r.ok) throw new Error('unreachable');
  return r;
}

test('retries with the default status ranges', async () => {
  const [r] = await new ConcurrentFetcher([
    { url: base + '/flaky', maxRetries: 3, retryDelay: 10 },
  ]).concurrentFetch();
  assert.equal(r.ok && r.data, 'finally');
  assert.equal(hits['/flaky'], 3);
});

test('honors Retry-After over retryDelay', async () => {
  const t0 = Date.now();
  const [r] = await new ConcurrentFetcher([
    { url: base + '/retry-after', maxRetries: 2, retryDelay: 5000 },
  ]).concurrentFetch();
  assert.equal(r.ok, true);
  assert.ok(Date.now() - t0 < 2000);
});

test('retries network failures, then reports the TypeError', async () => {
  const [r] = await new ConcurrentFetcher([
    { url: 'http://127.0.0.1:1/x', maxRetries: 2, retryDelay: 5 },
  ]).concurrentFetch();
  assert.ok(failure(r).error instanceof TypeError);
});

test('does not retry 4xx; FetchError carries status and body', async () => {
  const [r] = await new ConcurrentFetcher([
    { url: base + '/404', maxRetries: 3, retryDelay: 5 },
  ]).concurrentFetch();
  const { error } = failure(r);
  assert.ok(error instanceof FetchError);
  assert.equal(error.status, 404);
  assert.equal(error.body, 'nope body');
  assert.equal(hits['/404'], 1);
});

test('POST is only retried with retryNonIdempotent', async () => {
  const post = { method: 'POST', body: '{}' };
  await new ConcurrentFetcher([
    { url: base + '/always503', fetchOptions: post, maxRetries: 2, retryDelay: 5 },
  ]).concurrentFetch();
  assert.equal(hits['/always503'], 1);

  await new ConcurrentFetcher([
    { url: base + '/always503', fetchOptions: post, maxRetries: 2, retryDelay: 5, retryNonIdempotent: true },
  ]).concurrentFetch();
  assert.equal(hits['/always503'], 4);
});

test('a Request keeps its own method and body', async () => {
  const [r] = await new ConcurrentFetcher([
    { url: new Request(base + '/ok', { method: 'POST', body: '{}' }) },
  ]).concurrentFetch();
  assert.equal(r.ok, true);
});

test('a caller-supplied signal still combines with abort handling', async () => {
  const own = new AbortController();
  const f = new ConcurrentFetcher([{ url: base + '/hang', fetchOptions: { signal: own.signal } }]);
  setTimeout(() => own.abort(), 50);
  const [r] = await f.concurrentFetch();
  failure(r);
  const f2 = new ConcurrentFetcher([{ url: base + '/hang', fetchOptions: { signal: new AbortController().signal } }]);
  setTimeout(() => f2.abortAll(), 50);
  failure((await f2.concurrentFetch())[0]);
});

test('invalid JSON becomes JsonParseError on both read paths', async () => {
  const rs = await new ConcurrentFetcher([
    { url: base + '/badjson' },
    { url: base + '/badjson', forceReader: true },
  ]).concurrentFetch();
  for (const r of rs) assert.ok(failure(r).error instanceof JsonParseError);
});

test('cutoffAmount yields a Blob without forceReader; forceReader yields parsed JSON', async () => {
  const [a, b] = await new ConcurrentFetcher([
    { url: base + '/big', cutoffAmount: 1 },
    { url: base + '/big', forceReader: true },
  ]).concurrentFetch();
  assert.ok(a.ok && a.data instanceof Blob);
  assert.equal(b.ok && (b.data as { x: string }).x.length, 5000);
});

test('reports progress in bytes and decodes the charset', async () => {
  let lastBytes = 0;
  const [r] = await new ConcurrentFetcher([{ url: base + '/utf8', forceReader: true }]).concurrentFetch({
    progressCallback: (_id, _c, _t, bytes) => {
      if (bytes) lastBytes = bytes;
    },
  });
  assert.equal(r.ok && r.data, 'håbløs ✓');
  assert.equal(lastBytes, Buffer.byteLength('håbløs ✓'));
});

test('abortTimeout produces a TimeoutError', async () => {
  const [r] = await new ConcurrentFetcher([{ url: base + '/hang', abortTimeout: 100 }]).concurrentFetch();
  assert.equal(failure(r).error.name, 'TimeoutError');
});

test('abortOnError aborts running and not-yet-started requests', async () => {
  const f = new ConcurrentFetcher([{ url: base + '/404' }, { url: base + '/hang' }, { url: base + '/hang' }]);
  const t0 = Date.now();
  const rs = await f.concurrentFetch({ abortOnError: true, concurrency: 2 });
  assert.ok(Date.now() - t0 < 1500);
  assert.ok(rs.slice(1).every((r) => !r.ok));
  assert.equal(f.getErrorRaised()?.id, '0');
});

test('without abortOnError, progress continues after an error', async () => {
  let completions = 0;
  await new ConcurrentFetcher([{ url: base + '/404' }, { url: base + '/short' }]).concurrentFetch({
    progressCallback: (_id, _c, total) => {
      if (total) completions++;
    },
  });
  assert.equal(completions, 2);
});

test('concurrency limit is respected', async () => {
  const original = globalThis.fetch;
  let active = 0;
  let peak = 0;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    active++;
    peak = Math.max(peak, active);
    try {
      return await original(...args);
    } finally {
      active--;
    }
  }) as typeof fetch;
  try {
    await new ConcurrentFetcher(Array.from({ length: 6 }, () => ({ url: base + '/short' }))).concurrentFetch({
      concurrency: 2,
    });
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(peak, 2);
});

test('retry delays are abortable', async () => {
  const f = new ConcurrentFetcher([{ url: base + '/always503', maxRetries: 3, retryDelay: 10_000 }]);
  setTimeout(() => f.abortAll(), 100);
  const t0 = Date.now();
  failure((await f.concurrentFetch())[0]);
  assert.ok(Date.now() - t0 < 1500);
});

test('retryJitter keeps delays within 50-100% of the base', async () => {
  const t0 = Date.now();
  await new ConcurrentFetcher([
    { url: base + '/flaky', maxRetries: 3, retryDelay: 200, retryJitter: true },
  ]).concurrentFetch();
  const elapsed = Date.now() - t0; // two retries: between 200 ms and 400 ms (plus request overhead)
  assert.ok(elapsed >= 190 && elapsed < 1000, `elapsed ${elapsed}`);
});

test('constructor rejects duplicate ids, including collisions with generated ids', () => {
  assert.throws(() => new ConcurrentFetcher([{ url: 'a' }, { url: 'b', requestId: '0' }]), /Duplicate key/);
  assert.throws(
    () => new ConcurrentFetcher([{ url: 'a', requestId: 'x' }, { url: 'b', requestId: 'x' }]),
    /Duplicate key/,
  );
});

test('a second concurrentFetch on a running instance is rejected', async () => {
  const f = new ConcurrentFetcher([{ url: base + '/short' }]);
  const first = f.concurrentFetch();
  await assert.rejects(() => f.concurrentFetch(), /already running/);
  await first;
});
