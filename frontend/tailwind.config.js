/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      // Semantic colour tokens (CSS variables in src/index.css). Components
      // use these names, never raw hex values, so the theme lives in one place.
      colors: {
        surface: {
          DEFAULT: 'var(--surface)',
          raised: 'var(--surface-raised)',
          sunken: 'var(--surface-sunken)',
          hover: 'var(--surface-hover)',
        },
        line: {
          DEFAULT: 'var(--line)',
          strong: 'var(--line-strong)',
          subtle: 'var(--line-subtle)',
        },
        fg: {
          DEFAULT: 'var(--fg)',
          secondary: 'var(--fg-secondary)',
          muted: 'var(--fg-muted)',
          disabled: 'var(--fg-disabled)',
        },
        accent: {
          DEFAULT: 'var(--accent)',
          hover: 'var(--accent-light)',
          fg: 'var(--on-accent)',
        },
        error: { DEFAULT: 'var(--error-text)', tint: 'var(--error-tint)', line: 'var(--error-border)', solid: 'var(--error-solid)' },
        warn: { DEFAULT: 'var(--warn-text)', tint: 'var(--warn-tint)', line: 'var(--warn-border)' },
        ok: { DEFAULT: 'var(--ok-text)', tint: 'var(--ok-tint)', line: 'var(--ok-border)' },
        info: { DEFAULT: 'var(--info-text)', tint: 'var(--info-tint)', line: 'var(--info-border)' },
      },
      fontFamily: {
        sans: ['Outfit', 'system-ui', 'sans-serif'],
        mono: ['JetBrains Mono', 'Consolas', 'monospace'],
      },
    },
  },
  plugins: [],
}
