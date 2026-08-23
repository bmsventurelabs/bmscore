import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [sveltekit()],
  server: {
    port: 5173,
    proxy: {
      // Local development only: in production CloudFront routes /api/* to the API
      // target, so the browser sees one origin either way.
      '/api': { target: 'http://localhost:3000', changeOrigin: true },
    },
  },
});
