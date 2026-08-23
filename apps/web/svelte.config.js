import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/** @type {import('@sveltejs/kit').Config} */
export default {
  preprocess: vitePreprocess(),
  kit: {
    // adapter-node, not a static adapter: plan.md's architecture puts SvelteKit
    // behind the ALB as a server tier, with CloudFront in front for TLS and caching.
    adapter: adapter({ out: 'build' }),
  },
};
