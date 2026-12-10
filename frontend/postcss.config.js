import path from 'node:path'
import { fileURLToPath } from 'node:url'

const frontendDir = path.dirname(fileURLToPath(import.meta.url))

export default {
  plugins: {
    tailwindcss: {
      config: path.resolve(frontendDir, 'tailwind.config.js'),
    },
    autoprefixer: {},
  },
}
