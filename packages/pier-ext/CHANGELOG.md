# Changelog

pi shows the entries newer than your last seen version under "Extension Updates" after `pi update`.

## [0.7.1] - 2026-12-28

### Added

- Online compaction before a cold restart: when you come back after the provider's prompt cache has expired (1 hour or 5 minutes, depending on the model), a session above 100K tokens is compacted before your prompt is sent, provided the saving covers the summary and the wait for it, which usually takes a cheap `summaryModel`. The whole context would be written again anyway, so this costs only the summary. Your prompt is sent as soon as the summary is done, or unchanged if it fails.
- Online compaction between runs: when a run ends with no open todo and the session is likely to go on, the context is compacted while it waits for you, without interrupting anything. Subagents and sessions with running subagents are left alone.
- `subagent` spawn takes `verify`: a shell command, such as your test run, that pier runs in the worker's directory each time the worker finishes. Its result comes with the report; a failure includes the last output and the path of the full log, and keeps the matching todo open.
- A notice when a background subagent may be stuck: its model has streamed nothing for 5 minutes, or its running tool has printed nothing for 10. The subagent is not stopped. `PIER_STALL_NOTICE_MS` changes the time, `0` turns it off.
- A warning at session start, and a note in the spawn result, when `routing.spawnModels` names models pi does not know. They were dropped silently, which could route heavy tasks to the cheapest model.

### Changed

- Online compaction prices what it really costs: the retained context at the session model's cache-write price (including 1-hour writes) plus the summary at the summary model's own price. Long sessions with a cheap `summaryModel` compact earlier and more often; fast-growing ones can still reach several hundred thousand tokens in between.
- A compaction now has to free at least half of the context and waits until carrying the old context has cost three times the compaction (previously once). A context close to the window limit is still compacted right away.
- `terminal` `wait` with `file` no longer needs a `terminal_id`.
- The git line in a subagent's report names the files that changed while it ran. It used to count everything uncommitted, including changes made before the subagent started. Foreground subagents report it too.
- Subagents list decisions they could not make under "Decisions needed" at the end of their report, after finishing everything else.

### Fixed

- The hint against sleep-polling a log suggested a `terminal` call that failed for lack of a `terminal_id`.
- `onlineContextCompact.summaryModel` works with models whose extension brings its own API. Their summaries always fell back to the session model.
- After a summary by `summaryModel` fails, online compaction uses the session model's price for the summary for 15 minutes, or until `summaryModel` works again; without credentials for it, until it does.
- A subagent that fails to start is reported as a failed tool call instead of a successful one.
- Closing a terminal checks that it is still the one pier started. A recorded id that now belongs to another program is left running.
- When pi is upgraded while a session is running, jev says so once and asks for a restart, instead of failing every call until then.
- A reducer receipt is no longer discarded because the model marked a failed build as failed while the shell exited 0. `reducer.jsonl` names the fields of a `schema-mismatch` in `mismatchedFields`.

## [0.7.0] - 2026-12-08

### Breaking Changes

- jev runs through pi's classifier models. `jev.model` is now a pi `provider/model`, by default `openrouter/typesafe/jev-1.13` (also `opencode-go/jev-1.14`, `cloudflare-workers-ai/typesafe/jev-1.14.0`, …), and uses pi's credentials for that provider (`pi auth` / `/login`); a relay is a pi provider `baseUrl`. `jev.baseUrl`, `jev.apiKey`, `PIER_JEV_BASE_URL` and `PIER_JEV_API_KEY` are removed, and `OPENROUTER_API_KEY` / `TYPESAFE_API_KEY` are no longer read by pier. A config that still has the old keys turns jev off with a warning naming the replacement; `/pier-config health` says what to fix.

### Added

- `onlineContextCompact.summaryModel` lets another model write compaction summaries, for example a fast cheap one instead of the session model. pi's own summarizer and prompt are used; if the model is unknown, has no credentials or fails, the session model writes the summary as before.
- `onlineContextCompact.stallCostPerMinute` (default 0.5 USD) prices the wait for a compaction summary, so long sessions on slow models compact less often. `0` keeps the old timing.
- Subagent spend shows up in your session: each time a worker settles, its new model usage (including its own reducer and compaction calls) is added to your footer cost and `/session`, per model. jev calls are counted the same way. Needs pi 1.8.0; older pi versions record nothing.

### Changed

- Folding a large tool output mid-session now accounts for what the provider writes again: on models with a cache-write price that is the whole conversation, so such outputs stay in full until the next compaction instead of costing a full cache rewrite each.
- A subagent's report is no longer folded into a placeholder before the next compaction.
- A subagent sleeping in front of a log read gets a hint to wait on the log's outcome in one call.
- The empty todo list reminder no longer fires on the first prompt of a session.
- Tested with pi 1.8.0 (now the development baseline); herdr-core 0.1.23's API is unchanged for pier. The minimum versions are unchanged (pi 1.5.0, hc 0.1.16).

### Fixed

- A subagent that runs on your model without a routed or explicit thinking level now uses your current level instead of pi's default (which was `max` on Opus). When routing falls back, the spawn result and `jev.jsonl` say why the jev answer was unusable.
- A test log piped through `tail` (exit code 0) can no longer be reduced to a clean receipt that leaves out its failures.
- The sleep-poll hint no longer misses `grep -E 'a\|b' file.log` and no longer treats `$(cat id.txt)` arguments as the polled file.
- A todo completed right after a compaction is no longer lost from the compaction pacing estimate.
- A cancelled or failed compaction no longer leaves the outputs it packed folded.
- A thinking level changed while a compaction summary runs is no longer reset when it finishes.
- A regex `terminal` `wait` no longer matches the sentinel line of the previous run.

