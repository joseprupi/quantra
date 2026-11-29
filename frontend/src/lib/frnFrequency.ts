import { frequencyFromIndexDef } from './frequencyFromTenor';

/**
 * A floating-rate bond's coupon frequency either FOLLOWS the selected index's
 * tenor (1M → Monthly, 3M → Quarterly, 6M → Semiannual, 12M → Annual, the same
 * table the orchestrator uses) or is OVERRIDDEN by the user.
 */
export type FrnFrequencyMode = 'index' | 'overridden';

/** The frequency the form should show for `mode`. */
export function frnFrequencyFor(
  mode: FrnFrequencyMode,
  indexFrequency: string | null,
  current: string,
): string {
  // A non-standard tenor has no frequency: '' makes the user pick one
  // (no silent fallback to a default schedule).
  return mode === 'index' ? (indexFrequency ?? '') : current;
}

/** Index-derived frequency for a stored index spec (flat or `tenor` shape). */
export function frnIndexFrequency(spec: unknown): string | null {
  return frequencyFromIndexDef(spec as Parameters<typeof frequencyFromIndexDef>[0]);
}
