<script lang="ts">
  /** The host is leaving a table with other people at it: hand it to one of them, or close it for everyone. */
  import Sheet from './Sheet.svelte';
  import { app } from '../../app.svelte';

  let { onclose }: { onclose: () => void } = $props();

  // (as it was when this opened: the choice doesn't change under your finger)
  const heir = app.heir;
  let going = $state(false);
</script>

<Sheet title="Leave the table?" {onclose}>
  {#if heir}
    <p>{heir.name} can take over hosting. Everyone keeps their seat and their cards, and the game carries on.</p>
  {:else}
    <p>This device runs the table, so it closes for everyone when you leave.</p>
  {/if}
  <div class="choices">
    {#if heir}
      <button
        class="btn primary"
        disabled={going}
        onclick={async () => {
          going = true;
          await app.handOver();
          going = false;
        }}>{going ? 'Handing over…' : `Leave, and let ${heir.name} host`}</button
      >
    {/if}
    <button class="btn danger" disabled={going} onclick={() => app.quit()}>Close the table for everyone</button>
    <button class="btn quiet" disabled={going} onclick={onclose}>Stay</button>
  </div>
</Sheet>

<style>
  p {
    margin: 0 0 0.9rem;
    color: var(--ink-dim);
    line-height: 1.45;
  }
  .choices {
    display: grid;
    gap: 0.5rem;
  }
</style>
