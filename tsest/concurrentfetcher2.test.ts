import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConcurrentFetcher,
  FetchError,
  JsonParseError,
  AbortManager,
  type RequestItem,
} from '../src/concurrentfetcher.ts';

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json; charset=utf-8');
  }
  return new Response(JSON.stringify(body), { status: 200, ...init, headers });
}

function textResponse(body: string, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) {
    headers.set('content-type', 'text/plain; charset=utf-8');
  }
  return new Response(body, { status: 200, ...init, headers });
}

function streamResponse(chunks: Uint8Array[], init: ResponseInit = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, ...init });
}

describe('AbortManager', () => {
  it('creates, aborts, releases, and aborts all signals', () => {
    const manager = new AbortManager();
    const s1 = manager.createSignal('a');
    const s2 = manager.createSignal('b');
    const s3 = manager.createSignal('c');

    manager.abort('a');
    assert.equal(s1.aborted, true);
    assert.equal(s2.aborted, false);

    manager.release('b');
    manager.abortAll();
    assert.equal(s2.aborted, false);
    assert.equal(s3.aborted, true);
  });
});

describe('ConcurrentFetcher', () => {
  const originalFetch = globalThis.fetch;
  let calls: Array<[RequestInfo | URL, RequestInit | undefined]>;
  let fetchHandler: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response> | Response;

  beforeEach(() => {
    calls = [];
    fetchHandler = async () => jsonResponse({});
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push([input, init]);
      return await fetchHandler(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    mock.restoreAll();
    globalThis.fetch = originalFetch;
  });

  describe('constructor validation', () => {
    it('throws on non-array or empty requests', () => {
      assert.throws(
        () => new ConcurrentFetcher(null as unknown as RequestItem[]),
        /Argument is invalid/,
      );
      assert.throws(() => new ConcurrentFetcher([]), /Argument empty/);
    });

    it('throws on missing url, empty requestId, or duplicate ids', () => {
      assert.throws(() => new ConcurrentFetcher([{} as RequestItem]), /Argument missing/);
      assert.throws(
        () => new ConcurrentFetcher([{ url: 'https://a.test', requestId: '' }]),
        /Argument empty/,
      );
      assert.throws(
        () =>
          new ConcurrentFetcher([
            { url: 'https://a.test', requestId: '1' },
            { url: 'https://b.test' }, // collides with generated id "1"
          ]),
        /Duplicate key/,
      );
    });

    it('shallow-copies requests so external array mutations do not affect execution', async () => {
      fetchHandler = async () => jsonResponse({ ok: true });
      const items: RequestItem[] = [{ url: 'https://a.test' }];
      const fetcher = new ConcurrentFetcher(items);
      items.push({ url: 'https://b.test' });

      const results = await fetcher.concurrentFetch();
      assert.equal(results.length, 1);
      assert.equal(calls.length, 1);
    });
  });

  describe('execution, headers, and ordering', () => {
    it('preserves result order regardless of completion order', async () => {
      fetchHandler = async (input) => {
        const url = String(input);
        const delayMs = url.endsWith('/slow') ? 30 : 5;
        await new Promise((r) => setTimeout(r, delayMs));
        return jsonResponse({ url });
      };

      const fetcher = new ConcurrentFetcher([
        { url: 'https://api.test/slow', requestId: 'first' },
        { url: 'https://api.test/fast', requestId: 'second' },
      ]);

      const results = await fetcher.concurrentFetch<{ url: string }>();
      assert.deepEqual(results[0], {
        ok: true,
        id: 'first',
        stamp: results[0].stamp,
        data: { url: 'https://api.test/slow' },
      });
      assert.deepEqual(results[1], {
        ok: true,
        id: 'second',
        stamp: results[1].stamp,
        data: { url: 'https://api.test/fast' },
      });
    });

    it('sets default Accept and JSON Content-Type for string bodies without overriding Request objects', async () => {
      fetchHandler = async () => jsonResponse({ created: true });

      const customReq = new Request('https://api.test/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'raw',
      });

      const fetcher = new ConcurrentFetcher([
        { url: 'https://api.test/items', fetchOptions: { method: 'POST', body: '{"a":1}' } },
        { url: customReq },
      ]);

      await fetcher.concurrentFetch();

      const [, init0] = calls[0];
      const headers0 = new Headers(init0?.headers);
      assert.ok(headers0.get('Accept')?.includes('application/json'));
      assert.equal(headers0.get('Content-Type'), 'application/json; charset=UTF-8');

      const [arg1] = calls[1];
      assert.ok(arg1 instanceof Request);
      assert.equal(arg1.headers.get('Content-Type'), 'text/plain');
    });

    it('rejects concurrent runs on the same instance and validates concurrency', async () => {
      let releaseFetch!: () => void;
      fetchHandler = () =>
        new Promise<Response>((resolve) => {
          releaseFetch = () => resolve(jsonResponse({}));
        });

      const fetcher = new ConcurrentFetcher([{ url: 'https://api.test/1' }]);
      await assert.rejects(
        () => fetcher.concurrentFetch({ concurrency: 0 }),
        /concurrency must be >= 1/,
      );

      const pending = fetcher.concurrentFetch();
      await assert.rejects(() => fetcher.concurrentFetch(), /already running/);
      releaseFetch();
      await pending;
    });

    it('enforces max concurrency limit', async () => {
      let inFlight = 0;
      let maxObserved = 0;

      fetchHandler = async () => {
        inFlight++;
        maxObserved = Math.max(maxObserved, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return jsonResponse({ ok: true });
      };

      const items = Array.from({ length: 6 }, (_, i) => ({ url: `https://api.test/${i}` }));
      const fetcher = new ConcurrentFetcher(items);
      await fetcher.concurrentFetch({ concurrency: 2 });

      assert.equal(maxObserved, 2);
    });
  });

  describe('error handling and parsing', () => {
    it('returns FetchError with truncated body on non-OK HTTP responses and records firstErrorRaised', async () => {
      const longBody = 'x'.repeat(2500);
      fetchHandler = async () => new Response(longBody, { status: 404, statusText: 'Not Found' });

      const fetcher = new ConcurrentFetcher([{ url: 'https://api.test/missing', requestId: 'r1' }]);
      const [res] = await fetcher.concurrentFetch();

      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.ok(res.error instanceof FetchError);
        assert.equal(res.error.status, 404);
        assert.equal(res.error.statusText, 'Not Found');
        assert.equal(res.error.body?.length, 2000);
      }
      assert.equal(fetcher.getErrorRaised()?.id, 'r1');
    });

    it('returns JsonParseError on invalid JSON responses', async () => {
      fetchHandler = async () =>
        new Response('{bad json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });

      const fetcher = new ConcurrentFetcher([{ url: 'https://api.test/bad-json' }]);
      const [res] = await fetcher.concurrentFetch();

      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.ok(res.error instanceof JsonParseError);
      }
    });

    it('isolates exceptions thrown inside user callbacks', async () => {
      const errorSpy = mock.method(console, 'error', () => {});
      fetchHandler = async () => jsonResponse({ value: 42 });

      const fetcher = new ConcurrentFetcher([
        {
          url: 'https://api.test/ok',
          callback: () => {
            throw new Error('callback boom');
          },
        },
      ]);

      const [res] = await fetcher.concurrentFetch({
        progressCallback: () => {
          throw new Error('progress boom');
        },
      });

      assert.equal(res.ok, true);
      if (res.ok) {
        assert.deepEqual(res.data, { value: 42 });
      }
      assert.equal(errorSpy.mock.callCount(), 2);
    });
  });

  describe('retries and backoff', () => {
    it('retries retryable status codes and network TypeErrors with exponential backoff', async () => {
      const queue: Array<() => Promise<Response>> = [
        async () => {
          throw new TypeError('Failed to fetch');
        },
        async () => new Response('Service Unavailable', { status: 503 }),
        async () => jsonResponse({ recovered: true }),
      ];
      fetchHandler = () => queue.shift()!();

      const start = Date.now();
      const fetcher = new ConcurrentFetcher([
        {
          url: 'https://api.test/flaky',
          maxRetries: 2,
          retryDelay: 10,
          retryBackoff: 2,
        },
      ]);

      const [res] = await fetcher.concurrentFetch<{ recovered: boolean }>();
      assert.equal(calls.length, 3);
      assert.ok(Date.now() - start >= 25);
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.deepEqual(res.data, { recovered: true });
      }
    });

    it('honors Retry-After header on 429 responses', async () => {
      let attempt = 0;
      fetchHandler = async () => {
        attempt++;
        if (attempt === 1) {
          return new Response('Too Many Requests', {
            status: 429,
            headers: { 'Retry-After': '0.02' },
          });
        }
        return jsonResponse({ ok: true });
      };

      const start = Date.now();
      const fetcher = new ConcurrentFetcher([
        { url: 'https://api.test/rate-limited', maxRetries: 1, retryDelay: 200 },
      ]);

      const [res] = await fetcher.concurrentFetch();
      const elapsed = Date.now() - start;
      assert.equal(calls.length, 2);
      assert.equal(res.ok, true);
      assert.ok(elapsed < 150, `Expected Retry-After (~20ms) instead of retryDelay (200ms), got ${elapsed}ms`);
    });

    it('does not retry non-idempotent POST requests unless retryNonIdempotent is true', async () => {
      fetchHandler = async () => new Response('Server Error', { status: 500 });

      const noRetryFetcher = new ConcurrentFetcher([
        {
          url: 'https://api.test/submit',
          fetchOptions: { method: 'POST', body: '{}' },
          maxRetries: 2,
          retryDelay: 1,
        },
      ]);
      await noRetryFetcher.concurrentFetch();
      assert.equal(calls.length, 1);

      calls = [];

      const retryFetcher = new ConcurrentFetcher([
        {
          url: 'https://api.test/submit',
          fetchOptions: { method: 'POST', body: '{}' },
          maxRetries: 2,
          retryDelay: 1,
          retryNonIdempotent: true,
        },
      ]);
      await retryFetcher.concurrentFetch();
      assert.equal(calls.length, 3);
    });

    it('clones Request instances on every retry so bodies remain readable', async () => {
      let attempt = 0;
      fetchHandler = async (input) => {
        attempt++;
        if (attempt === 1) {
          return new Response('Err', { status: 502 });
        }
        const text = await (input as Request).text();
        return jsonResponse({ echoed: text });
      };

      const req = new Request('https://api.test/put', { method: 'PUT', body: 'payload' });
      const fetcher = new ConcurrentFetcher([{ url: req, maxRetries: 1, retryDelay: 1 }]);

      const [res] = await fetcher.concurrentFetch<{ echoed: string }>();
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.deepEqual(res.data, { echoed: 'payload' });
      }
    });
  });

  describe('timeouts and cancellation', () => {
    it('aborts request when abortTimeout expires across attempts', async () => {
      fetchHandler = (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });

      const fetcher = new ConcurrentFetcher([{ url: 'https://api.test/hang', abortTimeout: 25 }]);
      const [res] = await fetcher.concurrentFetch();

      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.name, 'TimeoutError');
      }
    });

    it('aborts remaining and queued requests when abortOnError is true', async () => {
      fetchHandler = (input, init) => {
        const url = String(input);
        if (url.endsWith('/fail')) {
          return Promise.resolve(new Response('Boom', { status: 500 }));
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      };

      const fetcher = new ConcurrentFetcher([
        { url: 'https://api.test/fail', requestId: 'bad' },
        { url: 'https://api.test/slow', requestId: 'inflight' },
        { url: 'https://api.test/queued', requestId: 'queued' },
      ]);

      const results = await fetcher.concurrentFetch({ abortOnError: true, concurrency: 2 });
      assert.equal(results.every((r) => !r.ok), true);
    });

    it('supports manual abort(id) for an individual request', async () => {
      fetchHandler = (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });

      const fetcher = new ConcurrentFetcher([{ url: 'https://api.test/1', requestId: 'req-1' }]);
      const promise = fetcher.concurrentFetch();
      fetcher.abort('req-1');

      const [res] = await promise;
      assert.equal(res.ok, false);
    });
  });

  describe('streaming, progress, and cutoffAmount', () => {
    it('reports byte-level progress and decodes JSON when forceReader is enabled', async () => {
      const encoder = new TextEncoder();
      const part1 = encoder.encode('{"hello":');
      const part2 = encoder.encode('"world"}');
      const total = part1.length + part2.length;

      fetchHandler = async () =>
        streamResponse([part1, part2], {
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(total),
          },
        });

      const progressEvents: Array<[string, number, number, number, number]> = [];
      const fetcher = new ConcurrentFetcher([
        { url: 'https://api.test/stream', requestId: 's1', forceReader: true },
      ]);

      const [res] = await fetcher.concurrentFetch<{ hello: string }>({
        progressCallback: (...args) => progressEvents.push(args),
      });

      assert.equal(res.ok, true);
      if (res.ok) {
        assert.deepEqual(res.data, { hello: 'world' });
      }
      assert.deepEqual(progressEvents, [
        ['s1', 0, 0, part1.length, total],
        ['s1', 0, 0, total, total],
        ['s1', 1, 1, 0, 0],
      ]);
    });

    it('returns a Blob when Content-Length exceeds cutoffAmount KB', async () => {
      const payload = 'a'.repeat(2048);
      fetchHandler = async () =>
        textResponse(payload, {
          headers: { 'content-length': String(payload.length) },
        });

      const fetcher = new ConcurrentFetcher([{ url: 'https://api.test/large', cutoffAmount: 1 }]);

      const [res] = await fetcher.concurrentFetch<Blob>();
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.ok(res.data instanceof Blob);
        assert.equal(res.data.size, 2048);
      }
    });

    it('returns a Blob when streamed bytes exceed cutoffAmount without Content-Length header', async () => {
      const chunk = new Uint8Array(1500).fill(65);
      fetchHandler = async () =>
        streamResponse([chunk], {
          headers: { 'content-type': 'text/plain' },
        });

      const fetcher = new ConcurrentFetcher([
        { url: 'https://api.test/chunked-large', forceReader: true, cutoffAmount: 1 },
      ]);

      const [res] = await fetcher.concurrentFetch<Blob>();
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.ok(res.data instanceof Blob);
        assert.equal(res.data.size, 1500);
      }
    });
  });
});
