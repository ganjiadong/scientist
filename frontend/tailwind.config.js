/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        panel: '#ffffff',
        canvas: '#f6f7f9',
        line: '#e4e7ec',
        ink: {
          900: '#101828',
          700: '#344054',
          500: '#667085',
          300: '#98a2b3',
        },
        console: {
          bg: '#0d1117',
          fg: '#d6deeb',
          line: '#1f2630',
        },
      },
      fontFamily: {
        mono: ['"JetBrains Mono"', 'Consolas', '"Cascadia Mono"', 'ui-monospace', 'monospace'],
      },
      boxShadow: {
        card: '0 1px 2px rgba(16, 24, 40, 0.06), 0 1px 3px rgba(16, 24, 40, 0.10)',
      },
    },
  },
  plugins: [],
}
