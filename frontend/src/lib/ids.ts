/**
 * Business ids (index ids such as EURIBOR_6M, credit curve ids, vol surface
 * and model ids) are referenced from other entities and appear in URLs and
 * engine requests. They start with a letter and use letters, digits, "_",
 * "-" and "." only, at most 64 characters.
 */
export const BUSINESS_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/** A message when `id` is not a valid business id, else null. */
export function businessIdProblem(id: string, what = 'ID'): string | null {
  const v = id.trim();
  if (!v) return `${what} is required.`;
  if (v.length > 64) return `${what} is longer than 64 characters.`;
  if (!/^[A-Za-z]/.test(v)) return `${what} must start with a letter.`;
  if (!BUSINESS_ID_PATTERN.test(v)) return `${what} may contain only letters, digits, "_", "-" and ".".`;
  return null;
}

/** A business id derived from a name ("EUR corp senior" → "EUR_corp_senior"). */
export function idFromName(name: string, fallback = 'item'): string {
  const slug = name.trim().replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[^A-Za-z]+/, '').replace(/_+$/g, '').slice(0, 64);
  return slug || fallback;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string | undefined): v is string => !!v && UUID.test(v);
