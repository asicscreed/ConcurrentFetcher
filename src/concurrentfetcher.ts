/**
 * FetchError encapsulates a non-OK HTTP response.
 */
export class FetchError extends Error {
  url: string | URL | Request;
  status: number;
  statusText: string;
  /** Response headers (useful for e.g. Retry-After, X-Request-Id). */
  headers?: Headers;
  /** (Truncated) response body text, when it could be read. APIs often put the real error message here. */
  body?: string;
  /** Parsed Retry-After header (429/503 only), in ms. */
  retryAfterMs?: number;

  /**
   * @param {string} message - The Fetch request error message
   * @param {string | URL | Request} url - The url request that failed
   * @param {number} status - The http error status
   * @param {FetchErrorDetails} details - (optional) extra response details
   */
  constructor(
    message: string,
    url: string | URL | Request,
    status: number,
    details: FetchErrorDetails = {},
  ) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype); // safe for ES5 targets
    this.name = 'FetchError'; // literal on purpose: constructor.name breaks when minified
    this.url = url;
    this.status = status;
    this.statusText = details.statusText ?? '';
    this.headers = details.headers;
    this.body = details.body;
    this.retryAfterMs = details.retryAfterMs;
  }
}

export interface FetchErrorDetails {
  statusText?: string;
  headers?: Headers;
  body?: string;
  retryAfterMs?: number;
}

/**
 * JsonParseError encapsulates JSON parse errors.
 */
export class JsonParseError extends SyntaxError {
  url: string | URL | Request;

  /**
   * @param {string} message - The JSON parse error message
   * @param {string | URL | Request} url - The url request that failed
   */
  constructor(message: string, url: string | URL | Request) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'JsonParseError';
    this.url = url;
  }
}

/**
 * AbortManager handles several AbortControllers, one per unique id.
 * @see AbortController {@link https://developer.mozilla.org/en-US/docs/Web/API/AbortController}
 */
export class AbortManager {
  private controllers = new Map<string, AbortController>();

  /**
   * Creates a new AbortController for the given unique id.
   * An existing controller with the same id is replaced (not aborted).
   *
   * @param {string} uniqueId - Unique Id (or identifier)
   * @returns {AbortSignal} - This signal can be passed to the asynchronous request.
   */
  createSignal(uniqueId: string): AbortSignal {
    const controller = new AbortController();
    this.controllers.set(uniqueId, controller);
    return controller.signal;
  }

  /**
   * Aborts the operation associated with the unique id.
   */
  abort(uniqueId: string): void {
    const controller = this.controllers.get(uniqueId);
    if (controller) {
      controller.abort();
      this.controllers.delete(uniqueId);
    }
  }

  /**
   * Forgets the controller for a finished request (does not abort it).
   */
  release(uniqueId: string): void {
    this.controllers.delete(uniqueId);
  }

  /**
   * Aborts all running and pending requests.
   */
  abortAll(): void {
    this.controllers.forEach((controller) => controller.abort());
    this.controllers.clear();
  }
}

/** Inclusive [min, max] HTTP status range. */
export type StatusRange = readonly [number, number];

export type ResponseCallback = (
  uniqueId: string,
  data: unknown,
  error: Error | null,
  abortManager: AbortManager,
) => void;

export type ProgressCallback = (
  uniqueId: string,
  completedRequestCount: number,
  totalRequestCount: number,
  completedByteCount: number,
  totalByteCount: number,
) => void;

/** @deprecated use ResponseCallback */
export type myCallback = ResponseCallback;
/** @deprecated use ProgressCallback */
export type myprogressCallback = ProgressCallback;

export interface RequestItem {
  url: string | URL | Request;
  fetchOptions?: RequestInit;
  callback?: ResponseCallback;
  requestId?: string;
  maxRetries?: number;
  statusCodesToRetry?: readonly StatusRange[];
  retryDelay?: number;
  /** Multiplier applied to retryDelay per attempt (delay = retryDelay * retryBackoff ** attempt). Defaults to 1 (fixed delay). */
  retryBackoff?: number;
  /** Randomize each computed retry delay between 50% and 100% to avoid thundering herds. Defaults to false. Not applied to Retry-After. */
  retryJitter?: boolean;
  /** Allow retrying POST/PATCH (non-idempotent) requests. Defaults to false. */
  retryNonIdempotent?: boolean;
  abortTimeout?: number;
  forceReader?: boolean;
  cutoffAmount?: number;
}

