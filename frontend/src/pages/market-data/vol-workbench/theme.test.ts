// Status colours in the vol-workbench area on the dark theme: the area root
// carries the scoping class, index.css remaps every light-theme red / amber /
// green class used under vol-workbench/ to the dark-theme tokens, and those
// tokens (and the chart colours) keep ≥ 4.5:1 on the dark surfaces and on
// their own tint backgrounds.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DARK_SURFACES,
  ERROR_MARK,
  STATUS_TEXT,
  VOL_WORKBENCH_AREA_CLASS,
  WARN_MARK,
  contrast,
  hexRgb,
  over,
} from './theme';

const here = path.dirname(new URL(import.meta.url).pathname);
const css = readFileSync(path.resolve(here, '../../../index.css'), 'utf8');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : [];
  });
}

/** The `:root` value of a custom property. */
function token(name: string): string {
  const m = css.match(new RegExp(`--${name}:\\s*([^;]+);`));
  if (!m) throw new Error(`--${name} missing from index.css`);
  return m[1].trim();
}

function rgba(v: string): { rgb: [number, number, number]; a: number } {
  const m = v.match(/rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/);
  if (!m) throw new Error(`not rgba: ${v}`);
  return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], a: Number(m[4]) };
}

describe('vol-workbench dark-theme status colours', () => {
  it('the page root carries the scoping class', () => {
    const page = readFileSync(path.resolve(here, 'VolWorkbenchPage.tsx'), 'utf8');
    expect(page).toContain('VOL_WORKBENCH_AREA_CLASS');
    expect(VOL_WORKBENCH_AREA_CLASS).toBe('vol-workbench-area');
  });

  it('status colours come from the theme tokens: no light red / amber / green classes under vol-workbench/', () => {
    const used = new Set<string>();
    for (const f of sources(here)) {
      const src = readFileSync(f, 'utf8');
      // whole classes only (not hover: variants)
      for (const m of src.matchAll(/(?<![\w:-])((?:text|bg|border)-(?:red|amber|emerald|green)-\d{2,3})(?![\w-])/g)) used.add(m[1]);
    }
    // solid fills (bg-*-500 and up) are buttons / swatches with their own white text: not status text
    const status = [...used].filter((c) => !/^bg-\w+-(?:[5-9]00)$/.test(c));
    expect(status).toEqual([]);
    for (const t of ['error', 'warn', 'ok']) expect(css).toContain(`--${t}-text`);
  });

  it('the css tokens are the theme module values', () => {
    expect(token('error-text')).toBe(STATUS_TEXT.error);
    expect(token('warn-text')).toBe(STATUS_TEXT.warn);
    expect(token('ok-text')).toBe(STATUS_TEXT.ok);
  });

  it('status text ≥ 4.5:1 on every dark surface and on its own tint', () => {
    const surfaces = Object.values(DARK_SURFACES).map(hexRgb);
    for (const [kind, text] of Object.entries(STATUS_TEXT)) {
      const fg = hexRgb(text);
      for (const bg of surfaces) expect(contrast(fg, bg), `${kind} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      const tint = rgba(token(`${kind}-tint`));
      for (const bg of surfaces) {
        expect(contrast(fg, over(tint.rgb, tint.a, bg)), `${kind} on its tint`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('chart marks ≥ 4.5:1 on the dark cards (the old #dc2626 / #b45309 were not)', () => {
    const card = hexRgb(DARK_SURFACES.card);
    expect(contrast(hexRgb(ERROR_MARK), card)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(hexRgb(WARN_MARK), card)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(hexRgb('#dc2626'), card)).toBeLessThan(4.5);
    expect(contrast(hexRgb('#b45309'), card)).toBeLessThan(4.5);
    for (const f of sources(here)) {
      if (f.endsWith('theme.ts')) continue;
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/#dc2626|#b45309/i);
    }
  });
});
