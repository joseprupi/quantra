/**
 * A name for a copy that is not taken yet: "X (copy)", then "X (copy 2)"…
 * Copying a copy does not stack suffixes ("X (copy) (copy)").
 */
export function freeCopyName(name: string, taken: Iterable<string>): string {
  const used = new Set(Array.from(taken, n => n.trim().toLowerCase()));
  const base = name.replace(/\s+\(copy(?: \d+)?\)$/i, '').trim() || 'Untitled';
  let candidate = `${base} (copy)`;
  for (let n = 2; used.has(candidate.toLowerCase()); n += 1) {
    candidate = `${base} (copy ${n})`;
  }
  return candidate;
}
