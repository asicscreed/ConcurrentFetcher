/**
 * FetchError encapsulates a non-OK HTTP response.
 */
export declare class FetchError extends Error {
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
    constructor(message: string, url: string | URL | Request, status: number, details?: FetchErrorDetails);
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
export declare class JsonParseError extends SyntaxError {
    url: string | URL | Request;
    /**
     * @param {string} message - The JSON parse error message
     * @param {string | URL | Request} url - The url request that failed
     */
    constructor(message: string, url: string | URL | Request);
}
/**
 * AbortManager handles several AbortControllers, one per unique id.
 * @see AbortController {@link https://developer.mozilla.org/en-US/docs/Web/API/AbortController}
 */
export declare class AbortManager {
    private controllers;
    /**
     * Creates a new AbortController for the given unique id.
     * An existing controller with the same id is replaced (not aborted).
     *
     * @param {string} uniqueId - Unique Id (or identifier)
     * @returns {AbortSignal} - This signal can be passed to the asynchronous request.
     */
    createSignal(uniqueId: string): AbortSignal;
    /**
     * Aborts the operation associated with the unique id.
     */
    abort(uniqueId: string): void;
    /**
     * Forgets the controller for a finished request (does not abort it).
     */
    release(uniqueId: string): void;
    /**
     * Aborts all running and pending requests.
     */
    abortAll(): void;
}
/** Inclusive [min, max] HTTP status range. */
export type StatusRange = readonly [number, number];
export type ResponseCallback = (uniqueId: string, data: unknown, error: Error | null, abortManager: AbortManager) => void;
export type ProgressCallback = (uniqueId: string, completedRequestCount: number, totalRequestCount: number, completedByteCount: number, totalByteCount: number) => void;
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
export type ConcurrentFetchResult<T = unknown> = ConcurrentFetchSuccess<T> | ConcurrentFetchFailure;
/** @deprecated use ConcurrentFetchResult */
export type ConcurrentFetchResponse = ConcurrentFetchResult;
/**
 * ConcurrentFetcher manages concurrent fetch requests, retries and cancellation.
 *
 * Built upon:
 * - Fetch API {@link https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API}
 * - AbortController {@link https://developer.mozilla.org/en-US/docs/Web/API/AbortController}
 */
export declare class ConcurrentFetcher {
    private readonly requests;
    private readonly ids;
    private readonly abortManager;
    private firstErrorRaised;
    private running;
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
    constructor(requests: RequestItem[]);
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
    concurrentFetch<T = unknown>({ progressCallback, abortOnError, concurrency, }?: ConcurrentFetchOptions): Promise<ConcurrentFetchResult<T>[]>;
    /**
     * Runs a single request. Never throws: returns a result object.
     */
    private runOne;
    /**
     * Builds the RequestInit. Defaults are only applied for string/URL targets; a Request keeps its own
     * method, headers and body unless fetchOptions explicitly override them.
     */
    private buildInit;
    /**
     * One request including retries (loop based, with abortable delays).
     */
    private executeRequest;
    private isRetryable;
    private retryDelayFor;
    /** Delay that rejects immediately when the signal aborts. */
    private delay;
    /**
     * Builds a FetchError. Reading the body also releases the connection.
     */
    private toFetchError;
    /**
     * Reads the response body as json, text or blob.
     * - Reader mode (forceReader, or size > cutoffAmount KB) reads chunks and reports byte progress.
     * - Over the cutoff, the result is a Blob regardless of content type.
     */
    private readBody;
    private readDirect;
    private parseJson;
    private readChunks;
    private decode;
    /**
     * Returns the first error raised during the last concurrentFetch() - or null.
     */
    getErrorRaised(): ConcurrentFetchFailure | null;
    /**
     * Calls AbortManager.abort() - see {@link AbortManager}
     */
    abort(uniqueId: string): void;
    /**
     * Calls AbortManager.abortAll() - see {@link AbortManager}
     */
    abortAll(): void;
    private commonError;
}
