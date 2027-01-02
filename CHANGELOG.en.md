# Changelog

All notable changes to this project are documented here. Versioning is semantic.

## 0.13.141 (2027-01-02)

> Version note: `0.14.0` is taken by the separate `dsh-0.4` line, so this line advances to `0.13.141`; it contains no changes from the `dsh-0.4` line.

**New `dsh.dataDirs` protocol v3 declaration**: the `dsh` object in `package.json` now carries machine-readable data-directory metadata so backup/migration/sync tools can discover Spirit data automatically.

- Area `dsh-spirit-data`: `root: "dshHome"`, `path: "spirit"` (default `$DSH_HOME/spirit`, matching `dshHomePath('spirit')` in `src/config.ts:414-415`); `resolve.fromSetting: "dataDir"` follows the `dataDir` setting with `allowOutsideHome: true`; `role: "config"`, `consistency: "sqlite-wal"` (`PRAGMA journal_mode = WAL`, `src/db/open.ts:75`).
- Static metadata only: no new runtime dependency; storage logic, config keys, tool contracts and exports are unchanged.
- Verified: `npx dsh-data-dirs@latest validate package.json --json` → `ok: true, protocolVersion: 3, areas: 1`, 0 error / 0 warning; `npm run typecheck` passed; `npx vitest run --maxWorkers=2` 118 files / 1134 tests passed; `npm run lint`, `npm run build`, `npm run smoke` and `node scripts/check-bdd-anchors.mjs` (4 passed) passed.

## 0.13.140 (2027-01-02)

**Stable release**: same build as `0.13.140-rc.1`, promoted after rc verification.

### Fixed

- **spirit #4 (continued): 0.13.137 only sliced the digest-calculation loops; the read paths and planning stages were still monolithic.** Reporter retest on 0.13.138: readL1 144.4ms, loadL1Entities 65.2ms, knowledgeRead 46.7ms, distillPlan 43.9ms, knowledgeLinks 27.9ms, entityLinks 21.5ms — each a single synchronous segment over the 12ms budget. This release routes those stages through the slicer as well (SQLite writes stay single synchronous transactions).
  - **Paged reads**: `src/prime/l1-source.ts` adds `iterSearchL1RecordsPages` (`StatementSync.iterate()`, same SQL / ORDER BY, yields a page per pageSize rows) and `iterL1EntitiesPages` (`l1EntityPages` sync generator core; `loadL1Entities` drains it batch-wise); `src/prime/session-digest.ts` adds `iterSessionDigestRowsPages` (same semantics as `loadSessionDigestRows`). runOnce in `src/prime/align-digest.ts` consumes the paged iterators and calls `slicer.checkpoint()` between pages.
  - **Sliced planning/linking**: `buildEntityLinks` / `linkKnowledgeRecords` in `src/prime/entity-align.ts` gain generator cores plus `buildEntityLinksSliced` / `linkKnowledgeRecordsSliced` (checkpoint per upstream entity / per row); `buildEntityLinks` reads the alias index once (no per-alias prepare) and `linkKnowledgeRecords` loads the alias index once per call (previously re-read per row). `src/prime/distill-digest.ts` extracts `planDigestSteps` and adds `planDigestsFromSummariesSliced` (milestone L1 rows read through the paged iterator). Sync function signatures are unchanged; `l1-ingest` and other callers stay as-is.
  - **Timings semantics**: `record()` measures the wall-clock duration of each synchronous work segment (closes the segment on every record, reopens the start after each await, keeps the max); test thresholds are now load-aware — an idle heartbeat baseline is sampled for 250ms before the run and the assertions use `max(50, idleMaxGap*2+20)` for stage timings and `max(100, idleMaxGap*2+20)` for the heartbeat.
  - **Tests**: `tests/align-digest-async.test.ts` gains three cases — paged reads equal batch reads in order and set (session rows / L1 records / entity hints), sliced entity links and knowledge refs equal the sync versions; a 400-row corpus with a tiny budget yields more times than there are rows; and a knowledge-only corpus (fully filtered out of session digests) still yields >100 times through read paging and knowledge-link slicing (about 12 boundary yields without slicing). Isolated 2000-row bench: yields=63, elapsed≈712ms, maxHeartbeatGap 14.0ms, per-stage ≤4.3ms (before: yields=303, elapsed≈4357ms, maxHeartbeatGap 50.8ms, readL1 31.8ms / sessionWrite 41.1ms). Full `vitest run` 1134/1134 pass (34.4ms/19.3ms under parallel load); `bdd:gen` refreshed 6 shadow mirrors; `check-bdd-anchors` passes.

