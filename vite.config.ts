import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    // Reachable from a phone on the same network / adb reverse.
    host: true,
    port: 5173,
  },
  preview: {
    host: true,
    port: 4173,
  },
})
