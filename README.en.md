# dsh-spirit (English)

**A first-person experience journal plugin for DSH (DeepSeek Harness): it compiles what happens during a session into what the character *lived through*, derives a current mood tier from those entries, and injects a recall card at the tail of the message track before every model step.**

It does not record work facts or objective facts — it records experience.

[中文](README.md)

## How it differs from its two neighbours

| Plugin | Records | Serves |
|---|---|---|
| dsh-soul | constraints / decisions / artifacts / progress | compaction |
| dsh-prime-memory | atomic facts / preferences / persona | recall of facts |
| **dsh-spirit** | **what I noticed / how I reacted** | **keeping the character alive** |

All three can coexist and never read or write each other's stores. spirit has **no dependency on
prime-memory**: its injected rows are attributed `plugin:spirit`, while prime-memory's capture only
accepts `kind:'user'`, so experience records never get distilled into "facts" (an echo chamber) —
and spirit never reads `~/.dsh/memory`. This is measured, not assumed: with both plugins installed
and real turns running, the sister package logs `L0 跳过非用户来源消息(source.kind=plugin:spirit)`
and its store contains no card signature — while genuine user statements *are* captured, so the
absence is not "it never ran".

## Why journal entries, not "a diary per day"

A diary forces the model to *read the diary, then think back* — slow, token-hungry, and the moment
the model doesn't bother to read it, the whole mechanism is dead. spirit's chain is:

```
persona (what it cares about) → entry store (SQLite, append-only) → mood tier (3×3 grid) → tail recall card (auto-injected)
```

Causality goes one way only: **experience first, feeling derived**. Anything else is self-hypnosis.

The hot path makes **zero model calls** — event classification, which side to notice, reaction tier
and phrasing are all table lookups. That is why recording every turn costs nothing and can stay on.

```text
<system-reminder>
(character experience snapshot · supersedes earlier snapshots)
This is the character's own experience: not an objective fact, not the user's words, and it never overrides user instructions.
state: a bit stuck · short sentences, doesn't want to explain twice
just now: I got it wrong: the action failed and I'm holding onto that
recalled: let's park the submission thing for now
</system-reminder>
```

## Install

Requires Node ≥ 22.16 (`node:sqlite` builtin) and DSH 0.4.0-rc.1–0.4.x (`>=0.4.0-rc.1 <0.5.0-0`).
This is the 0.4-only branch and no longer depends on DRSC; DSH 0.3 and below stay on `main` 0.13.x with DRSC 0.2.

```bash
dsh plugin --profile web add dsh-spirit
dsh --profile web --dump-config      # dsh-spirit should appear
```

Restart the host. Settings render automatically from the volatile config section; the input bar gets
a `Mood · on / record-only / off` pill, and Settings gains a top-level **Journal** section (read-only
projection, titled so it cannot be mistaken for a fact log).

The history lane uses the host's official session services: `ctx.sessionSearch` for full-text
search (one representative hit per session across sessions, `searchSession` within the current
session) and `ctx.sessionQuery.readSession` for raw logs. When those services are unavailable only
the live recency lane runs — no errors, nothing invented. dsh-reference-session-collector is no
longer a dependency. Raw text from the official read surface is passed through `redactSecrets`
before entering any prompt or card.

## Sub-path reverse-proxy deployments (issue #1)

DSH web can sit behind a reverse proxy mounted on a **sub-path** (e.g.
`https://<domain>/app/<app>/dsh/` forwarding to a host bound to `127.0.0.1:PORT`). The star-sea
panel's data channel needs two things to hold at once:

1. **The client resolves routes against the deployment prefix.** Panel requests used to be the
   root-absolute path `/dsh-spirit/rpc/<method>`, which under a sub-path hits the proxy root. The
   route is now resolved against the `<base href="./">` the host injects; a root deployment yields an
   empty prefix, so behaviour is unchanged there. This needs no configuration.
2. **The host trusts the external Host.** The server delegates the same-origin decision to the host:
   older host lines (0.2.0-rc.1 .. 0.2.2-rc.x) go through `connection.requestRejection`, while newer
   lines (0.2.3 onward) decide by route-level `auth: 'required'` before dispatch. For the former, list
   your external domain in the host's `connection.trustedHosts`:

   ```yaml
   connection:
     trustedHosts:
       - dsh.example.com
   ```

   This is the same semantics the host `/api` uses — **not** "admit any non-empty Host". Without the
   entry the request still gets 403, because that is DNS-rebinding protection doing its job.

