import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import { ADVERSARIAL_AUDIT_PROMPT, RECORDED_AUDIT_PROMPT_SHA256 } from '../audit/adjudicate.js';
import type { NebiusFetch, HttpResponse } from '../llm/nebius.js';
import type { TavilyFetch } from '../diagnose/tavily.js';
import { canonicalJson, firstJsonDifference } from './canonical-json.js';
import type {
  RawBody,
  RecordedBody,
  RecordedHttpBoundary,
  RecordedHttpExchange,
  ReplayBundle,
} from './bundle.js';
import { RecordedCallCursor } from './recorded-call-cursor.js';
import { ReplayMismatchError } from './replay-error.js';

export { ReplayMismatchError } from './replay-error.js';

function jsonBody(value: RecordedBody, sequence: number, side: string): unknown {
  if (typeof value !== 'string') {
    throw new ReplayMismatchError(sequence, `$.${side}.body`, 'JSON text', value);
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function responseBytes(body: RecordedBody, sequence: number): Uint8Array {
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body && 'raw' in body) {
    const raw = body as RawBody;
    const bytes = Buffer.from(raw.data, 'base64');
    if (bytes.byteLength !== raw.bytes) {
      throw new ReplayMismatchError(sequence, '$.response.body.bytes', raw.bytes, bytes.byteLength);
    }
    return bytes;
  }
  if (body === null) return new Uint8Array();
  throw new ReplayMismatchError(sequence, '$.response.body', 'replayable text or raw bytes', body);
}

/**
 * Structured-output requests recorded before 2026-09-16 carry
 * `response_format: json_schema`; the live request now sends `json_object`
 * because Token Factory's schema-guided decoding drops string escapes. The
 * recorded reply is the same provider answer to the same prompt, so the two
 * shapes compare as one request. Every other field still compares exactly.
 */
function comparableFormat(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  const format = (body as { response_format?: { type?: unknown } }).response_format;
  if (format?.type !== 'json_schema' && format?.type !== 'json_object') return body;
  return { ...(body as Record<string, unknown>), response_format: { type: 'json' } };
}

/** The audit instructions changed after v0.5.3. A recorded audit is the same question in older words. */
function comparableRequest(body: unknown): unknown {
  const request = comparableFormat(body);
  if (typeof request !== 'object' || request === null || !Array.isArray((request as { messages?: unknown }).messages)) return request;
  const [system, ...rest] = (request as { messages: Array<{ role?: unknown; content?: unknown }> }).messages;
  if (system?.role !== 'system' || typeof system.content !== 'string'
    || createHash('sha256').update(system.content).digest('hex') !== RECORDED_AUDIT_PROMPT_SHA256) return request;
  return { ...request, messages: [{ ...system, content: ADVERSARIAL_AUDIT_PROMPT }, ...rest] };
}

function assertRequest(
  exchange: RecordedHttpExchange,
  input: string,
  init: { method?: string; body?: string },
): void {
  const method = init.method ?? 'GET';
  if (method !== exchange.request.method) {
    throw new ReplayMismatchError(exchange.sequence, '$.method', exchange.request.method, method);
  }
  if (input !== exchange.request.url) {
    throw new ReplayMismatchError(exchange.sequence, '$.url', exchange.request.url, input);
  }
  const expected = jsonBody(exchange.request.body, exchange.sequence, 'request');
  let actual: unknown = init.body ?? null;
  if (typeof actual === 'string') {
    try {
      actual = JSON.parse(actual) as unknown;
    } catch {
      // Compare non-JSON bodies as text.
    }
  }
  if (canonicalJson(comparableRequest(expected)) !== canonicalJson(comparableRequest(actual))) {
    const difference = firstJsonDifference(comparableRequest(expected), comparableRequest(actual));
    throw new ReplayMismatchError(
      exchange.sequence,
      difference?.path ?? '$.body',
      difference?.expected ?? expected,
      difference?.actual ?? actual,
    );
  }
}

function recordedResponse(exchange: RecordedHttpExchange): HttpResponse {
  if ('transportError' in exchange.response) {
    throw new Error(exchange.response.transportError);
  }
  const bytes = responseBytes(exchange.response.body, exchange.sequence);
  let consumed = false;
  const consume = <T>(parse: (value: Uint8Array) => T): Promise<T> => {
    if (consumed) return Promise.reject(new TypeError('Body is unusable'));
    consumed = true;
    try {
      return Promise.resolve(parse(bytes));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const headers = new Map(
    Object.entries(exchange.response.headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  return {
    ok: exchange.response.status >= 200 && exchange.response.status < 300,
    status: exchange.response.status,
    headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
    json: () => consume((value) => JSON.parse(new TextDecoder().decode(value)) as unknown),
    text: () => consume((value) => new TextDecoder().decode(value)),
  };
}

export function replayFetch(
  bundle: ReplayBundle,
  boundary: 'nebius',
  cursor?: RecordedCallCursor<RecordedHttpExchange>,
): NebiusFetch;
export function replayFetch(
  bundle: ReplayBundle,
  boundary: 'tavily',
  cursor?: RecordedCallCursor<RecordedHttpExchange>,
): TavilyFetch;
export function replayFetch(
  bundle: ReplayBundle,
  boundary: 'openai',
  cursor?: RecordedCallCursor<RecordedHttpExchange>,
): NebiusFetch;
export function replayFetch(
  bundle: ReplayBundle,
  boundary: 'typesafe',
  cursor?: RecordedCallCursor<RecordedHttpExchange>,
): NebiusFetch;
export function replayFetch(
  bundle: ReplayBundle,
  boundary: Exclude<RecordedHttpBoundary, 'contree'>,
  sharedCursor?: RecordedCallCursor<RecordedHttpExchange>,
): NebiusFetch | TavilyFetch {
  const cursor = sharedCursor ?? new RecordedCallCursor(
    bundle.http.filter((exchange) => exchange.boundary === boundary),
    (exchange) => ({ method: exchange.boundary, args: [] }),
    'HTTP',
  );
  const fetch = async (
    input: string,
    init: { method: string; headers: Readonly<Record<string, string>>; body?: string },
  ): Promise<HttpResponse> => {
    const exchange = cursor.next(boundary, []);
    try {
      assertRequest(exchange, input, init);
    } catch (error) {
      // A caller may swallow the throw (a failed model request); the cursor keeps the precise mismatch.
      if (error instanceof ReplayMismatchError) cursor.fail(error);
      throw error;
    }
    return recordedResponse(exchange);
  };
  return fetch as NebiusFetch | TavilyFetch;
}
