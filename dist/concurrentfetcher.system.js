System.register('ConcurrentFetcher', [], (function (exports) {
    'use strict';
    return {
        execute: (function () {

            /**
             * FetchError encapsulates a non-OK HTTP response.
             */
            class FetchError extends Error {
                /**
                 * @param {string} message - The Fetch request error message
                 * @param {string | URL | Request} url - The url request that failed
                 * @param {number} status - The http error status
                 * @param {FetchErrorDetails} details - (optional) extra response details
                 */
                constructor(message, url, status, details = {}) {
                    var _a;
                    super(message);
                    Object.setPrototypeOf(this, new.target.prototype); // safe for ES5 targets
                    this.name = 'FetchError'; // literal on purpose: constructor.name breaks when minified
                    this.url = url;
                    this.status = status;
                    this.statusText = (_a = details.statusText) !== null && _a !== void 0 ? _a : '';
                    this.headers = details.headers;
                    this.body = details.body;
                    this.retryAfterMs = details.retryAfterMs;
                }
            } exports("FetchError", FetchError);
            /**
             * JsonParseError encapsulates JSON parse errors.
             */
            class JsonParseError extends SyntaxError {
                /**
                 * @param {string} message - The JSON parse error message
                 * @param {string | URL | Request} url - The url request that failed
                 */
                constructor(message, url) {
                    super(message);
                    Object.setPrototypeOf(this, new.target.prototype);
                    this.name = 'JsonParseError';
                    this.url = url;
                }
            } exports("JsonParseError", JsonParseError);
            /**
             * AbortManager handles several AbortControllers, one per unique id.
             * @see AbortController {@link https://developer.mozilla.org/en-US/docs/Web/API/AbortController}
             */
            class AbortManager {
                constructor() {
                    this.controllers = new Map();
                }
                /**
                 * Creates a new AbortController for the given unique id.
                 * An existing controller with the same id is replaced (not aborted).
                 *
                 * @param {string} uniqueId - Unique Id (or identifier)
                 * @returns {AbortSignal} - This signal can be passed to the asynchronous request.
                 */
                createSignal(uniqueId) {
                    const controller = new AbortController();
                    this.controllers.set(uniqueId, controller);
                    return controller.signal;
                }
                /**
                 * Aborts the operation associated with the unique id.
                 */
                abort(uniqueId) {
                    const controller = this.controllers.get(uniqueId);
                    if (controller) {
                        controller.abort();
                        this.controllers.delete(uniqueId);
                    }
                }
                /**
                 * Forgets the controller for a finished request (does not abort it).
                 */
                release(uniqueId) {
                    this.controllers.delete(uniqueId);
                }
                /**
                 * Aborts all running and pending requests.
                 */
                abortAll() {
                    this.controllers.forEach((controller) => controller.abort());
                    this.controllers.clear();
                }
            } exports("AbortManager", AbortManager);
            // ---------------------------------------------------------------------------
            // Internals
            // ---------------------------------------------------------------------------
            const DEFAULT_RETRY_RANGES = [
                [429, 429],
                [500, 599],
            ];
            const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'TRACE']);
            const DEFAULT_ACCEPT = 'application/json, text/*;q=0.9, */*;q=0.8';
            const JSON_CONTENT_TYPE = /^application\/(?:[\w.-]+\+)?json(?=$|[;\s])/i;
            const MAX_ERROR_BODY_CHARS = 2000;
            const MAX_RETRY_AFTER_MS = 60000;
            function isRequest(url) {
                return typeof Request !== 'undefined' && url instanceof Request;
            }
            function toError(err) {
                return err instanceof Error ? err : new Error(String(err));
            }
            function getAbortReason(signal) {
                var _a;
                return (_a = signal.reason) !== null && _a !== void 0 ? _a : new DOMException('Aborted', 'AbortError');
            }
            function safeCall(label, fn) {
                try {
                    fn();
                }
                catch (err) {
                    console.error(`${label} failed:`, err);
                }
            }
            /** AbortSignal.any with a fallback for older runtimes. */
            function anySignal(signals) {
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
            function parseRetryAfter(value) {
                if (!value)
                    return undefined;
                const seconds = Number(value);
                let ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
                if (!Number.isFinite(ms))
                    return undefined;
                ms = Math.max(0, ms);
                return Math.min(ms, MAX_RETRY_AFTER_MS);
            }
            function inRanges(status, ranges) {
                return ranges.some(([min, max]) => status >= min && status <= max);
            }
            /**
             * ConcurrentFetcher manages concurrent fetch requests, retries and cancellation.
             *
             * Built upon:
             * - Fetch API {@link https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API}
             * - AbortController {@link https://developer.mozilla.org/en-US/docs/Web/API/AbortController}
             */
            class ConcurrentFetcher {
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
                constructor(requests) {
                    this.abortManager = new AbortManager();
                    this.firstErrorRaised = null;
                    this.running = false;
                    if (!Array.isArray(requests)) {
                        throw this.commonError('InvalidArgument', 'requests');
                    }
                    if (requests.length < 1) {
                        throw this.commonError('ArgumentEmpty', 'requests');
                    }
                    const seen = new Set();
                    this.ids = requests.map((request, index) => {
                        var _a;
                        if (!request || request.url === undefined || request.url === null) {
                            throw this.commonError('ArgumentMissing', `requests[${index}].url`);
                        }
                        if (request.requestId === '') {
                            throw this.commonError('ArgumentEmpty', `requests[${index}].requestId`);
                        }
                        // ids are compared as strings, so requestId "1" on item 0 collides with the generated id of item 1.
                        const id = (_a = request.requestId) !== null && _a !== void 0 ? _a : String(index);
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
                async concurrentFetch({ progressCallback, abortOnError = false, concurrency = Infinity, } = {}) {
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
                        const run = { total, completed: 0, aborted: false, abortOnError, progressCallback };
                        // Create every controller up front, so abort(id)/abortAll() also reach requests still waiting for a slot.
                        const signals = this.ids.map((id) => this.abortManager.createSignal(id));
                        const results = new Array(total);
                        let next = 0;
                        const worker = async () => {
                            while (next < total) {
                                const index = next++;
                                results[index] = (await this.runOne(index, signals[index], run));
                            }
                        };
                        const workerCount = Math.min(Math.floor(concurrency), total);
                        await Promise.all(Array.from({ length: workerCount }, worker));
                        return results;
                    }
                    finally {
                        this.running = false;
                    }
                }
                /**
                 * Runs a single request. Never throws: returns a result object.
                 */
                async runOne(index, managerSignal, run) {
                    var _a;
                    const request = this.requests[index];
                    const id = this.ids[index];
                    const { url, fetchOptions = {}, callback, maxRetries = 0, statusCodesToRetry = DEFAULT_RETRY_RANGES, retryDelay = 1000, retryBackoff = 1, retryJitter = false, retryNonIdempotent = false, abortTimeout = 0, forceReader = false, cutoffAmount = 0, } = request;
                    const signals = [managerSignal];
                    const timeoutController = new AbortController();
                    let timer;
                    if (abortTimeout > 0) {
                        signals.push(timeoutController.signal);
                        timer = setTimeout(() => timeoutController.abort(new DOMException(`Request timed out after ${abortTimeout} ms`, 'TimeoutError')), abortTimeout);
                    }
                    if (fetchOptions.signal)
                        signals.push(fetchOptions.signal);
                    if (isRequest(url))
                        signals.push(url.signal);
                    const signal = signals.length > 1 ? anySignal(signals) : managerSignal;
                    const resolved = {
                        id,
                        url,
                        init: this.buildInit(url, fetchOptions, signal),
                        signal,
                        method: ((_a = fetchOptions.method) !== null && _a !== void 0 ? _a : (isRequest(url) ? url.method : 'GET')).toUpperCase(),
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
                    let result;
                    try {
                        const data = await this.executeRequest(resolved);
                        result = { ok: true, id, stamp: Date.now(), data };
                        if (callback) {
                            safeCall('Callback', () => callback(id, data, null, this.abortManager));
                        }
                    }
                    catch (err) {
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
                    }
                    finally {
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
                buildInit(url, fetchOptions, signal) {
                    const init = { ...fetchOptions, signal };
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
                async executeRequest(req) {
                    for (let attempt = 0;; attempt++) {
                        if (req.signal.aborted) {
                            throw getAbortReason(req.signal);
                        }
                        let failure;
                        let isNetworkFailure = false;
                        try {
                            let response;
                            try {
                                // A Request body can only be consumed once, so every attempt gets its own clone.
                                response = await fetch(isRequest(req.url) ? req.url.clone() : req.url, req.init);
                            }
                            catch (err) {
                                isNetworkFailure = err instanceof TypeError;
                                throw err;
                            }
                            if (response.ok) {
                                return await this.readBody(response, req);
                            }
                            throw await this.toFetchError(response, req.url);
                        }
                        catch (err) {
                            failure = err;
                        }
                        if (!this.isRetryable(failure, isNetworkFailure, attempt, req)) {
                            throw failure;
                        }
                        await this.delay(this.retryDelayFor(failure, attempt, req), req.signal);
                    }
                }
                isRetryable(failure, isNetworkFailure, attempt, req) {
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
                retryDelayFor(failure, attempt, req) {
                    if (failure instanceof FetchError && failure.retryAfterMs !== undefined) {
                        return failure.retryAfterMs;
                    }
                    const delay = req.retryDelay * req.retryBackoff ** attempt;
                    return req.retryJitter ? delay * (0.5 + Math.random() * 0.5) : delay;
                }
                /** Delay that rejects immediately when the signal aborts. */
                delay(ms, signal) {
                    return new Promise((resolve, reject) => {
                        if (signal.aborted) {
                            reject(getAbortReason(signal));
                            return;
                        }
                        const onAbort = () => {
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
                async toFetchError(response, url) {
                    let body;
                    try {
                        body = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS);
                    }
                    catch (_a) {
                        // aborted or unreadable: the status is what matters
                    }
                    const retryAfterMs = response.status === 429 || response.status === 503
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
                async readBody(response, req) {
                    var _a;
                    const contentType = ((_a = response.headers.get('content-type')) !== null && _a !== void 0 ? _a : '').toLowerCase();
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
                    const { chunks, exceededCutoff } = await this.readChunks(response.body, req, progressTotal, cutoffBytes);
                    if (overCutoffByHeader || exceededCutoff || !(isJson || isText)) {
                        return new Blob(chunks, { type: contentType });
                    }
                    const text = this.decode(chunks, contentType);
                    return isJson ? this.parseJson(text, req.url) : text;
                }
                async readDirect(response, url, contentType, isJson, isText) {
                    if (isJson) {
                        const text = await response.text();
                        return this.parseJson(text, url);
                    }
                    return isText ? response.text() : response.blob();
                }
                parseJson(text, url) {
                    try {
                        return JSON.parse(text);
                    }
                    catch (err) {
                        throw err instanceof SyntaxError ? new JsonParseError(err.message, url) : err;
                    }
                }
                async readChunks(body, req, totalBytes, cutoffBytes) {
                    const reader = body.getReader();
                    const chunks = [];
                    let received = 0;
                    let exceededCutoff = false;
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done)
                                break;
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
                    }
                    catch (err) {
                        await reader.cancel(err).catch(() => undefined);
                        throw err;
                    }
                    finally {
                        reader.releaseLock();
                    }
                }
                decode(chunks, contentType) {
                    var _a, _b;
                    const charset = (_b = (_a = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType)) === null || _a === void 0 ? void 0 : _a[1]) !== null && _b !== void 0 ? _b : 'utf-8';
                    let decoder;
                    try {
                        decoder = new TextDecoder(charset);
                    }
                    catch (_c) {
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
                getErrorRaised() {
                    return this.firstErrorRaised;
                }
                /**
                 * Calls AbortManager.abort() - see {@link AbortManager}
                 */
                abort(uniqueId) {
                    this.abortManager.abort(uniqueId);
                }
                /**
                 * Calls AbortManager.abortAll() - see {@link AbortManager}
                 */
                abortAll() {
                    this.abortManager.abortAll();
                }
                commonError(errorType, message) {
                    var _a;
                    const prefixes = {
                        ArgumentEmpty: 'Argument empty: ',
                        ArgumentMissing: 'Argument missing: ',
                        InvalidArgument: 'Argument is invalid: ',
                        DuplicateKey: 'Duplicate key: ',
                        ValueError: 'Value error: ',
                        InvalidOperation: 'Invalid operation: ',
                    };
                    const error = new Error(((_a = prefixes[errorType]) !== null && _a !== void 0 ? _a : '') + message);
                    error.name = errorType;
                    return error;
                }
            } exports("ConcurrentFetcher", ConcurrentFetcher);

        })
    };
}));