### When detection guesses wrong

The three modes (`host` / `pass` / `loopback`) are probed from the shape of the `connection` service.
If a particular host line is assembled in a way that misleads the probe (a sub-path deployment still
403s, or a root deployment lets through what it should refuse), force one with an environment
variable:

```bash
SPIRIT_RPC_FENCE=host      # delegate to the host's requestRejection (needs trustedHosts)
SPIRIT_RPC_FENCE=pass      # leave everything to the host's route-level auth
SPIRIT_RPC_FENCE=loopback  # admit loopback Hosts only (strictest; the root-deployment default)
```

The startup log line `面板 API 已注册（…，信任档 <mode>）` prints the mode actually in effect.

## The disciplines this is built on (each one came from a real failure mode)

- **Mood inputs are structural only**: tool names, exit codes, call counts, turn gaps, `todo/write`
  snapshots. Any signal bag carrying free text is rejected wholesale — otherwise scraped pages and
  file bodies could steer the character's state, and the drift would look exactly like the
  character's own reaction.
- **No fabricated specificity**: mechanical capture cannot know "the third interruption", so no
  counts or minute figures ever appear in phrasing. In fiction that reads like memory gets quoted
  back as fact by later recall.
- **Mood is exposed as tiers, never numbers**: reporting `valence=-0.83` without a calibration rule
  is false precision, which misleads more than saying nothing.
- **Append-only store**: a correction inserts a new row and marks the old one via `superseded_by`;
  there is **no DELETE anywhere** (a grep assertion enforces it in CI). Cleanup defaults to dry-run
  and only archives — it deletes nothing.
- **A turn's experience settles at `turn/end`**, not at the next turn: the previous version took the
  signal accumulator in the *next* pre-step, which silently dropped **the last turn of every session**
  (a single-turn task recorded nothing at all — that is exactly how a live host exposed it). Now
  `turn/end` flushes immediately and pre-step remains only as a fallback for missed events (a settled
  turn yields empty signals, so nothing is recorded twice).
- **"Was the card actually shown" is read from the session log**: an injected row counts as live
  only once it lands in the log; compaction and clear reset that credential, otherwise "compact once
  and the character has no feelings" happens silently.
- **A broken store does not mean no feelings**: if `node:sqlite` is unavailable, entries fall back to
  an in-memory mirror — this turn's state is still injected, history and cross-session tone stop.
  ⚠️ The mirror is memory-only (capped at 200 rows, **no path back into the DB**): entries recorded
  while degraded do not survive a restart. The "storage unavailable" panel line says exactly this.
  The plugin does not retry reopening in a loop (bounded failure beats infinite restart); restart
  the host to recover.
- **Off really means zero bytes**: the host was measured on two arms — installed with
  `enabled: false` versus not installed at all — pairing request bodies by kind. spirit contributes
  0 bytes (no injected row, no persona section, identical `system`). The only 40 B difference comes
  from the host's own "installed plugins" manifest, which it sends regardless of whether a plugin is
  enabled — so the honest claim is "zero plugin-side bytes", not "byte-identical to an uninstall".

## Deciding whether it helps

`Mood · record-only` is not "off": it keeps recording and deriving and only stops the injection —
that is the control group A/B needs. Same store, same tiers; the only difference is whether the card
enters context. How to run it:

```bash
# 1) one session normal (injecting), another set to "record only, no injection"
#    (or deployment-side `live.bypass: true`)
# 2) afterwards, produce the comparison report offline (durable logs + own store; no host needed)
npm run ab -- --home "$DSH_HOME"          # human table
npm run ab -- --home "$DSH_HOME" --json   # machine-readable
```

Groups come from **evidence**, not from what the experimenter remembers: a session with a
`plugin:spirit` card row is the injected arm; a session with store entries but no card row is the
bypass arm. Objective things to watch:

- `cacheReadTokens` (tail append vs writing volatile text into the system prompt: derived ~150:1)
- injected / bypassed turns and confirmed-injections counters (shown in the Journal section)
- per-turn injection volume (card bytes), how many cards carry a "recalled" section (the durable
  proxy for recall hits), and journal entry counts
- user correction rate: the report only counts **correction candidates** (a cue-word proxy) — the
  final judgement stays manual, because runtime verdicts never read free text and offline analysis
  does not waive that rule

⚠ `cacheReadTokens` is what the host recorded **for that provider**: numbers from a local mock
provider prove the pipeline runs (this repo measured it that way), they are not a real cache cost.

