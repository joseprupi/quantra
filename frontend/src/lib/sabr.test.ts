import { describe, expect, it } from 'vitest';
import { buildSpreadGridBp, haganLognormalVol, haganSmileOverGrid } from './sabr';

describe('haganLognormalVol', () => {
  // Reference values generated with QuantLib-python 1.41:
  //   ql.sabrVolatility(strike, forward, expiryTime, alpha, beta, nu, rho)
  // (QuantLib's argument order puts nu before rho; ours is rho then nu.)
  const cases: Array<{
    F: number; K: number; T: number;
    alpha: number; beta: number; rho: number; nu: number;
    expected: number;
  }> = [
    { F: 0.03, K: 0.03, T: 1.0, alpha: 0.06, beta: 0.5, rho: -0.25, nu: 0.45, expected: 0.350453313990 },
    { F: 0.03, K: 0.02, T: 1.0, alpha: 0.06, beta: 0.5, rho: -0.25, nu: 0.45, expected: 0.421064837985 },
    { F: 0.03, K: 0.04, T: 1.0, alpha: 0.06, beta: 0.5, rho: -0.25, nu: 0.45, expected: 0.318181204948 },
    { F: 0.05, K: 0.05, T: 2.0, alpha: 0.2, beta: 1.0, rho: 0.0, nu: 0.3, expected: 0.203 },
    { F: 0.05, K: 0.06, T: 2.0, alpha: 0.2, beta: 1.0, rho: 0.0, nu: 0.3, expected: 0.205478827348 },
    { F: 0.04, K: 0.035, T: 5.0, alpha: 0.08, beta: 0.5, rho: -0.3, nu: 0.5, expected: 0.450567124868 },
    { F: 0.04, K: 0.0405, T: 5.0, alpha: 0.08, beta: 0.5, rho: -0.3, nu: 0.5, expected: 0.422110569551 },
    { F: 0.025, K: 0.015, T: 0.5, alpha: 0.05, beta: 0.5, rho: 0.2, nu: 0.6, expected: 0.375729326783 },
    { F: 0.03, K: 0.03, T: 10.0, alpha: 0.06, beta: 0.5, rho: -0.25, nu: 0.45, expected: 0.386841686280 },
  ];

  it.each(cases)(
    'matches QuantLib 1.41 for F=$F K=$K T=$T',
    ({ F, K, T, alpha, beta, rho, nu, expected }) => {
      const got = haganLognormalVol(F, K, T, alpha, beta, rho, nu);
      expect(got).toBeCloseTo(expected, 9);
    },
  );

  it('ATM (strike == forward) equals the strike at an infinitesimal spread (continuity)', () => {
    const atm = haganLognormalVol(0.03, 0.03, 1, 0.06, 0.5, -0.25, 0.45);
    const near = haganLognormalVol(0.03, 0.03 + 1e-10, 1, 0.06, 0.5, -0.25, 0.45);
    expect(Math.abs(atm - near)).toBeLessThan(1e-8);
  });

  it('beta=1, rho=0 ATM reduces to alpha * (1 + T * 2 * nu^2 / 24)', () => {
    const got = haganLognormalVol(0.05, 0.05, 2.0, 0.2, 1.0, 0.0, 0.3);
    expect(got).toBeCloseTo(0.2 * (1 + (2.0 * 2 * 0.3 * 0.3) / 24), 12);
  });

  it('returns NaN on invalid inputs instead of throwing', () => {
    expect(haganLognormalVol(0.03, -0.01, 1, 0.06, 0.5, -0.25, 0.45)).toBeNaN();
    expect(haganLognormalVol(0.03, 0.03, 0, 0.06, 0.5, -0.25, 0.45)).toBeNaN();
    expect(haganLognormalVol(0.03, 0.03, 1, 0, 0.5, -0.25, 0.45)).toBeNaN();
    expect(haganLognormalVol(0.03, 0.03, 1, 0.06, 1.5, -0.25, 0.45)).toBeNaN();
    expect(haganLognormalVol(0.03, 0.03, 1, 0.06, 0.5, -1, 0.45)).toBeNaN();
  });
});

describe('buildSpreadGridBp', () => {
  it('spans the entered strikes extended 10% of the span on each side', () => {
    // -100..+100bp span = 200bp; extension = 20bp each side.
    const grid = buildSpreadGridBp([-0.01, -0.005, 0, 0.005, 0.01]);
    expect(grid).toHaveLength(41);
    expect(grid[0]).toBeCloseTo(-120, 9);
    expect(grid[40]).toBeCloseTo(120, 9);
    // Strictly increasing, evenly spaced.
    for (let i = 1; i < grid.length; i += 1) {
      expect(grid[i] - grid[i - 1]).toBeCloseTo(240 / 40, 9);
    }
  });

  it('degenerates a single strike to a +-50bp window', () => {
    const grid = buildSpreadGridBp([0], 11);
    expect(grid[0]).toBeCloseTo(-50, 9);
    expect(grid[10]).toBeCloseTo(50, 9);
  });

  it('returns [] when no finite spreads exist', () => {
    expect(buildSpreadGridBp([NaN])).toEqual([]);
    expect(buildSpreadGridBp([])).toEqual([]);
  });
});

describe('haganSmileOverGrid', () => {
  const params = { forward: 0.03, timeToExpiry: 1, alpha: 0.06, beta: 0.5, rho: -0.25, nu: 0.45 };

  it('evaluates the fitted curve; spread 0 equals the ATM vol', () => {
    const vols = haganSmileOverGrid(params, [-100, 0, 100]);
    expect(vols[0]).toBeCloseTo(0.421064837985, 9); // K = 0.02
    expect(vols[1]).toBeCloseTo(0.350453313990, 9); // ATM
    expect(vols[2]).toBeCloseTo(0.318181204948, 9); // K = 0.04
  });

  it('yields NaN (not a throw) for spreads that push the strike non-positive', () => {
    const vols = haganSmileOverGrid(params, [-400, 0]);
    expect(vols[0]).toBeNaN();
    expect(Number.isFinite(vols[1])).toBe(true);
  });
});
