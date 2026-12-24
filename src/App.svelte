<script lang="ts">
  import { app } from './app.svelte';
  import Loader from './ui/components/Loader.svelte';
  import LeaveSheet from './ui/components/LeaveSheet.svelte';
  import Toast from './ui/components/Toast.svelte';
  import Home from './ui/screens/Home.svelte';
  import { applyLook } from './ui/looks';
  import { setReportContext } from './net/reports';
  import { isEventCode } from './net/protocol';

  $effect(() => {
    void app.sync();
  });

  // The lobby, table and TV screens load when first needed, so the home screen is quick to open
  // on a phone; once it's up, they load in the background so starting or joining a table is instant.
  let lobbyP: Promise<typeof import('./ui/screens/Lobby.svelte')> | undefined;
  let tableP: Promise<typeof import('./ui/screens/Table.svelte')> | undefined;
  let tvP: Promise<typeof import('./ui/screens/TvScreen.svelte')> | undefined;
  const lobby = () => (lobbyP ??= import('./ui/screens/Lobby.svelte'));
  const table = () => (tableP ??= import('./ui/screens/Table.svelte'));
  const tv = () => (tvP ??= import('./ui/screens/TvScreen.svelte'));
  // (a tournament's screens, and its code: only for those in one)
  const eventPhone = () => import('./ui/screens/EventPhone.svelte');
  const eventDirector = () => import('./ui/screens/EventDirector.svelte');
  const eventStandby = () => import('./ui/screens/EventStandby.svelte');
  const eventBoard = () => import('./ui/screens/EventBoard.svelte');
  const screen = $derived(app.events?.screen);
  $effect(() => {
    const later = () => {
      void lobby();
      void table();
      void import('./net/host');
    };
    const t = setTimeout(() => ('requestIdleCallback' in window ? requestIdleCallback(later, { timeout: 4000 }) : later()), 1500);
    return () => clearTimeout(t);
  });

  const route = $derived(app.route);
  const view = $derived(app.view);
  // the table's card backs and cloth on every screen at the table (the default elsewhere)
  $effect(() => applyLook(route.name === 'home' ? null : view?.lobby.look));
  // what's being played, for error reports
  $effect(() => setReportContext({ game: view?.lobby.gameId, phase: view?.state?.phase ?? (view ? 'lobby' : route.name) }));

  // a replay belongs to the game being played: it closes when that game does
  $effect(() => {
    if (!view?.state && app.replay) app.closeReplay();
  });

  // seconds spent looking for the table, for progress and troubleshooting hints
  let now = $state(Date.now());
  // (only while looking: no timer ticking all game)
  const looking = $derived(!!app.joinStarted && !view);
  $effect(() => {
    if (!looking) return;
    now = Date.now();
    const t = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(t);
  });
  const waited = $derived(app.joinStarted ? Math.max(0, Math.round((now - app.joinStarted) / 1000)) : 0);
  const LABEL: Record<string, string> = {
    relay: 'the Lamplight relay',
    nostr: 'Nostr relays',
    mqtt: 'MQTT brokers',
    torrent: 'WebTorrent trackers',
    local: 'this browser',
  };
  const trying = $derived(app.netStatus?.networks.map((n) => LABEL[n.kind] ?? n.kind).join(', ') ?? '');
  /** The relay has no host at this table (a mistyped code, or the host isn't here yet): said once it's had a moment to come. */
  const nobodyHome = $derived(waited >= 4 && app.netStatus?.networks.find((n) => n.kind === 'relay')?.hosted === false);
  // local test mode has no relays to wait for
  const relaysUp = $derived(app.net === 'local' ? 1 : (app.netStatus?.networks.reduce((n, x) => n + x.up, 0) ?? 0));
</script>

