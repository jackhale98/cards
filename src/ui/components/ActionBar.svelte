<script lang="ts">
  import SuitText from './SuitText.svelte';
  import type { Relation } from '../../engine/state';
  import type { ActionSpec } from '../../engine/types';
  import type { Avatar } from '../../net/protocol';
  import AmountSheet from './AmountSheet.svelte';
  import AvatarBadge from './AvatarBadge.svelte';
  import { dialog } from '../dialog';

  interface Props {
    actions: ActionSpec[];
    selected: string[];
    pot?: number;
    onact: (spec: ActionSpec, amount?: number, seat?: number) => void;
    onclear?: () => void;
    /** Name/avatar/relation of a seat, for choosing a player (`note`: how they're doing, for someone watching, whom nobody sits beside). */
    seatInfo?: (seat: number) => { name: string; avatar?: Avatar; relation: Relation | null; note?: string };
  }
  let { actions, selected, pot = 0, onact, onclear, seatInfo }: Props = $props();
  let targetFor = $state<ActionSpec | null>(null);
  let chooseFor = $state<ActionSpec | null>(null);
  const RELATION: Record<Relation, string> = { left: '◂ Your left', right: 'Your right ▸', across: 'Across' };

  let amountFor = $state<ActionSpec | null>(null);
  let menuOpen = $state(false);
  /** A call waiting to be confirmed (see ActionSpec.confirm), with the option picked for it. */
  let asking = $state<{ spec: ActionSpec; amount?: number } | null>(null);
  // (once it's no longer on offer, a turn gone by, there's nothing to ask about)
  $effect(() => {
    if (asking && !actions.some((a) => a.type === asking!.spec.type)) asking = null;
  });

  // With many options, card actions only appear once a matching selection is made.
  // While cards are selected, pile shortcuts (Draw — also a tap on the deck) step aside for card actions.
  const crowded = $derived(actions.filter((a) => !a.menu).length > 3);
  const main = $derived(actions.filter((a) => !a.menu && (!crowded || (a.select ? ready(a) : !(a.zone && selected.length)))));
  const more = $derived(actions.filter((a) => a.menu));
  const clearing = $derived(!!selected.length && !!onclear);

  function ready(a: ActionSpec) {
    if (!a.select) return true;
    const n = selected.length;
    return n >= a.select.min && n <= a.select.max && selected.every((id) => a.select!.cards.includes(id));
  }

  function hint(a: ActionSpec) {
    if (!a.select || ready(a)) return '';
    const { min, max } = a.select;
    if (min === max) return `Select ${min}`;
    return `Select ${min}+`;
  }

  function press(a: ActionSpec) {
    menuOpen = false;
    if (a.target) {
      // (just one to choose, and no cards to give them: the button has said who)
      if (a.target.seats.length === 1 && !a.select) onact(a, undefined, a.target.seats[0]);
      else targetFor = a;
      return;
    }
    if (a.choose) {
      chooseFor = a;
      return;
    }
    if (a.amount) {
      amountFor = a;
      return;
    }
    send(a);
  }

  /** Send a move, or first ask, for a call (an amount was already confirmed on its sheet). */
  function send(spec: ActionSpec, amount?: number) {
    if (spec.confirm && !spec.amount) asking = { spec, amount };
    else onact(spec, amount);
  }

  /** What's being called, and what it's worth ("6♠", "140"; "Misère", "250"). */
  function calling(q: { spec: ActionSpec; amount?: number }) {
    const label = q.spec.choose?.options.find((o) => o.value === q.amount)?.label ?? q.spec.label;
    const [what, worth] = label.split(' · ');
    return { what, worth, about: q.spec.choose ? (q.spec.choose.label ?? q.spec.label) : null };
  }

  /** Back to the options for another look (or, for a plain call, just back to the table). */
  function change() {
    const spec = asking?.spec;
    asking = null;
    if (spec?.choose) chooseFor = spec;
  }
</script>