## 0.13.138 (2026-12-25)

### Fixed

- **spirit #5: with host authentication enabled, prime-memory's `graph-preview` returned HTTP 401 and owner-profile sync was skipped wholesale.** Same root cause as DRSC #2 in 0.13.136: prime-memory's HTTP surface sits behind the host `/api` authentication, plugins have no host credentials, and the 401 arrives before prime-memory's own `apiFence`. `PrimeClient.post()` only spoke HTTP, so `OwnerSyncService` recorded 401 as "unreachable".
  - **Upstream data plane (dsh-prime-memory ≥0.37.0):** adds an in-process read-only facade `primeReadFacade()` (`PrimeReadFacade` whitelists four methods — `graphPreview` / `graphSearch` / `graphNodeGet` / `embeddingStateGet` — all reusing the same endpoint deps and `handleEndpoint`). It is published/cleaned up by an independent `ctx.effect` inside `registerMemoryRpc`, so it does not depend on `webServer` existing or route registration succeeding; cleanup only clears its own instance, and an old instance must not clear a newer one. See the dsh-prime-memory 0.37.0 changelog.
  - **spirit facade loader (new `src/prime/facade.ts`, BDD slice 123):** dynamically `import('dsh-prime-memory')` and read `primeReadFacade()`; only module absence (`ERR_MODULE_NOT_FOUND` / `MODULE_NOT_FOUND`) is negatively memoized; a present module without the export or a facade returning `undefined` is not memoized and is retried; other import errors are rethrown for the client to fall back to HTTP.
  - **PrimeClient facade-first (`src/prime/client.ts`):** the four read ops (`graph-preview` / `graph-search` / `graph-node-get` / `embedding-state-get`) try the facade first and use its return value directly as `value` without the HTTP envelope. A missing facade, a non-object result, or a throwing loader/facade method falls back to the existing HTTP path without leaking the exception. `PrimeClientError` gains `kind: 'unreachable' | 'http' | 'protocol'` and `status?`, with every existing message literal preserved byte-for-byte.
  - **401 log split (`src/prime/sync.ts`):** when `PrimeClientError.status === 401`, the log appends "宿主认证挡住 HTTP；升级 dsh-prime-memory 启用进程内门面"; `ok:true, updated:false, reason:'prime-absent'`, the old sync segment and probe-cache semantics are unchanged.
  - **Dependency declaration:** `package.json` adds optional peer `dsh-prime-memory` (`>=0.37.0 <0.5.0-0`, `peerDependenciesMeta.optional=true`).
  - **Assertions:** spirit `tests/prime-facade.test.ts` has seven cases (facade-first four ops without fetch, undefined/non-object fallback, loader/facade throw fallback, missing-module negative memoization plus undefined/no-export retry, default loader missing does not throw, error classification, 401 log split with old segment preserved); upstream `tests/read-facade.test.ts` has four cases (undefined before registration, four methods deep-equal `handleEndpoint`, undefined after dispose, still published without webServer or when route registration throws, old cleanup does not clear a new instance, no arbitrary invoke).

## 0.13.137 (2026-12-25)

### Fixed