export interface ConcurrentFetchOptions {
  progressCallback?: ProgressCallback;
  abortOnError?: boolean;
  /** Maximum number of requests in flight at once. Defaults to unlimited. */
  concurrency?: number;
}

export interface ConcurrentFetchSuccess<T = unknown> {
  ok: true;
  id: string;
  stamp: number;
  data: T;
}

export interface ConcurrentFetchFailure {
  ok: false;
  id: string;
  stamp: number;
  error: Error;
  message: string;
}

export type ConcurrentFetchResult<T = unknown> =
  | ConcurrentFetchSuccess<T>
  | ConcurrentFetchFailure;

/** @deprecated use ConcurrentFetchResult */
export type ConcurrentFetchResponse = ConcurrentFetchResult;

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

const DEFAULT_RETRY_RANGES: readonly StatusRange[] = [
  [429, 429],
  [500, 599],
];
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'TRACE']);
const DEFAULT_ACCEPT = 'application/json, text/*;q=0.9, */*;q=0.8';
const JSON_CONTENT_TYPE = /^application\/(?:[\w.-]+\+)?json(?=$|[;\s])/i;
const MAX_ERROR_BODY_CHARS = 2000;
const MAX_RETRY_AFTER_MS = 60_000;

interface ResolvedRequest {
  id: string;
  url: string | URL | Request;
  init: RequestInit;
  signal: AbortSignal;
  method: string;
  maxRetries: number;
  statusCodesToRetry: readonly StatusRange[];
  retryDelay: number;
  retryBackoff: number;
  retryJitter: boolean;
  retryNonIdempotent: boolean;
  forceReader: boolean;
  cutoffAmount: number;
  progressCallback?: ProgressCallback;
}

interface RunState {
  total: number;
  completed: number;
  /** True only when abortOnError was enabled and has been triggered. */
  aborted: boolean;
  abortOnError: boolean;
  progressCallback?: ProgressCallback;
}

interface ChunkReadResult {
  chunks: Uint8Array[];
  exceededCutoff: boolean;
}

function isRequest(url: unknown): url is Request {
  return typeof Request !== 'undefined' && url instanceof Request;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function getAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function safeCall(label: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    console.error(`${label} failed:`, err);
  }
}

/** AbortSignal.any with a fallback for older runtimes. */
function anySignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(signals);
  }
  const controller = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}

/** Parses a Retry-After header (seconds or HTTP date) into ms, capped. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  let ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  if (!Number.isFinite(ms)) return undefined;
  ms = Math.max(0, ms);
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

function inRanges(status: number, ranges: readonly StatusRange[]): boolean {
  return ranges.some(([min, max]) => status >= min && status <= max);
}

/**
 * ConcurrentFetcher manages concurrent fetch requests, retries and cancellation.
 *
 * Built upon:
 * - Fetch API {@link https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API}
 * - AbortController {@link https://developer.mozilla.org/en-US/docs/Web/API/AbortController}
 */
export class ConcurrentFetcher {
  private readonly requests: RequestItem[];
  private readonly ids: string[];
  private readonly abortManager = new AbortManager();
  private firstErrorRaised: ConcurrentFetchFailure | null = null;
  private running = false;