{#snippet button(a: ActionSpec)}
  <!-- a slap goes the moment a finger touches it (a click waits for the finger to lift) -->
  <button
    class="btn {a.style ?? ''}"
    class:slap={a.react}
    disabled={!ready(a)}
    onpointerdown={a.react ? () => press(a) : undefined}
    onclick={(e) => (!a.react || e.detail === 0 ? press(a) : undefined)}
  >
    <SuitText text={a.label} />
    {#if hint(a)}<small>{hint(a)}</small>{/if}
  </button>
{/snippet}

<!-- (with cards picked, a ✕ to put them back sits beside the first button rather than on a row of
     its own: picking a card mustn't make the column taller, which beside your hand would shrink the
     whole table a moment, and grow it back as soon as you'd played) -->
{#snippet clear()}
  <button
    class="btn quiet clear"
    onclick={onclear}
    aria-label={selected.length > 1 ? `Clear the ${selected.length} cards you picked` : 'Clear the card you picked'}
    >✕{#if selected.length > 1}<small>{selected.length}</small>{/if}</button
  >
{/snippet}

<div class="bar">
  {#each main as a, i (a.type)}
    {#if i === 0 && clearing}
      <div class="with-clear">{@render clear()}{@render button(a)}</div>
    {:else}
      {@render button(a)}
    {/if}
  {/each}
  {#if clearing && !main.length}{@render clear()}{/if}
  {#if more.length}
    <button class="btn quiet more" class:open={menuOpen} onclick={() => (menuOpen = !menuOpen)} aria-label="More actions">•••</button>
  {/if}
</div>

{#if menuOpen}
  <button class="scrim" onclick={() => (menuOpen = false)} aria-label="Close menu"></button>
  <div class="menu panel" role="dialog" aria-label="More actions" use:dialog={() => (menuOpen = false)}>
    {#each more as a (a.type)}
      <button class="item" class:danger={a.style === 'danger'} disabled={!ready(a)} onclick={() => press(a)}>
        <SuitText text={a.label} />
        {#if hint(a)}<small>{hint(a)}</small>{/if}
      </button>
    {/each}
  </div>
{/if}

{#if targetFor?.target && seatInfo}
  {@const spec = targetFor}
  <button class="scrim" onclick={() => (targetFor = null)} aria-label="Cancel"></button>
  <div class="sheet panel" role="dialog" aria-modal="true" aria-label={spec.target!.label ?? spec.label} use:dialog={() => (targetFor = null)}>
    <div class="eyebrow">
      {spec.target!.label ?? spec.label}{spec.select ? ` · ${selected.length} card${selected.length === 1 ? '' : 's'}` : ''}
    </div>
    <div class="targets">
      {#each spec.target!.seats as seat (seat)}
        {@const info = seatInfo(seat)}
        <button
          class="target"
          onclick={() => {
            onact(spec, undefined, seat);
            targetFor = null;
          }}
        >
          <AvatarBadge avatar={info.avatar} name={info.name} {seat} size={34} />
          <span class="who" class:noted={!info.relation && !!info.note}>
            <span class="tname">{info.name}</span>
            {#if info.relation}<small>{RELATION[info.relation]}</small>{:else if info.note}<small><SuitText text={info.note} /></small>{/if}
          </span>
        </button>
      {/each}
    </div>
    <div class="row"><button class="btn quiet" onclick={() => (targetFor = null)}>Cancel</button></div>
  </div>
{/if}

{#if chooseFor?.choose}
  {@const spec = chooseFor}
  <button class="scrim" onclick={() => (chooseFor = null)} aria-label="Cancel"></button>
  <div class="sheet panel" role="dialog" aria-modal="true" aria-label={spec.choose!.label ?? spec.label} use:dialog={() => (chooseFor = null)}>
    <div class="chead">
      <span class="eyebrow">{spec.choose!.label ?? spec.label}</span>
      <button class="x" onclick={() => (chooseFor = null)} aria-label="Cancel">×</button>
    </div>
    <div class="choices" class:many={spec.choose!.options.length > 6}>
      {#each spec.choose!.options as o (o.value)}
        <button
          class="choice"
          disabled={o.disabled}
          onclick={() => {
            send(spec, o.value);
            chooseFor = null;
          }}
          >{#if o.label.includes(' · ')}<SuitText text={o.label.split(' · ')[0]} /><small>{o.label.split(' · ')[1]}</small>{:else}<SuitText
              text={o.label}
            />{/if}</button
        >
      {/each}
    </div>
  </div>
{/if}

<!-- the call, over the middle of the table, before it goes -->
{#if asking}
  {@const q = asking}
  {@const c = calling(q)}
  <button class="scrim light" onclick={() => (asking = null)} aria-label="Cancel"></button>
  <div class="ask panel" role="dialog" aria-modal="true" aria-label="Confirm your call" use:dialog={() => (asking = null)}>
    {#if c.about}<span class="eyebrow"><SuitText text={c.about} /></span>{/if}
    <div class="call">
      <SuitText text={c.what} />{#if c.worth}<small>{c.worth}</small>{/if}
    </div>
    <div class="ask-row">
      <button class="btn quiet" onclick={change}>Change</button>
      <button
        class="btn {q.spec.style === 'danger' ? 'danger' : 'primary'}"
        data-autofocus
        onclick={() => {
          const { spec, amount } = q;
          asking = null;
          onact(spec, amount);
        }}>Confirm</button
      >
    </div>
  </div>
{/if}

{#if amountFor?.amount}
  <AmountSheet
    spec={amountFor}
    {pot}
    oncancel={() => (amountFor = null)}
    onconfirm={(v) => {
      onact(amountFor!, v);
      amountFor = null;
    }}
  />
{/if}

<style>
  .bar {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    align-items: stretch;
    justify-content: flex-end;
    height: 100%;
    overflow-y: auto;
    scrollbar-width: none;
    /* a scrolling box clips what's outside it, the primary button's soft glow included: room
       for the glow inside, taken back outside so the buttons stay where they were */
    /* (only 8px on the right: the table's edge is close there) */
    padding: 10px 8px 22px 14px;
    margin: -10px -8px -22px -14px;
  }
  .bar .btn {
    flex-direction: column;
    gap: 0;
    line-height: 1.1;
    font-size: 0.9rem;
    padding: 0.5em 0.7em;
    /* the column is narrow on a phone: a long label ("Bid blind nil · 200") wraps rather than
       running past the button's edge */
    white-space: normal;
    text-wrap: balance;
    text-align: center;
    overflow-wrap: anywhere;
  }
  .bar small {
    font-size: 0.7rem;
    font-weight: 500;
    opacity: 0.8;
  }
  .with-clear {
    display: flex;
    gap: 0.45rem;
    align-items: stretch;
  }
  .with-clear > :global(.btn:not(.clear)) {
    flex: 1;
    min-width: 0;
  }
  .clear {
    flex: none;
    width: 40px;
    padding: 0;
    font-size: 1rem !important;
    color: var(--ink-dim);
  }
  .more {
    letter-spacing: 0.15em;
    min-height: 36px;
  }
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 40;
    background: linear-gradient(rgba(0, 0, 0, 0.45), rgba(0, 0, 0, 0.1) 70%);
  }
  .scrim.light {
    background: rgba(0, 0, 0, 0.25);
  }
  /* floats over the middle of the table: the hand and the seats' calls stay in sight around it */
  .ask {
    position: fixed;
    z-index: 41;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    width: min(17rem, calc(100vw - 24px));
    padding: 0.7rem 0.9rem 0.8rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    text-align: center;
    animation: pop 0.18s var(--ease-out);
    background: rgba(8, 26, 20, 0.96);
    background: color-mix(in srgb, var(--felt-3) 96%, transparent);
  }
  .call {
    font-size: 1.6rem;
    font-weight: 800;
    line-height: 1.1;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .call small {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--ink-dim);
  }
  .ask-row {
    display: flex;
    gap: 0.5rem;
    width: 100%;
  }
  .ask-row .btn {
    flex: 1;
  }
  .menu {
    background: rgba(8, 26, 20, 0.96);
    background: color-mix(in srgb, var(--felt-3) 96%, transparent);
    position: fixed;
    right: calc(12px + var(--safe-r));
    bottom: calc(12px + var(--safe-b));
    z-index: 41;
    display: flex;
    flex-direction: column;
    padding: 0.4rem;
    min-width: 13rem;
    max-height: calc(100vh - 24px - var(--safe-t) - var(--safe-b));
    max-height: calc(100dvh - 24px - var(--safe-t) - var(--safe-b));
    overflow: auto;
    animation: pop 0.18s var(--ease-out);
  }
  .item {
    text-align: left;
    padding: 0.7rem 0.9rem;
    border-radius: 12px;
    font-weight: 500;
    display: flex;
    justify-content: space-between;
    gap: 1rem;
  }
  .item:hover:not(:disabled),
  .item:active:not(:disabled) {
    background: var(--glass-hi);
  }
  .item:disabled {
    opacity: 0.4;
  }
  .item small {
    color: var(--ink-faint);
  }
  .item.danger {
    color: #ffb4a2;
  }
  /* pinned to the top so your hand stays visible while you decide */
  .sheet {
    position: fixed;
    z-index: 41;
    left: 50%;
    top: calc(8px + var(--safe-t));
    transform: translateX(-50%);
    width: min(28rem, calc(100vw - 24px));
    padding: 0.7rem 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    animation: pop 0.2s var(--ease-out);
    background: rgba(8, 26, 20, 0.96);
    background: color-mix(in srgb, var(--felt-3) 96%, transparent);
    max-height: calc(100vh - 24px);
    max-height: calc(100dvh - 24px);
    overflow: auto;
  }
  .row {
    display: flex;
    justify-content: flex-end;
  }
  .chead {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .x {
    width: 32px;
    height: 32px;
    font-size: 1.3rem;
    color: var(--ink-dim);
  }
  .choices {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(7rem, 1fr));
    gap: 0.35rem;
  }
  .choices.many {
    grid-template-columns: repeat(5, minmax(0, 1fr));
    max-height: 62vh;
    overflow-y: auto;
  }
  .choices.many .choice {
    padding: 0.2rem;
    line-height: 1.1;
  }
  .choice small {
    display: block;
    font-size: 0.72rem;
    font-weight: 600;
    opacity: 0.7;
  }
  .choice {
    min-height: 40px;
    padding: 0 0.4rem;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.07);
    border: 1px solid var(--line);
    font-weight: 700;
    font-size: 0.95rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .choice:disabled {
    opacity: 0.25;
  }
  .choice:active {
    transform: scale(0.97);
  }
  .targets {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr));
    gap: 0.4rem;
  }
  .target {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.45rem 0.6rem;
    border-radius: 14px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid var(--line);
    text-align: left;
    min-width: 0;
  }
  .target:active {
    transform: scale(0.97);
  }
  .who {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  /* (a score can be long: under the name, so the name keeps the width) */
  .who.noted {
    flex-direction: column;
    align-items: stretch;
    gap: 0;
  }
  .tname {
    font-weight: 700;
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .target small {
    font-size: 0.7rem;
    color: var(--gold);
    font-weight: 600;
    white-space: nowrap;
  }
  @keyframes pop {
    from {
      opacity: 0;
      scale: 0.96;
    }
  }
  /* a race (Slap!, Grab a spoon): the boldest, biggest thing on the screen, easy to hit fast */
  .btn.slap {
    min-width: 6.5rem;
    min-height: 64px;
    font-size: 1.15rem;
    letter-spacing: 0.04em;
    touch-action: manipulation;
    background: linear-gradient(180deg, #f08a6c, #d4573a);
    border-color: rgba(255, 255, 255, 0.35);
    color: #fff;
    box-shadow: 0 6px 18px rgba(212, 87, 58, 0.4);
  }
  /* (a phone with the browser's bars showing: still the biggest, and the column's other button fits beside it) */
  @media (max-height: 320px) {
    .btn.slap {
      min-height: 52px;
    }
  }
</style>
