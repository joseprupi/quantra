// Status colours of the vol-workbench area on the dark theme. CSS classes are
// remapped under `VOL_WORKBENCH_AREA_CLASS` (index.css, tokens --error-text /
// --warn-text / --ok-text); chart colours (Plotly, set in JS) use the same
// light tones so markers, lines and labels keep ≥ 4.5:1 on the dark cards.

/** The class on the vol-workbench root that scopes the dark-theme status rules. */
export const VOL_WORKBENCH_AREA_CLASS = 'vol-workbench-area';

/** Errors / misses (quotes outside the bid/ask, failed points): red-400. */
export const ERROR_MARK = '#f87171';
/** Warnings / boundaries (fitted-region clamp lines): amber-400. */
export const WARN_MARK = '#fbbf24';

/** The status token values of index.css `:root` (the text colours on the dark theme). */
export const STATUS_TEXT = { error: '#fca5a5', warn: '#fcd34d', ok: '#6ee7b7' } as const;

/** Dark-theme surfaces the status colours sit on. */
export const DARK_SURFACES = { page: '#05070b', card: '#0f131b', panel: '#0d1117' } as const;

const channel = (c: number) => {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

/** sRGB `#rrggbb` → [r, g, b] in 0..255. */
export function hexRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

/** A colour with alpha composited over an opaque background. */
export function over(rgb: [number, number, number], alpha: number, bg: [number, number, number]): [number, number, number] {
  return rgb.map((c, i) => c * alpha + bg[i] * (1 - alpha)) as [number, number, number];
}

export function luminance([r, g, b]: [number, number, number]): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG contrast ratio of two opaque colours. */
export function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Plotly's "Turbo" as explicit stops. plotly.js has no named 'Turbo' scale:
 * `colorscale: 'Turbo'` silently falls back to its default scale. Every 3D
 * vol plot uses these so they look alike.
 */
export const TURBO: string[] = ['#30123b', '#4145ab', '#4675ed', '#39a2fc', '#1bcfd4', '#24eca6', '#61fc6c', '#a4fc3b', '#d1e834', '#f3c63a', '#fe9b2d', '#f36315', '#d93806', '#b11901', '#7a0402'];

/** TURBO as a plotly colour scale on [0, 1]. */
export const TURBO_SCALE: Array<[number, string]> = TURBO.map((c, i) => [i / (TURBO.length - 1), c]);
