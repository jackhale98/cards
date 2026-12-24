<script lang="ts">
  import { bugReportLink, CONTACT_EMAIL, gameRequestLink, SUPPORT_URL } from '../contact';
  import { untrack } from 'svelte';
  import { app } from '../../app.svelte';
  import { CODE_LENGTH, EVENT_CODE_LENGTH, isEventCode, isValidCode, normaliseAnyCode } from '../../net/protocol';
  import AvatarBadge from '../components/AvatarBadge.svelte';
  import AvatarPicker from '../components/AvatarPicker.svelte';
  import Card from '../components/Card.svelte';
  import Sheet from '../components/Sheet.svelte';
  import { takeHomeScreenTip } from '../homeScreen';
  import RecordSheet from '../components/RecordSheet.svelte';
  import { loadRecord } from '../record';

  let { code: initialCode = '' }: { code?: string } = $props();
  let code = $state(normaliseAnyCode(untrack(() => initialCode || app.typedCode)));
  /** A table's code, or a tournament's (six letters). */
  const usable = (c: string) => isValidCode(c) || isEventCode(c);
  /** Arrived by an invite link (`#/join/ABCD`). */
  const invited = untrack(() => (usable(normaliseAnyCode(initialCode)) ? normaliseAnyCode(initialCode) : ''));
  let name = $state(app.name);
  const saved = app.savedHost;
  /** The table this device was last at, as a player. */
  const wayBack = invited ? null : app.wayBack;
  // the button lights up as soon as the code is complete; a missing name is asked for on tap
  const canJoin = $derived(usable(code));
  let nameInput: HTMLInputElement;
  let needName = $state(false);
  /** No name yet: point at the name box instead of silently doing nothing. */
  function askForName() {
    needName = true;
    nameInput?.focus();
    app.say('Add your name first, so everyone knows who you are');
  }
  let picking = $state(false);
  let about = $state(false);
  /** Your record across game nights (shown once there's a game in it). */
  let record = $state(false);
  const hasRecord = loadRecord().length > 0;
  // (once, on an iPhone in Safari; not when an invite brought them, to join is what they came for)
  let homeTip = $state(!invited && takeHomeScreenTip());

  function commitName() {
    app.setName(name.trim());
  }
  function host() {
    if (!name.trim()) return askForName();
    commitName();
    app.createRoom();
  }
  function join(display = false) {
    if (!usable(code)) return app.say(`Table codes are ${CODE_LENGTH} letters, tournaments’ ${EVENT_CODE_LENGTH}`);
    if (!display && !name.trim()) return askForName();
    commitName();
    app.typedCode = code;
    // (a tournament's code: sign up with its director)
    app.go(`/${display ? 'display' : isEventCode(code) ? 'event' : 'room'}/${code}`);
  }
  /** Run a tournament from this device: it directs, and its screen shows the event. */
  function direct() {
    if (!name.trim()) return askForName();
    commitName();
    void app.loadEvents().then((events) => app.go(`/direct/${events.create(app.recentGames[0])}`));
  }
  // (development builds: loading a debug snapshot)
  let snapshotOpen = $state(false);
  let snapshotText = $state('');
  let snapshotError = $state('');
</script>

