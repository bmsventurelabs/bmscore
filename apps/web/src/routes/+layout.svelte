<script lang="ts">
  import '../app.css';
  let { children } = $props();
</script>

<div class="shell">
  <header>
    <a class="brand" href="/">bmscore</a>
  </header>
  <main>{@render children()}</main>
</div>