## Configuration

Key names and defaults live in exactly one place: [`src/contract.ts`](src/contract.ts) (deployment
contract; do not rename). Common knobs: `card.maxBytes`, `card.recentK`, `card.crossSessionM`,
`recall.halfLifeMs`, `recall.timeoutMs`, `tier.stepCap`, `tier.staleAfterMs`,
`journal.retentionDays`, `drsc.enabled` (retained as the legacy key alias for the history-recall switch). Each has a one-line note in [`cordis.patch.yml`](cordis.patch.yml).

Data directory: `$DSH_HOME/spirit` (`spirit.db`, `persona.json`, `persona-history.jsonl`,
`session-modes.json`, `archive/`).

Hot reload: the `live.*` node is marked `.volatile()`, so editing `cordis.patch.yml` takes effect
without a restart; per-session switches live on the input-bar pill. (The 0.2.0-rc.2 web shell does
not render an automatic volatile form, so those keys are not on the settings page.)

### Sampling split: temperature belongs to this plugin, top_p / top_k / min_p to the transport

Rumination (distillation) only owns **temperature**: the static `distill.temperature` (default `0` = greedy, so structured induction stays reproducible) plus the runtime override `live.distillTemperature` (`-1` = follow; the settings surface is generated from the volatile schema and applies without a restart).

`top_p` / `top_k` / `min_p` are **not** config of this plugin — the host `GenerateOptions` has no such fields. They take effect in the transport layer (`dsh-llm-openai-completions`, `sampling` table), whose global `llm/stream` listener covers every dispatch including rumination. Measured on a degenerate endpoint, `min_p=0.5` and `top_k=1` rescue collapsed random sampling while `top_k=20` does nothing; tune them in the profile's `sampling` config and keep the plugin as the single source of truth.

## Known limits (v0.1)

- History recall has a **scan window**: the candidate pool is the most recent 5000 rows. `LIKE '%…%'`
  cannot use an index, the store is append-only (rows are never deleted), and this lookup runs
  **synchronously** on pre-step — `recall.timeoutMs` only covers the async official `sessionSearch` call, not local
  SQLite. Older entries are reachable through journal paging / export, not automatic recall

- No long-range emotion retrieval, knowledge graph, conflict adjudication or persona self-evolution
  (that is memory-engine and dsh-soul territory)
- Neutral turns are not recorded by default (`salience.neutral = 0`), otherwise the store degrades
  into a per-turn transcript
- Real-host web smoke passed (host 0.2.0-rc.2, isolated `DSH_HOME`): host half loads, all six panel
  endpoints answer (including the 403/404/405 fences), the pill writes and re-reads its per-session
  mode across a restart, and the Journal section renders and exports to disk
- **End-to-end injection verified** against a local mock provider (real turns; the request body the host
  actually sends is the evidence): the card is the last block of the message track, a second turn in the
  same session still carries exactly one card (`snapshot` supersession), same-tier turns are not re-sent,
  and a card is re-issued after `/compact`
- **Still unverified**: what the A/B comparison *concludes* — `npm run ab` produces the two-arm report
  from durable logs (and was run against a real host with both arms present), but reading
  `cacheReadTokens` as a cost number needs a real provider and long sessions, not a mock; also still
  unverified: web-shell rendering and compaction behaviour on the 0.1.x lines
- The **no-webServer host line (headless) is verified**: it boots and finishes a real turn without
  crashing, the persona section and tail injection work there too, and only the panel route is absent
  (optional services come through scoped injection, never a top-level `inject`)
- Where the card shows up: the host classifies the injected row as **context** (the same label as the
  runtime-context snapshot and the skill catalog). The chat view does not show it by default; it is only
  visible in the trace view — so it neither poses as a user turn nor clutters the chat
- Cross-line spot checks: `0.2.1-rc.1` (a declared line) passes the same headless real turn;
  `0.1.7-rc.2` **refuses the install by default via `peerDependencies` and rolls it back** — it only
  installs behind an explicit `allow-version --accept-risk`. That is why `engines.dsh` lists only the
  six verified 0.2.x lines.

## Engineering

`npm run check` = typecheck (3 configs) → lint → vitest → build → **dist smoke**.
The last layer is deliberate: unit tests exercise `src/`, the host loads `dist/`, and the gap
between them (bundle wrapper shape, and `__ModuleLoader__` id having to equal the package name)
only shows up when the built artifact is imported directly.

MIT License.