{#if picking}
  <Sheet title="Pick your look" onclose={() => (picking = false)}>
    <AvatarPicker value={app.avatar} {name} onpick={(a) => app.setProfile(name.trim(), a)} />
  </Sheet>
{/if}

{#if about}
  <Sheet title="How Lamplight works" onclose={() => (about = false)}>
    <div class="about">
      <h4>Playing together</h4>
      <ol>
        <li><b>One person starts a table</b> and picks the game.</li>
        <li>
          <b>Everyone else joins</b> by scanning the QR code, typing the five-letter table code, or tapping the invite link (it works from anywhere, not just the
          same room).
        </li>
        <li><b>Your cards are on your phone.</b> Turn it sideways: they're along the bottom, the table in the middle. No one else's phone ever sees them.</li>
        <li><b>Short of players?</b> Bots fill empty seats, Easy, Normal or Hard.</li>
        <li>
          <b>A game we don't have?</b> Pick <b>Free Table</b>, at the end of the game list: a real deck with no rules enforced. Deal, draw, play, pass and bet
          however your game goes, house rules welcome, and anyone can undo a slip.
        </li>
      </ol>

      <h4>Game night</h4>
      <ul>
        <li>Every finished game adds to the evening's <b>scoreboard</b>: 3, 2 and 1 points for the podium, and partners share.</li>
        <li>
          <b>More people than the game seats?</b> Everyone still gets a seat at the table. The host taps <b>In / Out</b> to choose who plays; the rest watch, and
          whoever sat out plays next.
        </li>
        <li>
          <b>Split the table</b> to run two games at once: the host picks a group and whose phone hosts their new table. They take the scoreboard with them, and
          <b>Everyone back</b> brings them home with their games added.
        </li>
      </ul>

      <h4>Go full screen</h4>
      <ul>
        <li><b>Android:</b> tap <b>Full screen</b> in the table menu (☰) — the browser's bars disappear and the table fills the phone.</li>
        <li>
          <b>iPhone:</b> Safari doesn't allow full screen for websites, so add Lamplight to your Home Screen: tap <b>Share</b>, then <b>Add to Home Screen</b>.
          Open it from that icon and it fills the screen like an app.
        </li>
      </ul>

      <h4>On a TV or a big screen</h4>
      <ul>
        <li>
          <b>Chromecast or Google TV:</b> tap <b>TV</b> in the lobby (or <b>Show on a TV</b> in the table menu), then <b>Cast</b>. Cast from Chrome or Edge on
          any device at the table — a player's Android phone, or a laptop.
        </li>
        <li><b>Any TV with a web browser:</b> open <b>lamplight.cards/tv</b> on it, and type the code it shows into <b>Show on a TV</b> on a phone.</li>
        <li>
          <b>A laptop or tablet in the middle:</b> open the site and choose <b>Use this device as the table display</b>. A laptop doing this can cast it on to
          the TV too.
        </li>
        <li>With a table screen on, phones switch to a bigger hand. Mute the TV from any phone's table menu (<b>TV sound</b>).</li>
        <li><b>Apple TV:</b> use Screen Mirroring from a spare iPad or phone showing the table display — not your own phone, or everyone sees your hand.</li>
      </ul>

      <h4>Make it yours</h4>
      <ul>
        <li>Tap your avatar to pick an emoji and colour.</li>
        <li>The host chooses the <b>card backs and table cloth</b> for everyone (🎴 in the lobby, or the table menu mid-game).</li>
        <li>Prefer ♦ blue and ♣ green? Turn on <b>Four-colour suits</b> in the table menu.</li>
      </ul>

      <h4>Good to know</h4>
      <ul>
        <li>Refresh or lose signal and you keep your seat. If the host's phone drops out, any player can <b>take over hosting</b> and the game carries on.</li>
        <li>
          Rules follow <a href="https://www.pagat.com" target="_blank" rel="noreferrer">pagat.com</a>. Each game's <b>How to play</b> is in its table menu, and the
          tip at the top always says what to do next.
        </li>
        <li>No accounts, no ads, nothing to install.</li>
        <li>
          If something breaks, Lamplight sends an anonymous report — the error and the kind of device, never your cards, name or table — so it can be fixed.
        </li>
        <li>Found a bug, or want a game we don't have? Write to <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.</li>
        <li>
          Lamplight is free. If it makes your game nights better, you can <a href={SUPPORT_URL} target="_blank" rel="noreferrer">buy us a beer on Ko-fi</a> 🍺
        </li>
      </ul>
    </div>
  </Sheet>
{/if}

{#if record}<RecordSheet onclose={() => (record = false)} />{/if}

<main class="home">
  {#if hasRecord}
    <button class="info record" onclick={() => (record = true)} aria-label="Your record">
      <svg
        viewBox="0 0 24 24"
        width="20"
        height="20"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"><path d="M7 4h10v3a5 5 0 0 1-10 0V4Zm5 8v4m-4 4h8m-4-4v4M7 6H4v1a3 3 0 0 0 3 3m10-4h3v1a3 3 0 0 1-3 3" /></svg
      >
    </button>
  {/if}
  <button class="info" onclick={() => (about = true)} aria-label="How Lamplight works">
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <circle cx="12" cy="12" r="9.2" fill="none" stroke="currentColor" stroke-width="1.6" />
      <circle cx="12" cy="7.6" r="1.25" fill="currentColor" />
      <path d="M12 11v6" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
    </svg>
  </button>
  <section class="hero">
    <div class="fan" aria-hidden="true">
      <div class="f f1"><Card id="AS" /></div>
      <div class="f f2"><Card id="KH" /></div>
      <div class="f f3"><Card id="QD" /></div>
      <div class="f f4"><Card id="JC" /></div>
    </div>
    <h1>Lamplight</h1>
    <p class="tag">Pull up a chair. Your cards are on your phone.</p>
  </section>

  <section class="form panel">
    <div class="field">
      <span class="eyebrow">You</span>
      <div class="who">
        <button class="avatar-btn" onclick={() => (picking = true)} aria-label="Choose your avatar">
          <AvatarBadge avatar={app.avatar} {name} size={46} />
          <span class="edit">✎</span>
        </button>
        <input
          bind:this={nameInput}
          class:need={needName && !name.trim()}
          bind:value={name}
          oninput={() => (needName = false)}
          onblur={commitName}
          maxlength="20"
          placeholder="e.g. Sam"
          autocomplete="nickname"
          enterkeyhint="done"
          aria-label="Your name"
        />
      </div>
    </div>

    <!-- arriving by an invite, joining is the main thing to do -->
    <button class="btn wide" class:primary={!invited} class:light={!invited} onclick={host}>Start a table</button>

    {#if invited}
      <p class="invited">
        You're invited to {isEventCode(invited) ? 'the tournament' : 'table'} <b>{invited}</b> — add your name and {isEventCode(invited)
          ? 'sign up'
          : 'deal yourself in'}.
      </p>
    {/if}
    <div class="or"><span>or join one</span></div>

    <div class="join">
      <input
        class="code"
        value={code}
        oninput={(e) => (code = normaliseAnyCode(e.currentTarget.value))}
        onkeydown={(e) => e.key === 'Enter' && join()}
        placeholder="CODE"
        maxlength={EVENT_CODE_LENGTH}
        autocapitalize="characters"
        autocomplete="off"
        spellcheck="false"
        aria-label="Table code"
      />
      <button class="btn" class:primary={!!invited} class:light={!!invited} disabled={!canJoin} onclick={() => join()}
        >{isEventCode(code) ? 'Sign me up' : 'Deal me in'}</button
      >
    </div>
    <button class="link" disabled={!canJoin} onclick={() => join(true)}
      >Use this device as the {isEventCode(code) ? 'tournament’s screen' : 'table display'}</button
    >
    <button class="link" onclick={direct}>Run a tournament</button>

    {#if import.meta.env.DEV}
      <!-- (development builds: put a table copied with the menu's "Copy debug snapshot" back on screen) -->
      <button class="link" onclick={() => (snapshotOpen = true)}>Load debug snapshot</button>
    {/if}
    {#if saved}
      <button class="resume" onclick={() => app.resumeRoom(saved.code)}>
        ↻ Resume your table <b>{saved.code}</b>
      </button>
    {/if}
    {#if wayBack}
      <button class="resume" onclick={() => app.go(`/room/${wayBack}`)}>
        ↩ Back to table <b>{wayBack}</b>
      </button>
    {/if}
  </section>

  {#if homeTip}
    <aside class="home-tip panel" aria-label="Add to Home Screen">
      <p>
        <b>Add Lamplight to your Home Screen</b> to play full screen, like an app: tap <b>Share</b> (or ⋯), then <b>Add to Home Screen</b>.
      </p>
      <button class="btn" onclick={() => (homeTip = false)}>Got it</button>
    </aside>
  {/if}

  <footer>
    Devices link directly whenever they can, so on the same WiFi your game stays in the room. No accounts, no app store. · <a href="./about/"
      >What is Lamplight?</a
    >
    · <a href="https://github.com/jackhale98/cards" target="_blank" rel="noreferrer">Open source</a>
    · <a href={bugReportLink()}>Report a bug</a>
    · <a href={gameRequestLink()}>Request a game</a>
    · <a href={SUPPORT_URL} target="_blank" rel="noreferrer">🍺 Support Lamplight</a>
  </footer>
</main>

{#if snapshotOpen}
  <Sheet title="Load debug snapshot" onclose={() => (snapshotOpen = false)}>
    <textarea class="snapshot" bind:value={snapshotText} placeholder="Paste a snapshot here" aria-label="Snapshot"></textarea>
    {#if snapshotError}<p class="snapshot-error">{snapshotError}</p>{/if}
    <button class="btn primary" disabled={!snapshotText.trim()} onclick={() => (snapshotError = app.loadSnapshot(snapshotText) ?? '')}>Load it</button>
  </Sheet>
{/if}

<style>
  .info {
    position: absolute;
    z-index: 2;
    top: calc(10px + var(--safe-t));
    right: calc(12px + var(--safe-r));
    width: 40px;
    height: 40px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: var(--glass);
    border: 1px solid var(--line);
    color: var(--ink-dim);
  }
  .info.record {
    right: calc(60px + var(--safe-r));
  }
  .about h4 {
    margin: 1rem 0 0.35rem;
    font-family: var(--font-card);
    font-size: 1.02rem;
    color: var(--gold);
  }
  .about h4:first-child {
    margin-top: 0.2rem;
  }
  .about li {
    margin: 0 0 0.45rem;
    line-height: 1.45;
    color: var(--ink-dim);
  }
  .about b {
    color: var(--ink);
  }
  .about ol,
  .about ul {
    margin: 0;
    padding-left: 1.2rem;
  }
  .about a {
    color: inherit;
  }
  .home {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1fr minmax(280px, 380px);
    grid-template-rows: 1fr auto;
    align-items: center;
    gap: 1rem 2rem;
    padding: calc(16px + var(--safe-t)) calc(24px + var(--safe-r)) calc(10px + var(--safe-b)) calc(24px + var(--safe-l));
    overflow: auto;
    /* Lamplight: a warm lamp just out of frame, upper left, over a warmer felt */
    --glow: rgba(255, 196, 118, 0.51);
    background:
      radial-gradient(ellipse 85% 150% at -6% -12%, var(--glow) 0%, rgba(255, 186, 104, 0.14) 40%, rgba(255, 186, 104, 0) 78%),
      radial-gradient(ellipse 130% 125% at 18% 10%, rgba(30, 12, 0, 0) 45%, rgba(30, 12, 0, 0.42) 100%),
      linear-gradient(rgba(255, 160, 80, 0.07), rgba(255, 160, 80, 0.07)), radial-gradient(ellipse 80% 70% at 50% 42%, #2f5e3e 0%, #1b3b28 55%, #0d1a10 100%);
  }
  @media (orientation: portrait), (max-width: 620px) {
    .home {
      grid-template-columns: 1fr;
      grid-template-rows: auto auto auto;
      align-content: center;
      background:
        radial-gradient(ellipse 150% 75% at -14% -8%, var(--glow) 0%, rgba(255, 186, 104, 0.14) 40%, rgba(255, 186, 104, 0) 78%),
        radial-gradient(ellipse 150% 110% at 15% 5%, rgba(30, 12, 0, 0) 45%, rgba(30, 12, 0, 0.42) 100%),
        linear-gradient(rgba(255, 160, 80, 0.07), rgba(255, 160, 80, 0.07)), radial-gradient(ellipse 80% 70% at 50% 42%, #2f5e3e 0%, #1b3b28 55%, #0d1a10 100%);
    }
  }
  .hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
  }
  .fan {
    position: relative;
    width: 200px;
    height: clamp(90px, 26vh, 150px);
    --cw: clamp(56px, 15vh, 86px);
  }
  .f {
    position: absolute;
    left: 50%;
    bottom: 0;
    transform-origin: 50% 110%;
    margin-left: calc(var(--cw) / -2);
    animation: deal 0.9s var(--ease-spring) both;
  }
  .f1 {
    --r: -24deg;
    animation-delay: 0.05s;
  }
  .f2 {
    --r: -8deg;
    animation-delay: 0.15s;
  }
  .f3 {
    --r: 8deg;
    animation-delay: 0.25s;
  }
  .f4 {
    --r: 24deg;
    animation-delay: 0.35s;
  }
  .f {
    transform: rotate(var(--r));
  }
  @keyframes deal {
    from {
      transform: rotate(0deg) translateY(30px);
      opacity: 0;
    }
  }
  h1 {
    font-family: var(--font-card);
    font-size: clamp(2.4rem, 9vh, 4rem);
    font-weight: 400;
    margin: 0.4rem 0 0;
    letter-spacing: -0.01em;
    color: #fbe7b2;
    text-shadow: 0 0 24px rgba(255, 200, 110, 0.35);
  }
  .tag {
    margin: 0.2rem 0 0;
    color: var(--ink-dim);
    max-width: 26rem;
    /* (on a narrow phone, two even lines rather than one word left on its own) */
    text-wrap: balance;
  }
  .form {
    background: rgba(26, 24, 14, 0.58);
    border-color: rgba(255, 214, 140, 0.22);
    padding: 1.1rem;
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }
  .who {
    display: flex;
    gap: 0.6rem;
    align-items: center;
  }
  .avatar-btn {
    position: relative;
    padding: 0;
    border-radius: 50%;
  }
  .edit {
    position: absolute;
    right: -3px;
    bottom: -3px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-size: 0.7rem;
    background: var(--ink);
    color: #10231c;
  }
  input {
    width: 100%;
    min-height: 46px;
    border-radius: 12px;
    border: 1px solid var(--line);
    background: rgba(0, 0, 0, 0.25);
    padding: 0 0.9rem;
    font-size: 1rem;
    outline: none;
    user-select: text;
    -webkit-user-select: text;
  }
  input:focus {
    border-color: var(--gold);
  }
  .wide {
    width: 100%;
  }
  .light {
    background: linear-gradient(180deg, #ffe7a3, #f2b84b);
    box-shadow: 0 6px 24px rgba(242, 184, 75, 0.35);
  }
  .or {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    color: var(--ink-faint);
    font-size: 0.75rem;
  }
  .or::before,
  .or::after {
    content: '';
    flex: 1;
    height: 1px;
    background: var(--line);
  }
  .join {
    display: flex;
    /* (with the text set large, the button goes under the box rather than squeezing it to nothing) */
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .join .code {
    flex: 1 1 8rem;
  }
  .join .btn {
    flex: none;
  }
  .code {
    font-family: var(--font-card);
    font-size: 1.4rem;
    letter-spacing: 0.35em;
    text-transform: uppercase;
    text-align: center;
  }
  .link {
    font-size: 0.78rem;
    color: var(--ink-dim);
    text-decoration: underline;
    text-underline-offset: 3px;
    align-self: center;
    padding: 0.2rem;
  }
  .link:disabled {
    opacity: 0.4;
  }
  .resume {
    margin-top: 0.2rem;
    padding: 0.6rem;
    border-radius: 12px;
    background: rgba(233, 196, 106, 0.1);
    border: 1px solid rgba(233, 196, 106, 0.35);
    color: var(--gold);
  }
  /* floats over the bottom of the page (the page doesn't move), clear of the home bar */
  .home-tip {
    position: fixed;
    z-index: 5;
    left: 50%;
    bottom: calc(12px + var(--safe-b));
    transform: translateX(-50%);
    width: min(34rem, calc(100vw - 24px - var(--safe-l) - var(--safe-r)));
    display: flex;
    align-items: center;
    gap: 0.8rem;
    padding: 0.7rem 0.8rem 0.7rem 1rem;
    background: rgba(26, 24, 14, 0.94);
    border-color: rgba(255, 214, 140, 0.3);
    animation: tip-in 0.35s var(--ease-out);
  }
  .home-tip p {
    margin: 0;
    font-size: 0.85rem;
    line-height: 1.4;
    color: var(--ink-dim);
  }
  .home-tip b {
    color: var(--ink);
  }
  .home-tip .btn {
    flex: none;
    font-size: 0.85rem;
    padding: 0.45em 0.9em;
  }
  @keyframes tip-in {
    from {
      opacity: 0;
      transform: translate(-50%, 12px);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .home-tip {
      animation: none;
    }
  }
  footer {
    grid-column: 1 / -1;
    text-align: center;
    font-size: 0.8rem;
    color: var(--ink-faint);
  }
  footer a {
    color: var(--ink-dim);
  }
  input.need {
    border-color: var(--gold);
    box-shadow: 0 0 0 3px rgba(233, 196, 106, 0.35);
  }
  .invited {
    margin: 0.2rem 0 0;
    padding: 0.5rem 0.7rem;
    border-radius: 12px;
    background: rgba(233, 196, 106, 0.12);
    border: 1px solid rgba(233, 196, 106, 0.3);
    font-size: 0.85rem;
    text-align: center;
  }
  .snapshot {
    width: 100%;
    min-height: 8rem;
    margin-bottom: 0.6rem;
    font:
      0.75rem/1.3 ui-monospace,
      monospace;
  }
  .snapshot-error {
    color: var(--danger);
    font-size: 0.85rem;
  }
</style>
