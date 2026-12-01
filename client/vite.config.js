import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Use Netlify's built-in deploy URL (process.env.URL) when available so Open Graph image URLs
// are absolute for WhatsApp, Telegram, and X link previews.
const absoluteOgImagePlugin = () => ({
  name: 'telechat-absolute-og-image',
  transformIndexHtml(html) {
    const rawSiteUrl = process.env.VITE_SITE_URL || process.env.URL || '';
    const siteUrl = rawSiteUrl.replace(/\/+$/, '');
    if (!siteUrl) return html;
    return html.replace(/content="\/og-image\.png"/g, `content="${siteUrl}/og-image.png"`);
  },
});

// Vite runs on http://localhost:5173 by default to match server CORS & Google OAuth redirects
export default defineConfig({
  plugins: [react(), absoluteOgImagePlugin()],
  server: {
    port: 5173,
    strictPort: true,
    // Proxy backend routes in local dev so relative /api, /auth, and /health paths match production
    proxy: {
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true,
      },
      '/auth': {
        target: 'http://localhost:5000',
        changeOrigin: true,
      },
      '/health': {
        target: 'http://localhost:5000',
        changeOrigin: true,
      },
    },
  },
});