## [0.6.1] - 2026-11-23

### Changed

- Online compaction waits until carrying the old context has cost as much as compacting it. Long sessions on models with expensive cache writes compacted every dozen requests, 45-55 seconds each; they now compact less often. A context close to the window limit is still compacted right away, and `compact.jsonl` records the new deferral as `deferred_holding_cost`.
- A chunk returned by `obs_recall` and a skill's `SKILL.md` are no longer folded back into a placeholder after two requests; they stay in full until the next compaction.
- `jev.timeoutMs` defaults to 3500 ms instead of 2000 ms: through OpenRouter almost half of the excerpt questions timed out.
- A bash call that sleeps a minute or more and then reads a file gets a note pointing to `terminal` `send` with `wait: true` and `wait` with `file`.
- `terminal` `send` of a command ending in a hand-written exit sentinel (`; echo DONE_$?`) suggests `wait: true`.
- Tested with pi 1.6.0 and herdr-core 0.1.22. The minimum versions are unchanged (pi 1.5.0, hc 0.1.16).

### Fixed

- `terminal` `send` no longer reports "herdr-core unreachable" when someone is typing in that terminal. herdr-core 0.1.19 and later hold a send for up to 60 seconds while a person has an unsent draft; pier now waits 75 seconds, and a send that is still unconfirmed says the text may yet arrive and must not be re-sent blindly.

## [0.6.0] - 2026-11-17

### Added

- Subagent model routing: list a model pool under `routing.spawnModels` in the pier efficiency config and enable `routing.enabled`, and each spawn picks a pool model and thinking level for its task. jev scores the task; an unconfident pick on a hard task moves up a tier, and a model's `efforts` list limits the thinking levels it runs with (`["max"]` always runs max). The spawn result names the model and why. If jev is off, unreachable or unsure, the worker runs your current model as before.
- `subagent` spawn accepts `model` (a pool model, full id or unique suffix) and `effort` to pin either one; values outside the pool or the model's `efforts` are rejected before anything starts.
- `/pier-config check` reports pool models pi does not know.
- jev can run through OpenRouter: set `jev.baseUrl` to `https://openrouter.ai/api` and `jev.model` to `typesafe/jev-1.13`; without `jev.apiKey` pier uses `OPENROUTER_API_KEY`. A TypeSafe key is never sent to OpenRouter, and an OpenRouter key never to TypeSafe.
- `/pier-config health` checks each pool model live (known to pi, has credentials, supports its `efforts`, answers a tiny request) and that jev answers a routing question, with the fix for each failure.
- `/pier-config` with no argument now walks the agent through setting up a model pool and jev, and its index shows whether subagent routing is on.

## [0.5.6] - 2026-11-12

### Changed

- The todo list recited at each turn keeps the in-progress item and the earliest open items, which are the next steps, and says how many later items it left out.
- Online compaction keeps re-evaluating every 10 requests after you send a message, and also in sessions that never use `todo_write`.
- `compact.jsonl` records the compaction decision before the run is interrupted, not only after the summary.

### Fixed

- Cancelling `ask_user_question` no longer tells the model to continue with its best judgment; it is told not to assume answers and to ask in chat. An empty multi-select reads `(no option selected)`.
- On fish, `terminal` hints spell the exit status `$status` instead of `$?`.
- The tools ledger no longer counts the time you take to answer `ask_user_question` as tool latency.

## [0.5.5] - 2026-11-09

### Fixed

- A fresh install starts again: since 0.5.4, pi failed on start with `Cannot read properties of undefined (reading 'entry')` because newer cordis plugins were installed alongside the pinned cordis 4.0.1, with npm and with `npmCommand: ["bun"]`.
- `terminal` `send` with `wait: true` no longer times out on fish: pier no longer sends a POSIX init line there and reads the exit status from `$status`. `PIER_TERMINAL_PROMPT` accepts `fish`.

## [0.5.4] - 2026-11-05

### Changed

- Online compaction counts a `todo_write` that completes several items as that many boundaries, so batched completions no longer inflate the remaining-work estimate.
- `terminal` `wait` accepts `file` without `pattern`: it waits until the file exists and is not empty, and does not return its content.
- `subagent` `wait` on one worker now also returns when another running worker settles, and names the worker still running.

### Fixed

- `subagent` `output` returns the final report from the worker's transcript after its terminal was removed.
- Online compaction no longer aborts a run when the only history before the cut is the system prompt.
- Reducer timeouts are logged as `timeout` instead of `empty-output`.
- The notice for a worker moved to background states the `agentId` to use.

## [0.5.3] - 2026-11-03

### Breaking Changes

- Requires pi ≥ 1.5.0. The `ask_user_question` picker now opens with pi's `ui.custom` `blocked` option, so pi itself reports the pane as blocked; pier writes no terminal status of its own any more.
- Removed the role system: `/pier-role`, the `role` and `allowed_tools` spawn parameters, `PI_HERDR_ROLE_MANIFEST` / `PI_HERDR_ROLE_BASE` and the roles plane of `/pier-config`. Workers run the master's current model, so a `/model` switch carries over to later workers.

### Added

- `subagent` `action: "wait"` blocks until a worker settles, fails, closes or waits on a human, and returns that notice as the tool result.
- `terminal` `send` with `wait: true` appends an exit sentinel and returns the exit code and output.
- `ask_user_question` blocked status now also shows in terminals outside herdr-core that support OSC 7501.

### Changed

- Workers get no pane by default (listed under their master, closed with it); pass `tab` for one.
- `tab` folds the ask picker to a two-line bar.

### Fixed

- `ask_user_question` repairs `options` strings that swallowed the following keys.
