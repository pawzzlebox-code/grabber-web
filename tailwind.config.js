/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./app/**/*.{ts,tsx}', './lib/**/*.{ts,tsx}'],
  theme: {
    extend: {
      // Semantic colors mapped to the CSS tokens in globals.css. Use these
      // (bg-surface, text-secondary, accent…) instead of raw hex anywhere.
      colors: {
        base: 'var(--bg-base)',
        surface: 'var(--bg-surface)',
        'surface-2': 'var(--bg-surface-2)',
        'border-subtle': 'var(--border-subtle)',
        'text-primary': 'var(--text-primary)',
        'text-secondary': 'var(--text-secondary)',
        'text-muted': 'var(--text-muted)',
        accent: 'var(--accent)',
        'accent-hover': 'var(--accent-hover)',
        'accent-muted': 'var(--accent-muted)',
        success: 'var(--success)',
        danger: 'var(--danger)',
      },
      borderColor: {
        subtle: 'var(--border-subtle)',
      },
      borderRadius: {
        // Pixel-console scale: controls are square; only panels keep a hint
        // of molded-plastic rounding (matches .panel in globals.css).
        sm: '0px',  // inputs, text fields
        md: '0px',  // pills, buttons
        lg: '6px',  // cards, containers
      },
    },
  },
  plugins: [],
}