- **spirit #4: synchronous procedural digest 25 s after startup / on the daily tick stalled the event loop for 7–16 s.** Root cause: `alignAndDigest()` ran fully synchronously; `buildSessionDigests()` and `summarizeSessionDigests()` linearly scanned every owner / known signature for each new signature and rebuilt both bigram sets on every comparison (O(n²) allocation at ≤2000 rows); the startup 25 s timer, 24 h daily timer, post-ruminate, history backfill and manual refresh could all invoke it concurrently with no single-flight guard.
  - **Data plane: incremental planners + exact-safe acceleration** (`src/prime/session-digest.ts`, `src/prime/distill-digest.ts`). `SessionDigestPlanner` takes a Map fast path for exact signatures; `FlowMatcher` caches each signature's bigram set and 16 bucket counts, skipping pairs that cannot reach the threshold using the length bound `(minLen-1)/(maxLen-1)<0.85` and the bucket-count upper bound, while still running the exact Jaccard check for candidates. `SessionSummaryPlanner` slices week/month deduplication line by line. `distill-digest.ts` exposes `planDigests` / `planDigestsFromSummaries` / `applyDigestPlan`; database writes remain a single synchronous transaction (no await inside `writeSessionDigestPlan`).
  - **Scheduling: async single-flight runner** (new `src/prime/align-digest.ts`). `createAlignDigestRunner` yields through `setImmediate` on a 12 ms budget inside row loops and at stage boundaries; triggers that arrive while a run is active collapse into one rerun that executes after it finishes; `dispose()` stops subsequent slices immediately and clears reruns; errors are caught internally and only warned. The startup 25 s timer, daily timer, post-ruminate completion, L1 backfill, manual refresh and teardown in `src/index.ts` now all go through the runner.
  - **Manual refresh contract:** `runDistillDigest` in `src/rpc.ts` accepts a Promise and is awaited; the `distill-digest-run` result shape is unchanged (failure degrades to `unavailable`, a Promise is never serialized as `{}`).
  - **Equivalence and measurements:** `tests/session-digest-plan.test.ts` compares the old and new session-digest rows field by field on a fixed corpus (exact duplicates, prefix ≥0.8, Jaccard ≥0.85, near-identical long lines, length <20, cross-session identical lines, missing session, knowledge-type filtering). `tests/align-digest-async.test.ts` covers single-flight / merged rerun, dispose, error isolation and a 2000-row benchmark: 59 yieldNow calls, ~668 ms total, 13.7 ms maximum 5 ms heartbeat gap and ≤8.1 ms per synchronous stage segment (the reporter's old synchronous path stalled for 7.4–16.6 s).
  - **Ladder:** the new `src/prime/align-digest.ts` owns BDD slice 122 (`bdd/prime/align-digest.feature`, 0.13.137).

## 0.13.136 (2026-12-19)

### Fixed

- **spirit #2: false DRSC probe failures on 401 and the disabled history lane.** Root cause: the collector's HTTP surface sits behind the host `/api`; when host authentication is enabled the plugin's request receives 401, the probe reports `warn`, and the history lane (the DRSC arm of recallHistory) is switched off — **the store is running, only the HTTP door is blocked by authentication**.
  - **Data plane: in-process facade first (`src/drsc/facade.ts` + `src/drsc/client.ts`).** `DrscClient` gains a `facadeLoader` option that by default dynamically `import('dsh-reference-session-collector')` and reads collector ≥0.2.5's `drsReadFacade()` (cached per process; a missing package is remembered as a negative result, while `drsReadFacade()===undefined` is not remembered and is retried next call). All five methods — `status` / `sessionTail` / `sessionAll` / `listSessions` / `search` — try the facade first; a missing facade, an `undefined` result or a throw falls back to the existing HTTP path without leaking the exception. HTTP and facade share one row-shape adapter (identical field mapping), and the facade's `sessionDetail` / `search` always pass `redact:true` (the plain arm would bypass the redaction chain).
  - **Probe: `status()` synthesized from the facade.** With a live facade `sessionCount=listSessions(0,1).total` and `segmentCount` / `schemaVersion` / `lastSyncOk` stay unknown (never treated as an error); `DrscProbe` returns `verdict=ok` and an unknown `lastSyncOk` does not produce `warn`. `probe.ts` / `history.ts` are unchanged.
  - **Copy: split 401 from unreachable (`client/src/copy.ts`, zh/en).** `drscHint.title` / `drscHint.seaShort` are neutralized to "history lane unavailable"; `drscHint.guide` explains that HTTP 401 means the reference session store is already running and the host `/api` authentication is blocking the old direct HTTP path — upgrading to 0.13.136, which uses the in-process facade, restores it without reinstall or restart. Only an unreachable store or a timeout should prompt checking the install (the copyable `dsh plugin add dsh-reference-session-collector` stays). The panel no longer labels every 401 as "reference session store not running".
  - **Dependency declaration:** `package.json` adds `dsh-reference-session-collector` (`>=0.2.5 <0.4.0-0`, `optional`) to `peerDependencies` and `peerDependenciesMeta`.
  - **Assertions:** `tests/drsc-facade.test.ts` has seven cases (facade-first five methods without fetch, `undefined` fallback, loader/facade throw fallback, redact passed through, HTTP↔facade row mapping field-equal, negative memoization with `undefined` retried, `DrscProbe` facade-live ⇒ `ok` with unknown `lastSyncOk` not warning); `tests/client-copy.test.ts` pins the zh/en 401 / already-running / unreachable / copyable-command literals. Existing `drsc-client` / `drsc-degrade` / `drsc` / `gates` / `client-copy` suites stay green.
  - **Ladder:** the new `src/drsc/facade.ts` owns BDD slice 121 (`bdd/drsc/facade.feature`, 0.13.136); `check-bdd-anchors` now checks new src files as a 1:1 set and requires them to be appended at the end (a new file must not shift published slices onto other versions).

## 0.13.135 (2026-12-14)

### Fixed

- **Panel RPC 404/403 behind a sub-path reverse proxy (issue #1)**: two independent root causes, fixed together.
  - **Client** (`client/src/rpc.ts`): `makeRpc()` fetched the root-absolute path `/dsh-spirit/rpc/...`. When the
    page is mounted under a proxy prefix such as `/app/<app>/dsh/`, the request escaped to the proxy root and the
    panel reported `HTTP 404`. The route is now resolved against `<base href>`: the host's `frontend-static`
    injects `<base href="./">` into every index, so under a sub-path it resolves to `/app/<app>/dsh/` while a root
    deployment resolves to `/` and yields an empty prefix — **byte-for-byte unchanged**. Added
    `spiritRouteBase` / `spiritRoute()`; a missing `document` is caught and yields the empty prefix so the module
    top level never throws.
  - **Server** (`src/rpc.ts`): `apiFence` only admitted loopback Hosts, so an external domain forwarded by the
    proxy was always 403. It now picks one of three trust modes by probing the host's capability: `host`
    (0.2.0-rc.1..0.2.2-rc.x — delegate to `connection.requestRejection`, the same Host-allowlist plus credential
    semantics the host `/api` uses), `pass` (0.2.3-alpha.2 onward — the host dropped `requestRejection` and decides
    by route-level `auth` before dispatch, so the plugin no longer self-checks), and `loopback` (no `connection` at
    all, keep the old `apiFence` as the last resort). Registration now always carries `auth: 'required'` (older
    hosts only `table.set` and never read or validate extra fields). `SPIRIT_RPC_FENCE=host|pass|loopback` forces a
    mode as an escape hatch.
  - **Security is not weakened**: the reporter's stopgap of "admit any non-empty Host" is deliberately not adopted —
    it removes DNS-rebinding protection. The `host` mode delegates to the host's own authority, and a throwing
    `requestRejection` falls back to the loopback check rather than opening up.
  - **Assertions**: `tests/client-route-base.test.ts` (4 cases: no base / `<base href="./">` / `/app/dsh/` / no
    `document`) plus `tests/rpc-fence-mode.test.ts` (10 cases: three-mode detection, env override and invalid-value
    fallback, `host` allow/deny/throw-degrade, `pass` skip, `loopback` semantics) plus `tests/rpc-http.test.ts`
    extended to 9 cases (real HTTP loopback with an external Host header covering `host` allow 200 / deny 403 /
    throw-degrade 403 / `pass` 200, and `auth: 'required'` on registration).
  - **Red-green proof**: stashing both source edits turns all 14 new cases red; restoring turns them green.
  - **Gates**: `npm run typecheck` clean on all three configs; `npm run lint` clean; `npm run test` green
    (106 files / 1038 cases); `npm run build` + `npm run smoke` pass; locale-guard ratchet unchanged.

## 0.13.10 (2026-12-04)

**Session exclusion gate: a fourth persistent excluded mode stops the session at the experience-capture source.**

- ModeEntry.excluded + isExcluded() in src/store/session-modes.ts; readers degrade defensively on old data (missing field means not excluded).
- src/rpc.ts session-mode endpoints pass excluded through; stats / contract / index snapshots carry the field so panel and wallet views stay in sync.
- src/spirit.ts observeEvent gains the exclusion gate: excluded sessions no longer accumulate experience events (no wasted memory); deps types extended accordingly.
- Fourth dropdown item for persistent exclusion: copy keys added in client/src/copy.ts, four-state pill (on / bypass / off / excluded) in client/src/pill.ts.
- Gates: typecheck clean, vitest green (994), isExcluded present in dist.

## 0.13.2 (2026-11-26)

**Settings-save fix + settings panel CSS brought in line with sister repos.**

- **Fixed settings not saving**: the desktop host hands the volatile ref a `.get()` but no `.update()`, so `settings-set` reported `no-volatile` ("host volatile write channel unavailable, restart to apply"). Added a `settings.mutate` fallback write leg (service obtained via `ctx.inject(['settings'])`, namespace located by "value carries a live section", whole `path:['live']` write with per-key read-back verification; reports failure honestly instead of falsely claiming success). Older hosts with `.update()` still take priority. `settings-get.hotUpdatable` now reflects the new channel.
- **Settings panel token CSS**: added `client/src/theme.ts` (real dsw tokens + light/dark themes + idempotent style injection) and `client/src/skin.ts` (light/dark/auto, preference in localStorage, not in config); the panel and its embedded LLM cost notice dropped all bare inline styles for token classes, plus a skin picker. Scope limited to the settings panel; pill/sea untouched.
- `tests/fade-legs.test.ts`: new cases for the fallback leg, read-back failure, dual-channel priority, and hotUpdatable; full 969 tests pass.
- All three version sources (package.json / dsh.plugin.json / SPIRIT_VERSION) aligned at 0.13.2.

## Unreleased

- **History recall gained a scan window (`LOCAL_SCAN_LIMIT` = 5000 rows)**: `LIKE '%…%'` cannot use
  an index and `LIMIT` truncates the output, not the scan — because the store is append-only and
  never deletes rows, the cost of one lookup grew with total row count. Worse, this lookup runs
  **synchronously** on `agent/pre-step`: `recall.timeoutMs` only covers the async DRSC call and does
  **not** protect local SQLite. It now takes the most recent N rows as a candidate pool and filters
  within it — bounded cost, and byte-for-byte equivalent when the table is smaller than the window
  (regression tests pin this). Cross-session tone anchoring uses the same window.
- **Degraded-mode wording completed**: the in-memory mirror is memory-only (capped at 200 rows, no
  path back into the DB) — entries recorded while degraded are **not recoverable after a restart**.
  Earlier text only said "history and cross-session stop", which reads like "you merely lose history".
- **Panel now shows the DRSC projected segment count**: `ok` + **0 segments** means "connected, but
  the projection DB has no content yet". Previously the panel said only "available", which made a
  silent-empty state look healthy. It is deliberately not raised to `warn` (that would produce a
  screenful of false alarms); the count is simply shown, and when the probe has no value nothing is
  shown (**unknown is not zero**).

## 0.1.0

First usable release: **a first-person experience entry store plus dual-lane instant recall**.

### Added

- **Experience entry store (the source of truth)**: `node:sqlite` (Node builtin, zero native deps);
  `experience` / `experience_cues` / `mood_state` / `meta`. Append-only — a correction inserts a new
  row and marks the old one via `superseded_by`; **there is no DELETE path anywhere** (a grep
  assertion holds the line in CI). Rows carry `lane` (`live` / `drsc`) and `source_ref` (traceable to
  a collector segment).
- **Persona as the record selector**: `salience` decides whether an event is worth recording at all
  (`0` means don't record — what a character *doesn't* write down is also characterisation),
  `focus` decides which side of the same event gets written (a failed tool call can land as
  "I got it wrong" or as "my tools are being difficult"), `voice` decides the phrasing. The persona
  section enters the system prompt via `systemPrompt.section` (order 20), cached by `revision`.
- **Derived mood tier**: entries → a 3×3 grid (valence × arousal), recency-weighted by half-life,
  with a **per-turn step cap** (no personality whiplash) and **stale → neutral** (a restart never
  treats three-day-old feelings as current). Externally only tier words and behavioural tendency are
  exposed — **no floating-point emotion values anywhere**.
- **Recall card injected at the tail**: `agent/pre-step` appends one `user/message` at the **end** of
  the returned array, attributed `source:{kind:'plugin:spirit', form:'snapshot'}` — `snapshot` is
  host-defined as "a later snapshot from the same producer supersedes an earlier one", so nothing
  rewrites history and no hand-rolled "previous row is void" sentence is needed. Four segments
  (state / just now / recalled / opening) are budgeted **line by line against the assembled bytes**,
  with a fixed drop order.
- **Dual-lane recall**: lane A recency (live hooks, zero lag, always on); lane B history (own older
  entries + DRSC search, under a timeout budget). The two lanes are **never rank-merged** — each owns
  its own segment, because "just happened" and "got reminded" mean different things.
- **Consumes DRSC instead of rebuilding delivered capability**: session enumeration, JSONL decoding,
  turn segmentation, CJK retrieval and surface reconciliation are not re-implemented. Only its `op`
  surface is called (`status` / `session` / `search`), always with `redact=1`; `session:null` is
  treated as empty rather than as an error; **its database file is never read**; when it is not
  installed the history lane is omitted entirely.
- **Observability**: an in-memory stats registry (injected / bypassed / off turns, card bytes,
  recall hits, confirmed injections) plus the prefix route `POST /dsh-spirit/rpc/<method>`
  (deliberately not `connection.rpc`, see below). The client half mounts exactly two seats: the
  input-bar pill (`on / record-only / off`) and a read-only top-level **Journal** section in Settings.
- **Bypass is orthogonal to off**: bypass keeps recording and deriving and only stops the
  injection — the only shape that can answer "is the immersion actually caused by this mechanism".
- **Cross-session tone**: the first turn of a new session reads the previous session's last few
  **own entries** (no DRSC query, and no reading of anyone else's store).
- **Gates**: `npm run check` = typecheck (3 configs) → lint → vitest → build → **dist smoke**;
  plus `npm run compat`, which double-checks every target host line against `engines.dsh`
  *and* `peerDependencies`.

### Key decisions (and why not the alternative)

- **No dependency on prime-memory or its store**: experience and objective fact are different
  semantic domains. Attributing rows `plugin:spirit` means prime-memory's L0 capture (which accepts
  only `kind:'user'`) cannot distil them into "facts" — decoupling goes both ways.
- **Mood inputs are structural only**: any signal bag carrying free text is rejected wholesale.
  Otherwise scraped pages and file bodies could steer the character's state, and the drift would look
  exactly like the character's own reaction.
- **No fabricated specificity**: an early design draft said "when you interrupted me for the third
  time" — mechanical capture cannot know "third", so writing it would be fiction that later recall
  quotes as fact.
- **The primary recall path is automatic injection, not a tool**: relying on the model to go look
  turns this into "read the diary, then think back" — the failure mode dsh-soul documents itself
  (when the model doesn't search, the mechanism might as well not exist).
- **Settings form left to the host**: volatile fields auto-generate it; the custom section is
  read-only, so there can never be two settings entry points for one plugin.
- **RPC avoids `connection.rpc`**: that prefix channel silently 405s at the webServer dispatch layer,
  and the `/api` interceptor slot is single-owner and gets grabbed. An own exact prefix route coexists.

### Fixed (the silently-broken kind)

- `live.bypass` (global bypass) and `live.cardEnabled` (card master switch) **were never read by the
  orchestrator** — the settings toggle was decorative
- the "card already sent" credential was not reset after compaction/clear ⇒ the `unchanged` gate
  blocked re-injection forever = **compact once and the character has no feelings**, silently
- `failedTools` was cleared every turn ⇒ cross-turn "same tool recovered" could never be detected
- `noteInjected` silently dropped registrations when no runtime existed ⇒ the first card's
  fingerprint never committed
- card budget used "one separator per line" estimates that do not match `join('\n')`, so the drop
  order diverged from the design
- entry and cue writes were not in one transaction (a crash mid-way left cue rows pointing at a
  nonexistent entry); 20k appends also went 92s → 35s
- detail phrasing printed `pathBases` verbatim ⇒ a caller passing full paths would leak directories
  into cards and the store (now normalised to basename)
- `ENOENT` was detected via `err.name` instead of `err.code`, reporting "missing file" as
  "unreadable" — a failure that does not exist
- migration direction checks had their two messages swapped

### Real-host defects (found on a live 0.2.0-rc.2 web install)

- **wrong route root**: `SPIRIT_RPC_ROUTE` built `/dsh-spiritrpc` while the browser half fetched
  `/dsh-spirit/rpc/…` ⇒ the panel only ever saw the host's 404. The root is now a single shared
  constant, with three gate assertions plus two dist-smoke checks behind it
- **wrong optional-service lookup**: `ctx.get('webServer')` returns undefined without a top-level
  inject declaration, and `internal/service` does not re-fire on a normal start ⇒ the route was never
  registered. The main path is now scoped injection, `ctx.inject(['webServer'], …)`
- **seat label frozen in the default language**: client apply runs before the host writes
  `<html lang>`, so a string label pinned the nav entry to English. Labels are thunks now
  (host contract: thunks follow the active locale)
- **journal and export hung off the in-memory registry**: after a host restart the registry is empty,
  so the section went blank and export said "no session to export" while every row sat in the store.
  Both now fall back to the newest session in the library, and the empty-state copy no longer
  contradicts the rows below it
- also closed the missing test cases for the "turn already cancelled" gate

### Real-host round two (headless line + a local mock provider)

- **the last turn of a session was never recorded**: recording happened in the *next* turn's
  pre-step, which reads the previous turn's accumulator. A headless task is exactly one turn, so
  the whole experience track wrote **nothing** on a live host (every "journal" row previously
  visible had been seeded by a probe). A turn now settles at `turn/end`, and pre-step stays only
  as the fallback for missed events (a settled turn yields empty signals, so nothing is recorded
  twice). Lesson: **green unit tests plus a plugin that loads is not proof that the writer runs**
- **duplicated recall lines**: the same trigger compiles the same sentence, and `recallHistory`
  only deduplicated against the recent section, so a live card carried two identical
  "recalled:" lines (wasted budget, read like a glitch). Both lanes now dedupe at the merge point:
  2 lines → 1, card bytes 374 → 304
- **the default card width collided with a red line**: the extreme negative tier adds a
  "not a medical or psychological judgement" note, and that note must never be budget-dropped.
  The measured card reached 328 B, leaving 56 B under `card.maxBytes=384` — not enough for one
  recent line (141 B), so precisely the tiers that should say "what just happened" lost it.
  The default is now **512**; re-verified on the host, where the note and the recent line coexist
  in a 398 B card (the old 384 cap could not hold it at all)
- `capture.userSnippet` / `maxQuoteChars` had been dead keys (now implemented as a code-point
  truncated `fact.quote`), and `extractCues` allowed four words of the user's own text into the
  retrieval keys — which the recall section would have fed back into the prompt

### New surface

- `npm run ab` (`scripts/ab-report.mjs`): offline attribution. Reads the host's durable logs
  (multi-frame zstd) plus the read-only own store and groups sessions **by evidence** — a
  `plugin:spirit` card row means the injected arm, store entries without a card row mean the
  bypass arm — reporting turns, reply characters, `inputTokens` / `cacheReadTokens`, hit ratio,
  card rows and bytes, cards carrying a recalled line, journal entries and correction candidates.
  It is also where the cross-session tone and history recall were first captured on a live host

### Limits

- `engines.dsh` declares **only the six verified 0.2.x lines** (`form:'snapshot'`, producer-owned
  kinds and `systemPrompt.section` do not exist before 0.1.7). Verified locally: the 0.2.0-rc.2 host
  tree adjudicates compatibility from `peerDependencies` — its README says outright "not
  `engines.dsh`" — so both are declared and pre-checked per line.
- Retention **archives only; it deletes no rows** (real deletion needs snapshot + verification +
  restore, deferred to v0.2 behind explicit consent).
- Local unit tests, dist smoke and a **real-host web smoke pass** (host half loads, six endpoints,
  pill write/read across a restart, section renders, export lands on disk). **End-to-end injection is now
  verified** against a local mock provider: the card is the last block of the message track, a second turn
  in the same session still carries exactly one card (`snapshot` supersession), same-tier turns are not
  re-sent, and a card is re-issued after `/compact`. **A/B cost numbers** still need a real provider and
  long sessions; mock figures are not passed off as a result.
- Two more silent defects surfaced on-host: the persona section was **always empty** because the hook read
  `config.live` raw (that is a `VolatileRef`), and the history lane's base URL did not follow the host's
  own port (`drscVerdict` was permanently `warn` off port 8080). Both fixed, with gates.
- The 0.2.0-rc.2 web shell **renders no automatic volatile form** (no client package reads
  `autoGenerate`) ⇒ `live.*` keys are hot-edited through the deployment layer, not the settings page.
- Out of scope: long-range emotion retrieval, knowledge graph, conflict adjudication, persona
  self-evolution, taking over the compaction backend.
