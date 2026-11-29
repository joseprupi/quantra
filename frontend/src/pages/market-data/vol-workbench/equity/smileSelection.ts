// Small helpers of the Calibrate slices: stepping through expiries and the
// smile heading.

/** Index after a step of `delta`, clamped to [0, n - 1]. */
export function stepIndex(i: number, delta: number, n: number): number {
  if (n <= 0) return 0;
  return Math.min(n - 1, Math.max(0, i + delta));
}

/** The smile chart title: "Smile at <full date> (expiry N of M)". */
export function smileHeading(fullDate: string, index: number, count: number): string {
  return `Smile at ${fullDate} (expiry ${index + 1} of ${count})`;
}

export const SELECTED_EXPIRY_COLOR = '#d946ef';
export const SELECTED_MONEYNESS_COLOR = '#f97316';
