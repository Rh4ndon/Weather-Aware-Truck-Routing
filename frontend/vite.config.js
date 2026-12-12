import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const useLocalDjangoProxy = process.env.VERCEL !== '1'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: useLocalDjangoProxy
      ? {
          '/analyze': {
            target: 'http://127.0.0.1:8000',
            changeOrigin: true,
          },
        }
      : undefined,
  },
})