  /**
   * @param {RequestItem[]} requests - An array of:
   * - url: a string, a URL object or a Request instance.
   * - (optional) fetchOptions: options passed to fetch(). Your `signal` (if any) is combined with
   *   the internal abort/timeout signals. `headers` are merged over the defaults (see below).
   * - (optional) callback: called per request with (uniqueId, data, error, abortManager).
   *   The result is ALSO included in the returned array.
   * - (optional) requestId: must be unique. Generated from the index if not given.
   * - (optional) maxRetries: retries after the first attempt. Defaults to 0 (no retries).
   *   Network failures (fetch() rejecting with a TypeError) are retried as well as the status codes below.
   * - (optional) statusCodesToRetry: inclusive [min, max] ranges. Defaults to [[429, 429], [500, 599]].
   * - (optional) retryDelay: delay in ms between retries. Defaults to 1000.
   *   A Retry-After header (429/503) takes precedence (capped at 60 s).
   * - (optional) retryBackoff: multiplier per attempt. Defaults to 1 (fixed delay).
   * - (optional) retryJitter: randomize the computed delay (50-100%). Defaults to false.
   * - (optional) retryNonIdempotent: allow retrying POST/PATCH. Defaults to false.
   * - (optional) abortTimeout: aborts the request after this time in ms. Covers ALL attempts and delays.
   * - (optional) forceReader: read response.body in chunks (enables byte-level progress).
   *   JSON is still parsed; text is decoded using the response charset (default UTF-8).
   * - (optional) cutoffAmount: when response size exceeds this many KB (checked against Content-Length
   *   and, when streaming, cumulative bytes read), the body is returned as a Blob (also for text/json!).
   *   Independent of forceReader. Defaults to 0 (off).
   *
   * Default headers (only when `url` is not a Request): `Accept: application/json, text/*;q=0.9, *\/*;q=0.8`,
   * plus `Content-Type: application/json; charset=UTF-8` when the body is a string and no Content-Type is set.
   * For FormData/URLSearchParams/Blob bodies the browser sets Content-Type itself.
   */
  constructor(requests: RequestItem[]) {
    if (!Array.isArray(requests)) {
      throw this.commonError('InvalidArgument', 'requests');
    }
    if (requests.length < 1) {
      throw this.commonError('ArgumentEmpty', 'requests');
    }
    const seen = new Set<string>();
    this.ids = requests.map((request, index) => {
      if (!request || request.url === undefined || request.url === null) {
        throw this.commonError('ArgumentMissing', `requests[${index}].url`);
      }
      if (request.requestId === '') {
        throw this.commonError('ArgumentEmpty', `requests[${index}].requestId`);
      }
      // ids are compared as strings, so requestId "1" on item 0 collides with the generated id of item 1.
      const id = request.requestId ?? String(index);
      if (seen.has(id)) {
        throw this.commonError('DuplicateKey', 'requestId = ' + id);
      }
      seen.add(id);
      return id;
    });
    this.requests = [...requests]; // shallow copy: later mutation of the caller's array has no effect
  }