<!-- while a screen's code downloads (first visit only; shown after a moment, so fast loads don't flash) -->
{#snippet waiting()}<div class="screen-wait"><Loader size={48} label="Loading" /></div>{/snippet}
<!-- …and when it doesn't come -->
{#snippet failed()}
  <div class="connecting" role="alert">
    <p>This page didn’t finish loading.</p>
    <p class="small">Check your connection. You’ll be right where you were.</p>
    <button class="btn primary" onclick={() => location.reload()}>Try again</button>
  </div>
{/snippet}

{#if route.name === 'home'}
  <!-- (a new invite while the home screen is open fills in its code) -->
  {#key route.code}<Home code={route.code} />{/key}
{:else if route.name === 'tv'}
  {#await tv()}{@render waiting()}{:then m}<m.default />{:catch}{@render failed()}{/await}
{:else if route.name === 'event'}
  {#await Promise.all([eventPhone(), app.loadEvents()])}{@render waiting()}{:then [m]}<m.default />{:catch}{@render failed()}{/await}
{:else if route.name === 'direct'}
  {#await Promise.all([eventDirector(), app.loadEvents()])}{@render waiting()}{:then [m]}<m.default />{:catch}{@render failed()}{/await}
{:else if route.name === 'standby'}
  {#await Promise.all([eventStandby(), app.loadEvents()])}{@render waiting()}{:then [m]}<m.default />{:catch}{@render failed()}{/await}
{:else if route.name === 'display' && isEventCode(route.code)}
  {#await eventBoard()}{@render waiting()}{:then m}
    <m.default
      code={route.code}
      board={screen?.board ?? null}
      people={screen?.people ?? []}
      tiles={screen?.tiles ?? []}
      live={screen?.live ?? null}
      show={screen?.show ?? 'turn'}
    />
  {:catch}{@render failed()}{/await}
{:else if !view && app.openFailed}
  <div class="connecting" role="alert">
    <p>Couldn’t open your table <b>{route.code}</b>.</p>
    <p class="small">Part of the game didn’t download. Check your connection.</p>
    <div class="row">
      <button class="btn primary" onclick={() => location.reload()}>Try again</button>
      <button class="btn quiet" onclick={() => app.go('/')}>Cancel</button>
    </div>
  </div>
{:else if !view}
  <div class="connecting">
    <span class="load"><Loader size={48} /></span>
    {#if app.starting}
      <!-- (this device's own table, opening: no network to wait for, just its code loading) -->
      <p>Starting your table <b>{route.code}</b>…</p>
    {:else}
      <p>Finding table <b>{route.code}</b>… <span class="secs">{waited}s</span></p>
      {#if trying}<p class="small">Looking via {trying}{relaysUp ? '' : ' (connecting…)'}</p>{/if}
    {/if}
    {#if app.starting}
      <!-- (nothing to suggest: it opens as soon as its code is here) -->
    {:else if nobodyHome}
      <p role="status">Nobody is hosting table <b>{route.code}</b> right now.</p>
      <p class="small">Check the code with whoever started the table. If it’s right, you’ll join as soon as their phone is back.</p>
    {:else if waited < 12}
      <p class="small">Joining usually takes a few seconds.</p>
    {:else}
      <ul class="tips">
        <li>Is the host's screen on, with the table open? Phones pause background tabs.</li>
        <li>Double-check the code: <b>{route.code}</b>.</li>
        {#if app.net === 'local'}<li>Local test mode only links tabs in the same browser — not private tabs or other devices.</li>{/if}
        {#if app.netStatus && !relaysUp}<li>This device can't reach the internet — check its connection.</li>{/if}
        <li>Joining from somewhere else works too — the host just needs to be online with the table open.</li>
      </ul>
    {/if}
    <div class="row">
      {#if waited >= 12 && !app.starting && !nobodyHome}<button class="btn" onclick={() => app.rejoin()}>Try again</button>{/if}
      <button class="btn quiet" onclick={() => app.go('/')}>Cancel</button>
    </div>
  </div>
{:else if view.state && view.lobby.started}
  {#key view.lobby.code}
    <!-- (replaying a finished hand: that moment on the table instead, with no moves to make) -->
    {#await table()}{@render waiting()}{:then m}
      <m.default
        view={app.replay ? { ...view, state: app.replay.state, status: app.replay.status, actions: [] } : view}
        display={route.name === 'display' || app.hostScreen}
        replay={app.replay}
      />
    {:catch}{@render failed()}{/await}
  {/key}
{:else}
  {#await lobby()}{@render waiting()}{:then m}<m.default {view} />{:catch}{@render failed()}{/await}
{/if}

{#if view && app.isHost && app.offline}
  <div class="reconnect" class:lobby={!view.state} role="status">You’re offline — everyone else is waiting for your phone to reconnect</div>
{:else if view && !app.isHost && !app.connected}
  {#if app.takingOver}
    <div class="reconnect" class:lobby={!view.state} role="status">Taking over the table…</div>
  {:else if app.offline}
    <div class="reconnect" class:lobby={!view.state} role="status">You’re offline — reconnecting…</div>
  {:else if app.canTakeOver}
    <div class="reconnect takeover" class:lobby={!view.state} role="status">
      <span>The host’s phone has dropped out.</span>
      <button class="btn primary" onclick={() => app.takeOver()}>Take over hosting</button>
    </div>
  {:else if app.hostGone}
    <div class="reconnect" class:lobby={!view.state} role="status">The host’s phone has dropped out — waiting for it to come back</div>
  {:else}
    <div class="reconnect" class:lobby={!view.state} role="status">Reconnecting…</div>
  {/if}
{:else if app.sending}
  <!-- (only if it takes a while: most moves land at once) -->
  <div class="reconnect sending" role="status">Sending your move…</div>
{/if}

{#if app.leaving && view}<LeaveSheet onclose={() => (app.leaving = false)} />{/if}

<Toast />

<style>
  .connecting {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.6rem;
    text-align: center;
    padding: 2rem;
  }
  .connecting p {
    margin: 0;
  }
  .small {
    color: var(--ink-dim);
    font-size: 0.85rem;
    max-width: 24rem;
  }
  .secs {
    color: var(--ink-faint);
    font-variant-numeric: tabular-nums;
    font-size: 0.85rem;
  }
  .tips {
    text-align: left;
    max-width: 30rem;
    margin: 0.2rem 0;
    padding-left: 1.1rem;
    color: var(--ink-dim);
    font-size: 0.82rem;
    line-height: 1.45;
  }
  .row {
    display: flex;
    gap: 0.5rem;
  }
  /* breathing room for the loader's lift and glow */
  .load {
    margin-bottom: 0.8rem;
  }
  .screen-wait {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    animation: appear 0.3s ease 0.4s both;
  }
  @keyframes appear {
    from {
      opacity: 0;
    }
  }
  .reconnect {
    position: fixed;
    z-index: 90;
    bottom: calc(10px + var(--safe-b));
    /* (as wide as its words, up to the screen's width: centred by its margins, as anything pushed
       to the middle from the left gets only half the width before it wraps) */
    inset-inline: 12px;
    margin-inline: auto;
    width: fit-content;
    text-align: center;
    padding: 0.4rem 1rem;
    border-radius: 18px;
    background: rgba(201, 154, 46, 0.95);
    color: #2a1d05;
    font-weight: 600;
    font-size: 0.85rem;
  }
  .reconnect.takeover {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    padding: 0.35rem 0.4rem 0.35rem 1rem;
    text-align: left;
  }
  /* (clear of the lobby's bar, docked at the bottom) */
  .reconnect.lobby {
    bottom: calc(80px + var(--safe-b));
  }
  .reconnect.sending {
    animation: appear 0.3s ease 1.5s both;
  }
  .reconnect.takeover .btn {
    padding: 0.35rem 0.9rem;
    font-size: 0.85rem;
    white-space: nowrap;
  }
</style>
