import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  // Tailwind's Vite plugin must come before SvelteKit's so the CSS transform sees the
  // `@import 'tailwindcss'` in app.css before Svelte processes component styles.
  plugins: [tailwindcss(), sveltekit()],
  server: {
    port: 5173,
    proxy: {
      // Local development only: in production CloudFront routes /api/* to the API
      // target, so the browser sees one origin either way.
      '/api': { target: 'http://localhost:3000', changeOrigin: true },
    },
  },
});
