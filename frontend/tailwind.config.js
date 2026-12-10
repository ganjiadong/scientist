import path from 'node:path'
import { fileURLToPath } from 'node:url'

const frontendDir = path.dirname(fileURLToPath(import.meta.url))

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: 'class',
  content: [
    path.resolve(frontendDir, 'index.html'),
    path.resolve(frontendDir, 'src/**/*.{ts,tsx}'),
  ],
  theme: {
    extend: {
      colors: {
        canvas: '#090D14',
        panel: '#111722',
        surface: '#161E2E',
        line: '#1F2A3C',
        accent: '#38BDF8',
        ink: {
          900: '#F1F5F9',
          700: '#CBD5E1',
          500: '#94A3B8',
          300: '#64748B',
        },
        console: {
          bg: '#070A0F',
          fg: '#E2E8F0',
          line: '#1B2434',
        },
      },
      fontFamily: {
        sans: ['"Plus Jakarta Sans"', '"PingFang SC"', '"Microsoft YaHei"', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'Consolas', '"Cascadia Mono"', 'ui-monospace', 'monospace'],
      },
      boxShadow: {
        card: '0 1px 2px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(255, 255, 255, 0.02)',
      },
    },
  },
  plugins: [],
}
