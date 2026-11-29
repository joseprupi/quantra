/**
 * The constant volatility a NEW surface starts with. Used only when a
 * surface is created in the editor; a saved surface always carries its own
 * value, and code that reads a surface never substitutes one.
 */
export const NEW_SURFACE_CONSTANT_VOL = {
  /** Equity Black vol, decimal (20 %). */
  EquityBlack: 0.2,
  /** Swaption normal vol, decimal (100 bp). */
  Swaption: 0.01,
} as const;

/** Thrown when a Constant surface has no volatility to send. */
export class MissingConstantVolError extends Error {
  constructor(surfaceName: string) {
    super(`The surface “${surfaceName}” has no constant volatility. Enter one and save the surface.`);
    this.name = 'MissingConstantVolError';
  }
}
