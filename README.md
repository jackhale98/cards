# Lamplight 🂡

**Your phone is your hand.** A fast, good-looking card table for friends in the same room.
One person hosts, everyone else scans a QR code, and each phone shows that player's hand plus
the middle of the table. It needs no accounts or app store, and there's no server to pay for.

- **31 games, each a plain JSON config file** run by a family engine (trick-taking, poker, rummy,
  canasta, hand and foot, pinochle, climbing, palace, eights, corners, cribbage, blackjack, baccarat,
  cheat, go fish, slap, spit, spoons, free table):
  - _Poker:_ Texas Hold'em, Omaha, Five Card Draw (jacks-or-better option), Seven Card Stud (bring-in, up cards on the table).
  - _Casino:_ Blackjack (double, split, insurance, surrender option), Baccarat (Punto Banco).
  - _Trick-taking:_ Contract Bridge (full auction, dummy; Chicago, rubber or duplicate scoring; bots bid SAYC or two over one, each call explained), Euchre (bowers,
    going alone), 500 (Avondale bids, misère and open misère, kitty, joker), Hearts (moon shooter's choice), Oh Hell,
    Pinochle (auction, passing, meld), Setback (Pitch: High, Low, Jack, Game; smudge), Spades (nil, blind nil, bags), Whist (honours option).
  - _Rummy:_ Canasta (may I go out?, play after the stock), Gin Rummy, Hand and Foot, Rummy 500 (jokers, Rummy! calls).
  - _Shedding:_ Cheat, Crazy Eights (eights call a suit, last card, Q/A/2 specials), Palace (Shithead), President.
  - _Family:_ Go Fish, Kings Corners. _Speed,_ played in real time: Egyptian Rat Screw, Slapjack, Spit, Spoons.
  - _More:_ Cribbage (auto scoring or count-your-own with muggins), and a rules-free **Free Table** for any game.
- **Other table sizes, as pagat gives them:** Hearts for 3–5, Spades for 3, 4 or 6, 500 for 3–6 (a called
  secret partner with five), Euchre for 4 or 6, Canasta for 2–4 or 6, Hand and Foot for 2–6, Cribbage for
  2–4, and two decks for big tables of Cheat, Crazy Eights and Rummy 500. A game's `byPlayers` in
  game.json changes its deck and rules for a given number of players.
- **Duplicate bridge in a room:** pick Duplicate scoring and each deal becomes a numbered board with its
  dealer and vulnerability, scored in IMPs against **another table** (whoever is sitting out plays the same
  boards at a second table, with bots in any empty seats; it runs on the host's device), against **par**
  (perfect bidding and play with every card known, worked out by the double-dummy solver in a worker), or
  **no one**.
- **How to play** is in every table's menu: a few short lines on the goal, a turn, scoring and the
  end, plus the rules for the number of players seated. The tip at the top says what to do right now,
  and only legal moves are offered.
- **Rules follow [pagat.com](https://www.pagat.com)**, with common variants as lobby options (25-point gin bonuses, defending alone in euchre, Oh Hell's short ladder…).
- **Always know what just happened:** the last move appears under the headline, pops up as a
  bubble on that player's seat, and poker seats show each player's action this street.
- **Bots** fill empty seats in every rules-enforced game; most games let the host pick **Easy / Normal / Hard**.
  In trick-taking games, Crazy Eights, President and Cribbage pegging they think ahead: they imagine the
  hidden cards many times over and play each choice out, with a hard time cap so phones stay cool.
  Poker bots estimate their real odds of winning against the pot; in Gin Hard looks a draw ahead;
  in Go Fish and Cheat difficulty is memory and card counting.
- **Sound:** a card snapping down, a deal, chips, a soft chime when it's your turn (handy with your
  phone face-down) and a fanfare at the end, all made in the browser. Mute it from the table menu.
- **The table's look:** the host picks the card backs (twelve designed decks: Classic, Lamplight,
  Crimson, Art Deco, Moon & Stars, Botanical, Tide, Rosette, Tartan, Sweater, Groovy, Bauhaus) and
  the table cloth (green baize, navy, burgundy, plum, oak, charcoal) in the lobby or mid-game; every
  phone and the TV follow. Each back is a small SVG drawn on the device: nothing to download.
- **Pick your look:** each player chooses an emoji avatar and colour, and every seat is labelled
  _your left_, _across_ or _your right_.
- **Built for landscape phones:** fanned hand, tap or swipe up to play, haptics, and keeps the screen awake.
  Full screen from the table menu on Android; on iPhone, Share → Add to Home Screen opens it full screen.
- **Table display:** put a tablet or laptop in the middle as the shared board (`Use this device as the table display`), or host from it: in the lobby, **This device: Table screen** makes the host's laptop the board instead of a player (quicker bots, and it can stay plugged in). A player's phone then runs the table too (picks the game, deals, back to the lobby): the first person in, or whoever the host picks. While one is connected, phones switch to _hand mode_: a bigger hand and your own info, with only the piles you can tap right now (switch back from the menu).
- **Friends far away:** the invite link works over the internet too (through the Lamplight relay), so someone in another city can join the table live.
- **Game night:** every finished game adds to a running scoreboard for the evening (3 / 2 / 1 points for the podium, partners share), shown in the lobby, on the game-over screen and in the scores sheet, as totals and as points per game played (fair to anyone who joined late); tonight's games are listed with their winners and times, and tapping one shows its final scores. The host can start a new night.
- **Big groups:** everyone who joins gets a seat at the table, even past what the game seats. The
  host taps **In / Out** to choose who plays; the rest watch, and whoever sat out plays the next game.
  **Split the table** sends a group off to a table of their own (one of their phones hosts it) with
  tonight's scoreboard, ready to deal the same game (or pick another), and **Everyone back** brings them home with their games added to the tally.
- **Late arrivals:** someone who comes mid-game watches, and with bots in the game can tap **Take over for
  Ada** to have that bot's cards and score from then on, and any game night points at the end.
- **Tournaments:** **Run a tournament** on the home screen makes a director of that device (usually a
  laptop). Players join with a six-letter code, sign up, and are moved to their table each round. Formats:
  Swiss, round robin, knockout, **duplicate bridge** as pairs (matchpoints) or teams (IMPs), and
  **multi-table Hold'em / Omaha** (chips and knockouts, tables kept even and broken up, a blind clock).
  Each table is hosted on one of its players' phones (if that player is knocked out, someone still in
  hosts it next; if the phone goes quiet, the director takes over that table) or on the director's
  device. A TV or tablet can show the standings as an event board, a second
  device can be a **standby director** that takes over if the first stops, and the results save as a file
  (duplicate: a PBN of every table's boards). A laptop directs 64 tables; the measurements are in
  [docs/SCALE.md](docs/SCALE.md).
- **Look back:** step through the last few hands as you saw them (replay), and save a whole game as a
  spreadsheet (CSV, only your own cards), or as a bridge PBN file (Contract Bridge) or poker Open Hand
  History (Hold'em and Omaha).
- **Four-colour suits** (♣ green, ♦ blue) for anyone who wants them, from the table menu on each phone.
- **Show playable cards** (on unless turned off): cards you can't use right now are shaded. Turn it off
  in the table menu to find your own moves; a tap on a card you can't play says so.
- **Resilient:** a refreshed phone keeps its seat, and a refreshed host resumes the game. Once visited, the app opens without a connection too (a service worker keeps it; each game's rules are kept after its first play).

## Showing the table on a TV

From the lobby (**TV**) or the table menu (**Show on a TV**):

- **Any TV with a web browser** (Samsung, LG, Fire TV, a games console…): open `lamplight.cards/tv` on
  the TV. It shows a five-letter code; type it into the phone and the TV becomes the table display.
  Nobody has to type on the remote. (The pairing goes through the relay in a tiny room of its own.)
- **Chromecast / Google TV:** from Chrome on Android or a computer, tap _Cast_. The TV runs the app at
  `/?cast=1` as a Cast receiver and is told the table code over a custom channel. The receiver is
  published in the Google Cast console (App ID `221DFB34`, built into `src/net/cast.ts`); how it was
  set up, and how to test a change on your own receiver, is in [docs/CHROMECAST.md](docs/CHROMECAST.md).
- **TV sound:** the table screen plays the table's sounds; anyone at the table can mute it from their
  phone's table menu (**TV sound**), since a Chromecast has no menu of its own.
- **Apple TV:** websites can't send their own picture to an Apple TV, so use Screen Mirroring from a
  spare iPad or phone that has the table open as the table display (not your own phone — it would
  show your hand).

## Contact

Found a bug, or want a game we don't have yet? Email **[contact@lamplight.cards](mailto:contact@lamplight.cards)**
(the site has "Report a bug" and "Request a game" links on the home screen, and "Report a problem" in
the table menu, which fills in the game and table for you).

Lamplight is free, with no ads and no accounts. If it makes your game nights better, you can
[buy us a beer on Ko-fi](https://ko-fi.com/lamplightcards) 🍺

## How the connection works

The site is static files (Cloudflare Pages, [lamplight.cards](https://lamplight.cards)); the
game itself runs on the host's phone. Devices find each other through the **Lamplight relay**
(`relay/`, a Cloudflare Worker with one Durable Object per table):

1. Every device opens a WebSocket to `relay.lamplight.cards` for its table code.
2. Through it, each pair of devices sets up a **direct WebRTC link** (Cloudflare's STUN server
   helps them find each other). Game messages go over the direct link whenever it's open, so on
   the same WiFi your game stays in the room.
3. If a network won't allow direct links (some hotel and guest WiFi), the relay passes the
   messages along instead. It never sees a card, and an idle table costs nothing (WebSocket
   hibernation).

As a backup, three public signalling networks via [Trystero](https://github.com/dmotz/trystero)
(Nostr, MQTT and WebTorrent trackers) stay closed while the relay works, which keeps each phone
to one connection. If the host can't reach the relay for 5 seconds it opens all of them, and a
guest adds them one by one if nobody answers through the relay. A device can be reached on several
networks at once; each view carries the host's id and version, so duplicates are ignored.

The host pings a player whose phone has been quiet for a while (about every 9 seconds; moves and
answers count): everyone sees each player's latency (riding along with the pings, when a light
changes), a phone that goes to sleep is noticed within 20 seconds (it keeps its seat), and a guest
that loses the host rebuilds its connection automatically. A player reached on several networks
gets everything on one of them.

**On a poor connection:** a phone that changes networks (Wi-Fi to cell) is often left with a socket
that looks open and carries nothing, so each phone checks its own: nothing heard for 10 seconds, a
move not acknowledged, or the phone waking, and it asks; no answer, and it opens a new one (it waits
longer on a slow network). Moves are numbered and acknowledged: one that got lost is sent again, and
never made twice. The host's pings say which view each player should have by now, so a lost update is
asked for again. A phone that drops in the lobby keeps its seat for a minute.

**If the host's phone dies**, the game isn't lost. The host sends two of the players an encrypted,
compressed backup of the whole game at the end of each trick or hand (and every 30 seconds at
most otherwise: a game night lasts hours, and backups cost data), and leaves only the key with the
relay, so no phone can read anyone else's cards. A holder who leaves is replaced at once. Once the
host has been gone for 20 seconds (and stopped sending its heartbeat), those players see **Take
over hosting**: the first to tap it gets the key from the relay, opens its backup and hosts from
where the game was at that backup. Everyone keeps their seat, bots carry on, and when the old host
comes back it rejoins as a player in its own seat (`src/net/backup.ts`, `takeover` in
`relay/src/index.ts`). If the relay's answer is lost on the way, the same phone can ask again. A host
who leaves on purpose can hand the table to a player there and then (`release`), with no wait.

Players get only what changed on their screen (`src/net/patch.ts`), nothing at all when a move is
hidden from them, and the relay's connections are compressed (`permessage-deflate`, which Workers
negotiate on our compatibility date).

The host's device runs the rules and is the single source of truth. Every other device sends
_intents_ ("play the 7♣") and gets back a **personalised view**. Your device never receives
another player's hidden cards, so nobody can peek with dev tools.

> Bluetooth isn't used: Web Bluetooth isn't available on iOS, and browsers can't advertise as a
> Bluetooth device. An offline QR-code pairing mode is on the roadmap for the no-internet case.
> (The app itself opens offline, but phones still need a network to find each other.)

**Tournaments** use the same relay: the director has a room, each table has its own, and a phone proves
who it is with a secret it gives the director once. Moves between tables are signed, a table's host is
given only its own seats' keys, and a standby director's copy is sealed with a key the relay holds
until the director has gone.

## Development

```bash
pnpm install
pnpm dev          # http://localhost:5173
pnpm test         # engine, rules, networking and schema tests
pnpm test:quick   # the same without the slow bot-strength and bot-legality suites
pnpm test:e2e     # every game dealt in a real browser at phone, laptop and TV sizes, plus the offline,
                  # CSP and relay checks (WebKit too with PW_WEBKIT=1)
pnpm records      # bots play bridge and Hold'em; python tools/check_records.py records checks them
pnpm load         # how big a tournament one director runs (see docs/SCALE.md)
pnpm gen:types    # regenerate the game.json types after changing the schema
pnpm check        # type check
pnpm lint         # ESLint;  pnpm format rewrites files with Prettier
pnpm build        # static site in dist/
pnpm verify       # all of the above but e2e, plus the relay's type check (verify:all adds e2e)
```

Working on the code with an AI agent? [CLAUDE.md](CLAUDE.md) is the map and the rules to keep.

**Testing multiplayer on one computer:** add `?net=local` to the URL to connect browser tabs
through a `BroadcastChannel` instead of WebRTC (`http://localhost:5173/?net=local`). Host in one
tab and join from others. Each tab is its own player.

**Testing on phones:** `pnpm dev --host`, then open the printed LAN address on each phone.

### Deploying

Cloudflare builds `main` (`pnpm build` → `dist`) and serves it at
[lamplight.cards](https://lamplight.cards), as `wrangler.jsonc` says; every other branch gets its own
preview URL. Cache headers live in `public/_headers`. GitHub Actions (`.github/workflows/ci.yml`) type-checks, tests
and builds every push and pull request.
The site uses relative paths and hash routing, so it works under any repository name.

**Error reports.** When something breaks on the real site (a crash in the browser, or the host's rules
engine hitting an error it shouldn't), the app sends the relay a short anonymous report: the error,
where in the code, the game and phase, the browser and the build. Never cards, names or table codes,
each distinct error once and a few at most per visit (`src/net/reports.ts`). The relay keeps them in a
small SQLite-backed Durable Object, counting repeats. To read them, set a secret on the relay
(`npx wrangler secret put REPORTS_KEY` in `relay/`, or Workers → lamplight-relay → Settings → Variables
→ add a secret) and open `https://relay.lamplight.cards/reports?key=<that secret>`. Without the secret
the page doesn't exist.

The relay deploys separately, from `relay/`: Cloudflare builds and deploys it from `main` by itself (the repo is connected in Cloudflare with root directory `relay`; `npx wrangler deploy` there does it by hand). Keep relay protocol changes working with the site one version behind, since the two go live independently. Test it locally with `npx wrangler dev` in `relay/`,
`node smoke.mjs`, and the app at `?relay=ws://127.0.0.1:8787` (honoured only on localhost or a dev server) (`&net=relay` to skip the public
networks).

## Project layout

```
src/
  engine/       pure TypeScript, no DOM or network: cards, seeded RNG, zones, redaction,
                validate (actions checked against what was offered)
    families/   one engine per kind of game (trick-taking, poker, rummy, canasta, cribbage,
                slap, spit, spoons… see docs/ADDING_A_GAME.md), configured by game.json
    lib/        betting (side pots), pokerEval, trickTaking, passing, melds, cribbageScore, teams, realtime, canastaCards,
                duplicate (boards, IMPs, matchpoints), par
    events/     tournaments, pure: formats (Swiss, round robin, knockout, duplicate, multi-table poker), standings, views
    bots/       search: Monte Carlo sampling bots any family can use
  games/        one folder per game: game.json (+ optional rules.ts escape hatch); index.ts
                is the registry, picker sections, search and How to play
  net/          host (authoritative), client, protocol; transports (relay, public WebRTC
                networks, local, multi); host/ (the host's parts, and twin: duplicate bridge's other table),
                director + director/ and eventLink (tournaments), solver + pars (double-dummy par),
                backup (host handoff), night (game-night tally),
                cast and tvPair (TV), reports (anonymous error reports), brain + botWorker
                (bots think off the main thread), gameRecord + exports/ (CSV, PBN, Open Hand History)
  ui/           Svelte 5 screens and components, motion, sound, looks
  event.svelte.ts  the app's side of tournaments (loaded only when one is in use)
  app.svelte.ts app state and routing
relay/          Cloudflare Worker + Durable Objects: the connection relay and error reports
schemas/        JSON schema for game.json
tests/          Vitest suites       e2e/   Playwright browser tests and the screen audit
tools/          Python checks of our records with endplay (bridge) and PokerKit (poker); dds/ builds the solver
docs/           adding a game, Chromecast, tournament scale (SCALE.md)
```

Adding a game is usually a single JSON file. See **[docs/ADDING_A_GAME.md](docs/ADDING_A_GAME.md)**.

## Roadmap

1. ✅ Engine, Free Table, multiplayer, lobby, poker & trick-taking families, avatars
2. ✅ Rummy family (Gin), ✅ Cribbage, ✅ Euchre, ✅ 500, ✅ Contract Bridge
3. Polish: ✅ sounds, ✅ card backs and cloths (next: a back from your own photo), ✅ offline install (PWA), offline QR pairing
4. ✅ Remote play through the relay, ✅ host handoff, ✅ tournaments; next: leaderboards

## License

Copyright © 2026 Jack Hale.

Lamplight is free software: you can redistribute it and/or modify it under the terms of the
**GNU Affero General Public License, version 3** ([LICENSE](LICENSE)). In short: use it, change it
and share it, but if you distribute a modified version or run one as a service, you must make your
source code available under the same license.

The name "Lamplight", its logo and icon, and lamplight.cards are trademarks and aren't covered by the
license: forks need their own name and icon. See [TRADEMARKS.md](TRADEMARKS.md).

(Versions published before this change were released under the MIT license.)

The Hard bridge bots use DDS, Bo Haglund and Soren Hein's double-dummy solver
([github.com/dds-bridge/dds](https://github.com/dds-bridge/dds)), built to WebAssembly
(`src/engine/bots/dds/ddsWasm.js`, by `tools/dds/build.sh`) under the Apache License 2.0
([tools/dds/LICENSE](tools/dds/LICENSE)).
