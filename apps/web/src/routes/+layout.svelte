<script lang="ts">
  import '../app.css';
  import { ModeWatcher } from 'mode-watcher';
  import { Toaster } from '$lib/components/ui/sonner/index.js';

  let { children } = $props();
</script>

<!--
  ModeWatcher resolves the theme and writes `.dark` on <html>. It defaults to the
  system preference and inlines a tiny script in <head> so the class is set before
  first paint — without that the page flashes light before switching.
-->
<ModeWatcher />
<Toaster />

{@render children()}
