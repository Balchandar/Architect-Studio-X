/** @type {import('tailwindcss').Config} */
// Colours are design tokens defined as RGB channels in src/styles/index.css
// (:root = dark, html.light = light). Using rgb(var(--x) / <alpha-value>)
// means every utility — opacity variants, hover/focus states, rings — follows
// the active theme without per-class overrides.
const token = (name) => `rgb(var(--c-${name}) / <alpha-value>)`;

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        bg: { 0: token('bg-0'), 1: token('bg-1'), 2: token('bg-2'), 3: token('bg-3'), 4: token('bg-4') },
        line: { DEFAULT: token('line'), soft: token('line-soft'), strong: token('line-strong') },
        ink: { 0: token('ink-0'), 1: token('ink-1'), 2: token('ink-2'), 3: token('ink-3'), 4: token('ink-4') },
        accent: {
          violet: token('violet'),
          violetSoft: token('violet-soft'),
          blue: token('blue'),
          cyan: token('cyan'),
          green: token('green'),
          yellow: token('yellow'),
          orange: token('orange'),
          red: token('red'),
          pink: token('pink'),
        },
        panel: token('panel'),
        card: token('card'),
        'card-border': token('card-border'),
        control: token('control'),
        canvas: token('canvas'),
        overlay: 'var(--overlay)',
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      boxShadow: {
        panel: 'var(--shadow-panel)',
        glow: 'var(--shadow-glow)',
        pop: 'var(--shadow-pop)',
        node: 'var(--shadow-node)',
        'node-hover': 'var(--shadow-node-hover)',
        'node-selected': 'var(--shadow-node-selected)',
        primary: 'var(--shadow-primary)',
        card: 'var(--shadow-card)',
        control: 'var(--shadow-control)',
      },
      letterSpacing: {
        label: 'var(--label-tracking)',
      },
      fontSize: {
        '2xs': ['10px', '14px'],
      },
    },
  },
  plugins: [],
};
