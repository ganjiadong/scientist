import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * 开发态与生产态都保持“同源”：
 * - dev：Vite 把 `/api` 的 HTTP 与 WebSocket（`ws: true`）一并代理到后端 127.0.0.1:8765，
 *   浏览器看到的永远是 http://127.0.0.1:5173，因此 HttpOnly Cookie 鉴权与
 *   `ws(s)://{host}/api/v1/tasks/{id}/logs/ws` 都天然同源，无需任何 CORS 配置。
 * - prod：后端直接托管 `frontend/dist`（见 backend/app/main.py）。
 */
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8765',
        changeOrigin: false,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    chunkSizeWarningLimit: 1600,
  },
})
