<script lang="ts">
  import SuitText from './SuitText.svelte';
  import { app } from '../../app.svelte';

  // (long enough to read: a sentence needs more than a word or two)
  $effect(() => {
    const t = app.toast;
    if (!t) return;
    const timer = setTimeout(
      () => {
        if (app.toast?.id === t.id) app.toast = null;
      },
      Math.min(8000, Math.max(2600, 1200 + t.text.length * 55)),
    );
    return () => clearTimeout(timer);
  });
</script>

<!-- (one live region that stays put, so screen readers announce what appears in it) -->
<div class="live" role="status">
  {#if app.toast}
    {#key app.toast.id}
      <div class="toast"><SuitText text={app.toast.text} /></div>
    {/key}
  {/if}
</div>

<style>
  .toast {
    position: fixed;
    z-index: 100;
    /* (centred by its margins, so a long line has the screen's whole width before it wraps) */
    inset-inline: 16px;
    margin-inline: auto;
    width: fit-content;
    top: calc(12px + var(--safe-t));
    padding: 0.6rem 1.1rem;
    border-radius: 22px;
    background: rgba(20, 20, 20, 0.92);
    border: 1px solid var(--line);
    font-size: 0.9rem;
    box-shadow: var(--shadow);
    animation: drop 0.3s var(--ease-spring);
    text-align: center;
  }
  @keyframes drop {
    from {
      opacity: 0;
      transform: translateY(-16px);
    }
  }
</style>
