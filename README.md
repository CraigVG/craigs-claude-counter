# Craig's Claude Counter

**One calm, glanceable view of your Claude Code usage limits across every account you have.**

Run more than one Claude subscription — or just want to know how close you are to your 5‑hour and weekly limits before you hit the wall? This watches them all and tells you the one thing that matters: *is anything about to run out, and when does it reset?*

![Craig's Claude Counter — a clean status board of Claude usage across accounts](docs/screenshot.png)

It's deliberately quiet: the board stays neutral until an account nears a limit, so the one that's actually maxed is the only red thing on screen. There are three ways to look at it — a built‑in **web dashboard**, a **native macOS app**, and a **desktop widget** — all reading one small local engine.

> Not affiliated with Anthropic. It only ever reads *your own* usage, via the public Claude Code OAuth client (the same one the official CLI uses). Requires **macOS** (tokens live in the Keychain) and **Node 18+**.

## Get started

### 1. Start the engine (this is all you need)

```bash
git clone https://github.com/CraigVG/craigs-claude-counter.git
cd craigs-claude-counter
npm start          # zero dependencies — pure Node
```

It prints a local URL (`http://127.0.0.1:4319`) plus your Tailscale IP. Open it, click **+ Add account**, sign into each account once (paste back the code Claude shows you). That's it — tokens are stored in your Keychain and stay logged in.

- **Keep it running** at login: `./scripts/install-service.sh` (a macOS LaunchAgent; remove with `./scripts/uninstall-service.sh`). Since v1.8.0 the agent runs unthrottled; rerun the script once after updating an older install.
- **Check from your phone/iPad** over [Tailscale](https://tailscale.com): use the `…ts.net:4319` URL it prints, or `tailscale serve --bg 4319` for HTTPS.
- **Just looking?** `http://127.0.0.1:4319/?demo=1` previews it with fake data — no sign‑in.

### 2. Add the native macOS app + desktop widget (optional)

```bash
brew install --cask CraigVG/tap/craigs-claude-counter
# first time only, if Homebrew asks: brew trust craigvg/tap
```

(Or grab the notarized `.dmg` from [Releases](https://github.com/CraigVG/craigs-claude-counter/releases/latest).) Launch it, then add the widget: right‑click the desktop → **Edit Widgets** → search **Claude Counter** (small / medium / large).

The app and widget are the same Status Board rendered natively in SwiftUI; they read the engine from step 1, so keep it running for live data.

## What it shows, per account

- **Session (5h)** and **Weekly** utilization — percentages with live reset countdowns; an unused week shows the date it resets
- **Per‑model weekly sub‑limits** (Fable today; Opus / Sonnet before) and **overage** spend, when active
- Auto‑detected plan tier (Max 20× / Max 5× / Pro)
- A top summary — how many accounts need attention and the single most‑pressing fact. The board lists the most available account first and the most constrained last
- **Sortable columns** (web and macOS app) — click a header to sort by account, plan, session, weekly, weekly reset (**Resets**, next to Weekly), model weekly or overage. Usage columns sort lowest first (most room on top), plan and overage largest first, weekly reset soonest first; click again to reverse, a third time to return to the headroom order. Accounts with no data for that column stay at the bottom. The choice is remembered
- A **fleet bar** (web, macOS app and widget since v1.3.0) — every account folded into one capacity‑weighted number (see below), split into what is free now, what comes back within the next 5 hours, and what stays locked until a weekly reset, plus a schedule of the next resets and a weekly burn‑rate check
- **Codex** (web and macOS app) — if the [Codex CLI](https://github.com/openai/codex) is installed and signed in (a standalone install, or the copy inside ChatGPT.app), each ChatGPT account is one board row in an "Other tools" strip under the fleet bar: email, plan, the weekly window, a 5‑hour window when Codex reports one, and the credits balance. The engine reads every Codex home (`~/.codex`, plus each `~/.codex-*` that has a sign-in) and folds homes signed in to the same account into one row; hover the row's name for its homes. Click it for the same usage-over-time chart as an account. The engine reads it through `codex app-server`, so the ChatGPT login stays inside Codex; it is served as `codex` in `/api/usage`, apart from `accounts`, so tools that read the Claude seats are unaffected
- **Gemini** (web and macOS app) — if the Antigravity CLI (`agy`) is installed and signed in, Gemini is a second row in the same strip, with the 5‑hour and weekly windows. Turn it off with `CLAUDE_USAGE_GEMINI=0`. The engine runs `agy -p /usage`, which agy answers itself without a model turn; it is served as `gemini` in `/api/usage`
- **Codex and Gemini are not in the fleet bar.** The fleet bar, the fleet charts and the "use it or lose it" lists count the Claude accounts only, because the Claude Code agents that draw on the fleet cannot use Codex or Gemini. Their usage is still logged, and each has its own chart
- **Usage over time** (web and macOS app) — click an account to open a chart of its weekly, session and per‑model weekly usage for the last 24 hours, 7, 30 or 90 days, drawn from the engine's history log. Hover for exact values at any time; gaps mean the engine was off or the account was unavailable. Tiles above the chart give the weekly average and peak, session peak, time at the limit, weekly resets and overage spent in that range
- **Fleet capacity over time** (web and macOS app) — click the fleet bar (or **Over time ›**) for the fleet bar's numbers at every logged poll: used capacity split into *locked until a weekly reset* and *back within 5h*, how many accounts were blocked, and weekly burn against sustainable pace, for 24 hours, 7, 30 or 90 days. Tiles give the average and peak fleet usage, lowest free capacity, time with any account blocked, the most accounts blocked at once and average burn. It is the same math as the live fleet bar, replayed from the history log
- **Banked resets, by kind** — since November 2026 Anthropic grants two kinds: a reset of the whole week, and a reset of the Fable limit only (which also gives back Fable's share of the week). The board shows them apart, e.g. **↺ 2 resets · 3 Fable**; the tooltip lists each grant. Hover the Fable figure to see Fable's slice of the week (it may use up to 50% of the week; its usage counts in the weekly limit too).
- **Weekly capacity that expired unused** (in the fleet view) — a fourth panel marks every weekly reset with how much of that week went unused, as a share of the fleet's weekly capacity (per day on 30/90 days), and an **Expired unused** tile totals it for the range. Below the chart, **Use it or lose it** lists the accounts that reset in the next 48 hours with capacity left (the place to send work now), and **Expired unused in this range** ranks accounts by how much of their weeks went to waste, in Max 20x-week equivalents. A reset is the weekly reset time moving forward a week; the reading just before it is the week's final usage. Banked-reset refills do not move the reset time, so they never count as a reset
- **Compact mode** — one line per account so many accounts fit without scrolling. Auto‑enabled when the normal rows would overflow the window; pin it either way with the **Compact** button (⌘⇧K in the app). `?demo=many` previews it with 12 fake accounts.

## The fleet bar (how "total usage" is computed)

Percentages from different plans are not comparable, and within one account the 5‑hour and weekly windows are not additive. The fleet bar deals with both:

- **Each account is weighted by its plan's weekly capacity**, because the bar answers "how much work can the fleet do this week". The 5x / 20x multipliers describe the 5‑hour session bucket; the weekly buckets are closer together — a Max 20x week is about 2× a Max 5x week, and a Max 5x week about 3.5× a Pro week — so the weights are Max 20x = 7, Max 5x = 3.5, Pro = 1. On 2026-10-30 Anthropic renamed Max 20x to **Ultra** and Max 5x to **Max**, with the same weekly limits; the plan label comes from the profile's `plan_display_name`, and Ultra is weighted 7 like Max 20x. Verified Ultra accounts have no 5‑hour session limit: the API then reports no session window, the engine serves `session: null` with `sessionLimit: false`, and the board shows **no 5h limit**. Team seats are labelled `Team 5x` (the profile reports organization type `claude_team` with the limiter's own bucket class, `default_claude_max_5x`) and weighted like that class. Session limits do not change an account's share; they act as throttles that take it out of rotation until the session resets. An unknown plan is weighted as the 5x class and flagged.

  The 2× figure is Craig's observation. A cross‑check from the history log agrees it is nowhere near 4×: within one window, session‑percent burned divided by weekly‑percent burned equals the weekly bucket over the session bucket, and that ratio is about 4.7 on the Max 20x accounts versus about 7.9 on the Team 5x seats. If the session buckets really are 4× apart, that puts the 20x weekly at roughly 2.3× the 5x weekly. The engine re‑reads each account's plan from the profile endpoint once a day, so a plan change shows up without a re‑login.
- **An account's effective usage is its binding window** — `max(session, weekly)`, because that is the one that blocks it. A per‑model weekly limit caps only work on that model, so it counts only for the models the fleet runs on (`FLEET_MODELS` in `src/fleet.mjs`, currently Opus). The fleet runs on Opus 5.5, so Fable's scoped weekly limit is shown per account but does not count toward the fleet. Fleet usage is the weighted mean of effective usage; "free now" is the weighted headroom.
- **Time is folded in through resets.** Both windows drop to zero at their reset time, so each account contributes at most two relief events. Played in time order they say exactly how much fleet capacity each reset gives back (after the earlier reset the account is still bound by the later window). Used capacity is then split into **back within 5h** (hatched) and **locked until a weekly reset** (solid). The `Next` line lists the soonest events and when every weekly window will have rolled over.
- **Weekly burn vs. pace** compares each weekly window's usage with the share of that window already elapsed (87% used with 29% of the week gone is 3× pace). The tick on the bar marks where fleet usage would sit if it were exactly on pace, and accounts projected to run out before their reset at the current rate are counted.

The same numbers are in `GET /api/usage` under `fleet` and at the top of `claude-usage`; the logic lives in `src/fleet.mjs` and is served to the page as `/fleet.mjs` so both use identical code.

## How it works (and why it's safe)

Reads the same endpoint the `claude` CLI's `/usage` uses (`GET /api/oauth/usage`) with each account's OAuth token.

- **Tokens live only in the macOS Keychain** — never on disk in plaintext, never logged, never committed.
- **Single‑flight refresh** — a rotating refresh token is never spent twice (which would trip Anthropic's reuse‑detection), and a background keep‑alive refreshes tokens before they lapse, so accounts stay logged in for months.
- **Tailnet‑private, never public** — binds to your Tailscale IP and `127.0.0.1`, never `0.0.0.0`. Don't put it behind a public URL: the stored tokens grant access to each subscription.
- Only `api.anthropic.com`, `claude.ai`, and `platform.claude.com` are ever contacted.

## Configuration

All optional (sensible defaults; nothing required):

| Variable | Default | What it does |
|---|---|---|
| `CLAUDE_USAGE_PORT` | `4319` | Port to listen on |
| `CLAUDE_USAGE_BIND` | auto (Tailscale IP, else `127.0.0.1`) | Bind host |
| `CLAUDE_USAGE_CACHE_MS` | `180000` | Min interval between upstream fetches per account (each value lives a random 75–125% of it). The usage endpoint's rate limit covers every account on a machine and is shared with the Claude Code CLI, so keep this well above a minute |
| `CLAUDE_USAGE_CONCURRENCY` | `3` | Most upstream usage calls in flight at once |
| `CLAUDE_USAGE_CODEX` | on | `0` hides Codex (no `codex app-server` calls) |
| `CLAUDE_USAGE_CODEX_WEIGHT` | plan default (Pro 7, Plus 1) | How much a Codex week counts in the fleet bar, in Claude Pro weeks |
| `CLAUDE_USAGE_CODEX_BIN` | auto | Which Codex CLI to run |
| `CLAUDE_USAGE_CODEX_HOMES` | auto (`~/.codex` + each signed-in `~/.codex-*`) | Comma-separated Codex homes to read, one login each; `CODEX_HOME` alone reads just that home |
| `CLAUDE_USAGE_COOLDOWN_MS` | `120000` | Wait after a 429 before calling that account again; doubles on each further 429, up to 15 min |
| `CLAUDE_USAGE_WARN` / `_CRIT` | `70` / `90` | Severity thresholds (%) |
| `CLAUDE_USAGE_HISTORY_MS` | `300000` (5 min) | How often the engine logs every account's limits to the history (`0` disables) |
| `CLAUDE_USAGE_HISTORY_DIR` | `<repo>/history` | Where the history JSONL files live |
| `CLAUDE_USAGE_HISTORY_DAYS` | `90` | Days of history to keep before day files are pruned |

## Usage history (for agents and trend questions)

The engine polls every account on its own timer (default every 5 minutes, dashboard open or not) and appends one record per account to `history/usage-YYYY-MM-DD.jsonl` (UTC day files, 90 days kept). Only labels, tiers, percentages, reset times and overage dollars are logged, never tokens.

On startup the engine also reads the newest record per account (up to 24 hours old) back into its cache, so a restart shows last‑known numbers tagged **cached** while the first burst of upstream calls rides out the usage endpoint's rate limit, instead of leaving accounts blank for a couple of minutes. The first live fetch replaces the seed.

One record looks like:

```json
{"ts":"2026-09-08T18:40:00.000Z","account":"acct_…","label":"craig@drillerdb.com","tier":"Max 20x",
 "session":{"pct":0,"resetsAt":null},"weekly":{"pct":100,"resetsAt":"2026-09-11T05:00:00Z"},
 "models":[{"name":"Fable","pct":48,"resetsAt":"2026-09-11T05:00:00Z"}],
 "overage":{"usedUsd":600.92,"limitUsd":615,"pct":98},"stale":false,"error":null}
```

Read it back from the running engine:

| Call | What you get |
|---|---|
| `GET /api/history?since=7d` | Raw records, oldest first. Filters: `account=<id or label substring>`, `since`/`until` (`24h`, `7d`, ISO time), `step=1h` (one sample per account per hour), `limit=N` (most recent N, default 5000, `0` for all), `format=json\|jsonl\|csv` |
| `GET /api/history/fleet?since=7d&step=15m` | The fleet bar replayed at every poll: `points` (used / locked / back-within-5h / free %, accounts blocked, total, capacity, pace ratio) thinned to one per `step`; `resets` (every weekly reset in the window: account, time, used / unused %, `units` of weekly capacity unused, `fleetPct`, `approx`); and a `summary` over every poll (avg and peak used, lowest free, time any account was blocked, peak blocked, avg pace, `resets`, `expiredUnusedPct`, `expiredUnusedUnits`) |
| `GET /api/history/summary?since=7d` | Per account: samples, first/last, session and weekly `latest/min/max/avg`, weekly reset count, per-model stats, overage delta and `spentUsd` (spend added, ignoring billing-cycle resets) in the window, samples at limit / warning / stale / errored |
| `bin/claude-usage history --since 7d` | The summary as a terminal table with sparklines (`--account x`, `--json`, `--raw --step 1h` for JSONL) |

Or read the files directly, for example `jq 'select(.label=="info team") | [.ts,.weekly.pct]' history/usage-2026-09-08.jsonl`. Weekly percentages drop to zero at each reset, so read a weekly trend alongside the reset count.

## Development

```bash
npm test          # node --test — unit + integration, zero deps
```

```
src/    Node engine (config, credstore, oauth, usage, server)
web/    the built-in browser dashboard (one self-contained index.html)
macos/  native SwiftUI app + WidgetKit widget
bin/    claude-usage — a CLI table from the running engine
```

Build the macOS app from source (needs `xcodegen` and an Apple Developer Team):

```bash
cd macos
cp Signing.xcconfig.example Signing.xcconfig    # set DEVELOPMENT_TEAM
xcodegen generate
xcodebuild -scheme CraigsClaudeCounter -configuration Debug \
  -derivedDataPath build -allowProvisioningUpdates build
```

`scripts/release-macos.sh` builds the release: the app is signed with a Developer ID, notarized and stapled, then packaged in a DMG that is signed, notarized and stapled too. It picks the Developer ID from the keychain when there is only one (or set `DEVID_IDENTITY`) and notarizes with an App Store Connect API key (`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, or a `NOTARY_ENV` file that exports them) or a `NOTARY_PROFILE` keychain profile. It prints the DMG's SHA‑256 for the Homebrew cask.

## License

[MIT](LICENSE) © Craig Vander Galien