  /**
   * Performs all requests and resolves when every request has settled.
   * Never rejects because of a failing request: inspect `ok` on each result.
   * Results are in the same order as the requests.
   *
   * progressCallback(uniqueId, completedRequestCount, totalRequestCount, completedByteCount, totalByteCount):
   * - request completion: (id, completed, total, 0, 0)
   * - chunk reading:      (id, 0, 0, bytesRead, totalBytes) - totalBytes can be 0 (unknown / compressed).
   *
   * abortOnError: abort everything on the first error. Requests not yet started fail with an AbortError.
   * concurrency:  max number of requests in flight. Defaults to unlimited.
   */
  async concurrentFetch<T = unknown>({
    progressCallback,
    abortOnError = false,
    concurrency = Infinity,
  }: ConcurrentFetchOptions = {}): Promise<ConcurrentFetchResult<T>[]> {
    if (this.running) {
      throw this.commonError('InvalidOperation', 'concurrentFetch is already running on this instance');
    }
    if (!(concurrency >= 1)) {
      throw this.commonError('ValueError', 'concurrency must be >= 1');
    }
    this.running = true;
    this.firstErrorRaised = null;

    try {
      const total = this.requests.length;
      const run: RunState = { total, completed: 0, aborted: false, abortOnError, progressCallback };
      // Create every controller up front, so abort(id)/abortAll() also reach requests still waiting for a slot.
      const signals = this.ids.map((id) => this.abortManager.createSignal(id));
      const results = new Array<ConcurrentFetchResult<T>>(total);

      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < total) {
          const index = next++;
          results[index] = (await this.runOne(index, signals[index], run)) as ConcurrentFetchResult<T>;
        }
      };
      const workerCount = Math.min(Math.floor(concurrency), total);
      await Promise.all(Array.from({ length: workerCount }, worker));
      return results;
    } finally {
      this.running = false;
    }
  }

  /**
   * Runs a single request. Never throws: returns a result object.
   */
  private async runOne(
    index: number,
    managerSignal: AbortSignal,
    run: RunState,
  ): Promise<ConcurrentFetchResult> {
    const request = this.requests[index];
    const id = this.ids[index];
    const {
      url,
      fetchOptions = {},
      callback,
      maxRetries = 0,
      statusCodesToRetry = DEFAULT_RETRY_RANGES,
      retryDelay = 1000,
      retryBackoff = 1,
      retryJitter = false,
      retryNonIdempotent = false,
      abortTimeout = 0,
      forceReader = false,
      cutoffAmount = 0,
    } = request;

    const signals: AbortSignal[] = [managerSignal];
    const timeoutController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (abortTimeout > 0) {
      signals.push(timeoutController.signal);
      timer = setTimeout(
        () =>
          timeoutController.abort(
            new DOMException(`Request timed out after ${abortTimeout} ms`, 'TimeoutError'),
          ),
        abortTimeout,
      );
    }
    if (fetchOptions.signal) signals.push(fetchOptions.signal);
    if (isRequest(url)) signals.push(url.signal);
    const signal = signals.length > 1 ? anySignal(signals) : managerSignal;

    const resolved: ResolvedRequest = {
      id,
      url,
      init: this.buildInit(url, fetchOptions, signal),
      signal,
      method: (fetchOptions.method ?? (isRequest(url) ? url.method : 'GET')).toUpperCase(),
      maxRetries,
      statusCodesToRetry,
      retryDelay,
      retryBackoff,
      retryJitter,
      retryNonIdempotent,
      forceReader,
      cutoffAmount,
      progressCallback: run.progressCallback,
    };

    let result: ConcurrentFetchResult;
    try {
      const data = await this.executeRequest(resolved);
      result = { ok: true, id, stamp: Date.now(), data };
      if (callback) {
        safeCall('Callback', () => callback(id, data, null, this.abortManager));
      }
    } catch (err) {
      const error = toError(err);
      result = { ok: false, id, stamp: Date.now(), error, message: error.message || 'Error' };
      if (!this.firstErrorRaised) {
        this.firstErrorRaised = result;
      }
      if (callback) {
        safeCall('Callback', () => callback(id, null, error, this.abortManager));
      }
      if (run.abortOnError && !run.aborted) {
        run.aborted = true;
        this.abortAll();
      }
    } finally {
      clearTimeout(timer);
      this.abortManager.release(id);
      run.completed++;
      if (run.progressCallback && !run.aborted) {
        const cb = run.progressCallback;
        safeCall('ProgressCallback', () => cb(id, run.completed, run.total, 0, 0));
      }
    }
    return result;
  }

  /**
   * Builds the RequestInit. Defaults are only applied for string/URL targets; a Request keeps its own
   * method, headers and body unless fetchOptions explicitly override them.
   */
  private buildInit(
    url: string | URL | Request,
    fetchOptions: RequestInit,
    signal: AbortSignal,
  ): RequestInit {
    const init: RequestInit = { ...fetchOptions, signal };
    if (!isRequest(url)) {
      const headers = new Headers({ Accept: DEFAULT_ACCEPT });
      new Headers(fetchOptions.headers).forEach((value, key) => headers.set(key, value));
      if (typeof fetchOptions.body === 'string' && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json; charset=UTF-8');
      }
      init.headers = headers;
    }
    return init;
  }

  /**
   * One request including retries (loop based, with abortable delays).
   */
  private async executeRequest(req: ResolvedRequest): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      if (req.signal.aborted) {
        throw getAbortReason(req.signal);
      }
      let failure: unknown;
      let isNetworkFailure = false;
      try {
        let response: Response;
        try {
          // A Request body can only be consumed once, so every attempt gets its own clone.
          response = await fetch(isRequest(req.url) ? req.url.clone() : req.url, req.init);
        } catch (err) {
          isNetworkFailure = err instanceof TypeError;
          throw err;
        }
        if (response.ok) {
          return await this.readBody(response, req);
        }
        throw await this.toFetchError(response, req.url);
      } catch (err) {
        failure = err;
      }

      if (!this.isRetryable(failure, isNetworkFailure, attempt, req)) {
        throw failure;
      }
      await this.delay(this.retryDelayFor(failure, attempt, req), req.signal);
    }
  }

  private isRetryable(
    failure: unknown,
    isNetworkFailure: boolean,
    attempt: number,
    req: ResolvedRequest,
  ): boolean {
    if (req.signal.aborted || attempt >= req.maxRetries) {
      return false;
    }
    if (!req.retryNonIdempotent && !IDEMPOTENT_METHODS.has(req.method)) {
      return false;
    }
    if (failure instanceof FetchError) {
      return inRanges(failure.status, req.statusCodesToRetry);
    }
    return isNetworkFailure;
  }

  private retryDelayFor(failure: unknown, attempt: number, req: ResolvedRequest): number {
    if (failure instanceof FetchError && failure.retryAfterMs !== undefined) {
      return failure.retryAfterMs;
    }
    const delay = req.retryDelay * req.retryBackoff ** attempt;
    return req.retryJitter ? delay * (0.5 + Math.random() * 0.5) : delay;
  }

  /** Delay that rejects immediately when the signal aborts. */
  private delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(getAbortReason(signal));
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(getAbortReason(signal));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Builds a FetchError. Reading the body also releases the connection.
   */
  private async toFetchError(response: Response, url: string | URL | Request): Promise<FetchError> {
    let body: string | undefined;
    try {
      body = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS);
    } catch {
      // aborted or unreadable: the status is what matters
    }
    const retryAfterMs =
      response.status === 429 || response.status === 503
        ? parseRetryAfter(response.headers.get('retry-after'))
        : undefined;
    return new FetchError('Fetch HTTP error! status: ' + response.status, url, response.status, {
      statusText: response.statusText,
      headers: response.headers,
      body,
      retryAfterMs,
    });
  }

  /**
   * Reads the response body as json, text or blob.
   * - Reader mode (forceReader, or size > cutoffAmount KB) reads chunks and reports byte progress.
   * - Over the cutoff, the result is a Blob regardless of content type.
   */
  private async readBody(response: Response, req: ResolvedRequest): Promise<unknown> {
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const declared = Number(response.headers.get('content-length'));
    const contentLength = Number.isFinite(declared) && declared > 0 ? declared : 0;
    // With Content-Encoding the header is the compressed size, but we count decoded bytes.
    const encoding = response.headers.get('content-encoding');
    const progressTotal = encoding && encoding.toLowerCase() !== 'identity' ? 0 : contentLength;

    const isJson = JSON_CONTENT_TYPE.test(contentType);
    const isText = !isJson && contentType.includes('text/');
    const cutoffBytes = req.cutoffAmount > 0 ? req.cutoffAmount * 1024 : 0;
    const overCutoffByHeader = cutoffBytes > 0 && contentLength > cutoffBytes;

    if (response.body === null || !(req.forceReader || overCutoffByHeader)) {
      return this.readDirect(response, req.url, contentType, isJson, isText);
    }

    const { chunks, exceededCutoff } = await this.readChunks(
      response.body,
      req,
      progressTotal,
      cutoffBytes,
    );
    if (overCutoffByHeader || exceededCutoff || !(isJson || isText)) {
      return new Blob(chunks as BlobPart[], { type: contentType });
    }
    const text = this.decode(chunks, contentType);
    return isJson ? this.parseJson(text, req.url) : text;
  }

  private async readDirect(
    response: Response,
    url: string | URL | Request,
    contentType: string,
    isJson: boolean,
    isText: boolean,
  ): Promise<unknown> {
    if (isJson) {
      const text = await response.text();
      return this.parseJson(text, url);
    }
    return isText ? response.text() : response.blob();
  }

  private parseJson(text: string, url: string | URL | Request): unknown {
    try {
      return JSON.parse(text);
    } catch (err) {
      throw err instanceof SyntaxError ? new JsonParseError(err.message, url) : err;
    }
  }

  private async readChunks(
    body: ReadableStream<Uint8Array>,
    req: ResolvedRequest,
    totalBytes: number,
    cutoffBytes: number,
  ): Promise<ChunkReadResult> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    let exceededCutoff = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length; // bytes, not characters
        if (cutoffBytes > 0 && received > cutoffBytes) {
          exceededCutoff = true;
        }
        const cb = req.progressCallback;
        if (cb) {
          const bytes = received;
          safeCall('ProgressCallback', () => cb(req.id, 0, 0, bytes, totalBytes));
        }
      }
      return { chunks, exceededCutoff };
    } catch (err) {
      await reader.cancel(err).catch(() => undefined);
      throw err;
    } finally {
      reader.releaseLock();
    }
  }

  private decode(chunks: Uint8Array[], contentType: string): string {
    const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1] ?? 'utf-8';
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder(charset);
    } catch {
      decoder = new TextDecoder('utf-8'); // unknown label
    }
    let text = '';
    for (const chunk of chunks) {
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  }

  /**
   * Returns the first error raised during the last concurrentFetch() - or null.
   */
  getErrorRaised(): ConcurrentFetchFailure | null {
    return this.firstErrorRaised;
  }

  /**
   * Calls AbortManager.abort() - see {@link AbortManager}
   */
  abort(uniqueId: string): void {
    this.abortManager.abort(uniqueId);
  }

  /**
   * Calls AbortManager.abortAll() - see {@link AbortManager}
   */
  abortAll(): void {
    this.abortManager.abortAll();
  }

  private commonError(errorType: string, message: string): Error {
    const prefixes: Record<string, string> = {
      ArgumentEmpty: 'Argument empty: ',
      ArgumentMissing: 'Argument missing: ',
      InvalidArgument: 'Argument is invalid: ',
      DuplicateKey: 'Duplicate key: ',
      ValueError: 'Value error: ',
      InvalidOperation: 'Invalid operation: ',
    };
    const error = new Error((prefixes[errorType] ?? '') + message);
    error.name = errorType;
    return error;
  }
}
