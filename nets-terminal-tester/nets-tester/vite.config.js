import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The bridge runs on 127.0.0.1:8787. Proxying /api through Vite means the
// page and the API share an origin in development, so CORS never enters
// into it - and the same relative URLs work when the built files are
// served by anything else.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: false,
        // A payment can sit on the terminal for a minute or more while the
        // customer taps. Do not let the dev server give up first.
        timeout: 300000,
        proxyTimeout: 300000
      }
    }
  }
})
