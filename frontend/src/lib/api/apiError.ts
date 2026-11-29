/**
 * One error type for every non-pricing call to the API, and one place that
 * turns it into text a person can act on.
 *
 * The API answers errors with `{ error, code, request_id, details }`. Pages
 * used to keep only `error` (or replace it with "Failed to save"), losing the
 * field-level `details` and the request id. `ApiError` keeps all of it and
 * `describeApiError` renders it.
 */
import type { ApiErrorEnvelope, OrchestratorResult } from './types';

export class ApiError extends Error {
  readonly code: string;
  readonly requestId?: string;
  readonly details: Array<Record<string, unknown>>;
  readonly httpStatus: number;

  constructor(envelope: ApiErrorEnvelope, httpStatus = 0) {
    super(envelope.error || 'Request failed');
    this.name = 'ApiError';
    this.code = envelope.code || 'error';
    this.requestId = envelope.request_id ?? undefined;
    this.details = Array.isArray(envelope.details) ? envelope.details : [];
    this.httpStatus = httpStatus;
  }
}

/** Unwrap an orchestrator result, throwing an `ApiError` that keeps the envelope. */
export function unwrapResult<T>(result: OrchestratorResult<T>): T {
  if (!result.ok) throw new ApiError(result.envelope, result.httpStatus);
  return result.data;
}

/** Anything thrown → an `ApiError` (plain errors get code `client_error`). */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error && typeof error === 'object' && 'envelope' in error) {
    const env = (error as { envelope: ApiErrorEnvelope; httpStatus?: number }).envelope;
    return new ApiError(env, (error as { httpStatus?: number }).httpStatus ?? 0);
  }
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : 'client_error';
  return new ApiError({ error: message, code });
}

export interface DescribedError {
  /** One sentence for the banner. */
  message: string;
  /** One line per field problem the API reported. */
  details: string[];
  code: string;
  requestId?: string;
  /** The field the error is about, when the API says (for inline display). */
  field?: string;
}

function locToField(loc: unknown): string | undefined {
  if (!Array.isArray(loc)) return undefined;
  const parts = loc.filter(p => p !== 'body' && p !== 'query' && p !== 'path').map(String);
  return parts.length ? parts.join('.') : undefined;
}

function detailLine(d: Record<string, unknown>): string {
  const field = locToField(d.loc) ?? (typeof d.field === 'string' ? d.field : undefined);
  const msg = String(d.msg ?? d.reason ?? d.message ?? d.error ?? '').trim();
  const value = d.value !== undefined ? ` (got ${JSON.stringify(d.value)})` : '';
  const allowed = Array.isArray(d.allowed) && d.allowed.length ? `; allowed: ${d.allowed.join(', ')}` : '';
  if (field && msg) return `${field}: ${msg}${value}${allowed}`;
  if (msg) return `${msg}${value}${allowed}`;
  return JSON.stringify(d);
}

/** True for the API's "someone else saved this first" answer (412). */
export function isVersionConflict(error: unknown): boolean {
  if (!error) return false;
  const err = toApiError(error);
  return err.code === 'version_mismatch' || err.httpStatus === 412;
}

/** Pull the quoted name out of a name-conflict message ('… uses name "X".'). */
function conflictName(message: string): string | undefined {
  const m = message.match(/name\s+["“']([^"”']+)["”']/i);
  return m ? m[1] : undefined;
}

/**
 * Text for an error. `thing` is the entity in lower case ("curve",
 * "curve set") so a name conflict reads "A curve named X already exists".
 */
export function describeApiError(error: unknown, thing?: string): DescribedError {
  const err = toApiError(error);
  const details = err.details
    .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object')
    .map(detailLine)
    .filter(Boolean);
  const firstField = err.details.length ? locToField(err.details[0]?.loc) : undefined;

  let message = err.message;
  let field = firstField;
  let shownDetails = details;
  if (err.code === 'version_mismatch' || err.httpStatus === 412) {
    const d = err.details[0] ?? {};
    const mine = typeof d.expected_version === 'number' ? d.expected_version : undefined;
    const latest = typeof d.current_version === 'number' ? d.current_version : undefined;
    const which = mine !== undefined && latest !== undefined ? ` (you edited version ${mine}, the latest is ${latest})` : '';
    message =
      `This ${thing ?? 'record'} was changed elsewhere since you opened it${which}. ` +
      'Your changes were not saved. Reload to see the latest version, then make your change again.';
    shownDetails = [];
  } else if (err.code === 'name_conflict' || err.code === 'duplicate_name') {
    const detailName = err.details.find(d => typeof d?.name === 'string')?.name as string | undefined;
    const name = detailName ?? conflictName(err.message);
    const noun = thing ?? 'record';
    const article = /^[aeiou]/i.test(noun) ? 'An' : 'A';
    message = name
      ? `${article} ${noun} named “${name}” already exists. Choose another name.`
      : `${article} ${noun} with that name already exists. Choose another name.`;
    field = 'name';
    shownDetails = [];
  } else if (err.code === 'validation_error' && details.length > 0) {
    message = 'Some values were not accepted:';
  } else if (err.code === 'network_error') {
    message = 'Could not reach the server. Check that the API is running and try again.';
  } else if (err.code.endsWith('_not_found') || err.httpStatus === 404) {
    message = thing ? `This ${thing} was not found. It may have been deleted.` : err.message;
  }
  return { message, details: shownDetails, code: err.code, requestId: err.requestId, field };
}
