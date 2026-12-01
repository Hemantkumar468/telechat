import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Vite runs on http://localhost:5173 by default to match server CORS & Google OAuth redirects
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
  },
});
