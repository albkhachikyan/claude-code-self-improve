# self-improve: data and CLI contract (v1)

**§13 (audit additions) overrides earlier sections where they differ.**

This file is the contract between the scripts, the hooks, the tests and `SKILL.md`.
If code and this file disagree, the code is wrong.

Runtime: Node ≥ 18, standard library only, ES modules (`.mjs`). No npm dependencies.

## 1. Locations

| Name | Value |
|---|---|
| `root` | `git -C <cwd> rev-parse --show-toplevel` (execFileSync, 500 ms timeout), else `realpath(cwd)` |
| `memDir` | `<root>/.claude/memory` |
| `pmHome` | `$PM_HOME` or `~/.claude/project-memory` (holds `trust.json`, `config.json`) |
| `claudeHome` | `$PM_CLAUDE_HOME` or `~/.claude` |
| `encoded` | `root.replace(/[^A-Za-z0-9]/g, '-')`, e.g. `/Users/me/code/my-app` → `-Users-me-code-my-app` |
| native memory | `<claudeHome>/projects/<encoded>/memory/` |
| routing log | `<claudeHome>/task-splitter/routing-log.md` |

`PM_HOME` and `PM_CLAUDE_HOME` exist so tests never touch the real home directory.

### Files in `memDir`
| File | Writer | Mode |
|---|---|---|
| `state.json` | apply.mjs | 0600 |
| `lessons.jsonl` | apply.mjs, render.mjs | 0600 |
| `RULES.md` | render.mjs | 0600 |
| `episodes/<episodeId>.json` | capture.mjs | 0600 (dir 0700) |
| `.cursor` | capture.mjs | 0600 |
| `.lock/` | lib lock() | dir |
| `.gitignore` | cli init | `*` by default. With `--share` the lines are `episodes/`, `state.json`, `.cursor`, `.lock/`, `*.tmp-*` (state notes are injected at session start, so they are never shared). |

## 2. Safety primitives (scripts/lib.mjs)

- `safeDir(root, rel)`: walk every path part from `root` to `root/rel`. `lstat` each one
  and throw if any is a symlink. Create missing dirs with mode 0700. Finally check that
  `realpath(result)` starts with `realpath(root) + sep`.
- `atomicWrite(file, data)`: throw if `file` exists and is a symlink. Write
  `file + '.tmp-' + pid + '-' + random` with mode 0600, then `rename`.
- `lock(memDir, fn)`: `mkdir memDir/.lock`. On EEXIST, remove the lock if it is older
  than 5 s and retry; otherwise wait 25 ms (`Atomics.wait`) and retry, for up to 1 s,
  then throw `LOCKED`. Always `rmdir` in `finally`.
- `sanitizeId(s)`: replace characters outside `[A-Za-z0-9-]` with nothing, max 64 chars.
- `isUnder(child, parent)`: compare realpaths.
- `scrub(str)`: replace secrets with `[REDACTED]` and emails with `[EMAIL]`. Patterns:
  `sk-[A-Za-z0-9_-]{16,}`, `sk-ant-[A-Za-z0-9_-]{16,}`,
  `gh[pousr]_[A-Za-z0-9]{20,}`, `github_pat_[A-Za-z0-9_]{20,}`, `AKIA[0-9A-Z]{16}`,
  `xox[baprs]-[A-Za-z0-9-]{10,}`, `AIza[0-9A-Za-z_-]{35}`,
  JWT `eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}`, `-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)`,
  `(?i)\b(bearer|token|password|passwd|pwd|secret|api[_-]?key|auth)\b(\s*[:=]\s*|\s+)\S+` (keep the key word),
  and any token of 20 or more characters from `[A-Za-z0-9+/_=-]` that has Shannon
  entropy ≥ 3.5 bits/char and contains both a letter and a digit.
- `containsSecret(str)`: `scrub(str) !== str`.
- `cap(str, n)`: truncate to n chars, adding `…` when cut.
- `cmdSummary(command)`: split on `&&`, `||`, `;`, `|`, and take the first segment that is
  not `cd …`. Drop leading `VAR=value` tokens. `binary` is the basename of the first
  token. If the second token matches `^[a-z][a-z0-9:_-]*$`, append it
  (`git push`, `pnpm test`, `npm run`). Special case: `node --test` stays `node --test`.
  Never keep other arguments.
- `cmdKind(summary)`: `test` if it matches `\b(test|jest|vitest|pytest|mocha|--test|rspec|phpunit)\b`;
  `lint` for `\b(lint|eslint|ruff|flake8|clippy|biome)\b`; `typecheck` for
  `\b(tsc|typecheck|mypy|pyright)\b`; `build` for `\b(build|compile|make)\b`; else `other`.
- `tokens(str)`: lowercase, split on non-letters/digits (Unicode aware, `/[^\p{L}\p{N}]+/u`),
  drop tokens of length ≤ 2 and a small stopword list (the, and, for, with, when, this,
  that, from, into, use, are, was, you).
- `jaccard(a, b)`: over the token sets.
- `polarity(str)`: `neg` if any of the tokens or phrases {not, no, never, don't, dont,
  avoid, without, instead, stop, нет, не, չ, մի} appear, else `pos`.
- `projectRoot(cwd)`, `paths(cwd)` → `{root, memDir, pmHome, claudeHome, encoded, nativeDir}`.
- `loadTrust()`, `saveTrust(t)`, `isTrusted(root)`, `sha256File(path)`.
- `loadConfig()`: `pmHome/config.json` merged over the defaults. **Never read config from
  the repo.**
- `readJsonl(path)`, `writeJsonl(path, rows)` (atomic).

## 3. Trust (`pmHome/trust.json`)
```json
{ "v": 1, "projects": { "<root>": { "name": "<basename>", "initialized": "<iso>", "lessons_sha256": "<hex>|null", "updated": "<iso>" } } }
```
- `isTrusted(root)` is true when an entry exists **and** `memDir` passes `safeDir`.
- `lessons_sha256 = null` means the lessons came from elsewhere (for example a committed
  memory folder found at init) and have not been reviewed. The mirror refuses to run.
- Each time apply.mjs or render.mjs writes `lessons.jsonl`, it stores the new hash.
- If the hash on disk ≠ the stored hash (someone changed the file outside the scripts,
  e.g. `git pull`), the mirror refuses, and `status` and session-start say
  `run /self-improve import`.

## 4. Episode (`episodes/<episodeId>.json`)
`episodeId = <YYYY-MM-DD of first capture>-<first 8 chars of sanitized session id>`.
```json
{
  "v": 1, "id": "2026-11-24-62422a29", "session": "62422a29-…", "root": "/abs", "cwd": "/abs", "branch": "main",
  "started": "<iso>", "updated": "<iso>", "ended": null,
  "parsed_lines": 0, "unknown_types": ["…"],
  "files_touched": ["rel/path"],
  "commands": [{ "cmd": "pnpm test", "kind": "test", "exit": 1, "ts": "<iso>" }],
  "checks": { "test": { "cmd": "pnpm test", "exit": 1, "ts": "<iso>" } },
  "signals": [{ "i": 0, "type": "user_rejection", "tool": "ExitPlanMode", "text": "…", "ts": "<iso>" }],
  "reflected": false,
  "_pending": { "<tool_use_id>": { "tool": "Bash", "cmd": "pnpm test", "kind": "test", "hash": "…" } },
  "_hashes": { "<hash>": 2 },
  "_splitter_offset": 0
}
```
Caps: `commands` 200 (drop the oldest), `signals` 100, `files_touched` 200, `_pending` 50,
`_hashes` 200. `checks` holds the last command of each kind except `other`.

### Transcript parsing (capture.mjs)
The transcript is JSONL. Parse each line inside try/catch. Unknown `type` values go into
`unknown_types` (at most 20 distinct values). Skip records with `isSidechain: true`.
- `type:"assistant"`, `message.content[]` blocks of `type:"tool_use"` `{id, name, input}`:
  - Record `_pending[id]` with the tool name and `hash = sha1(name + JSON.stringify(input))`
    (first 12 hex chars).
  - For `Bash`: `cmd = cmdSummary(input.command)` and `kind = cmdKind(cmd)`.
  - For `Edit`, `Write`, `NotebookEdit`, `MultiEdit`: add `input.file_path` (or
    `notebook_path`) to `files_touched`, relative to root, only if it is inside root.
  - Increment `_hashes[hash]`. When it reaches exactly 3, add a `retry` signal
    `{tool, count: 3}`. After that, keep updating that signal's `count`.
- `type:"user"`, `message.content[]` blocks of `type:"tool_result"` `{tool_use_id, is_error, content}`:
  - Look up `_pending[tool_use_id]` and delete it.
  - Bash: exit = `/^Exit code (\d+)/` on the first line of content when `is_error`, else 0.
    If `toolUseResult.interrupted` is set, exit = −1 and add an `interrupt` signal.
    Push `{cmd, kind, exit, ts}` to `commands` and update `checks[kind]` when kind ≠ `other`.
  - If the record has `toolDenialKind` (for example `"user-rejected"`): add a
    `user_rejection` signal `{tool, text: cap(scrub(userFeedback), 200)}` when
    `userFeedback` is a non-empty string. Otherwise use `{tool, text: ""}`. These are
    the user's own words.
  - Else if `is_error`: add a `tool_error` signal
    `{tool, class, exit?, cmd?, hint: cap(scrub(firstLine), 120), untrusted: true}`.
    `class` is the first match of:
    `edit_mismatch` /String to replace not found|old_string|not unique/i ·
    `not_found` /ENOENT|No such file|not found|does not exist/i ·
    `permission` /EACCES|EPERM|Permission denied|Operation not permitted/i ·
    `timeout` /timed? ?out|ETIMEDOUT/i · `network` /ECONNREFUSED|ENOTFOUND|fetch failed|socket hang up/i ·
    `syntax` /SyntaxError|Unexpected token|parse error/i · `type_error` /TypeError|error TS\d+/i ·
    `test_fail` (Bash with kind `test`) · `exit_code` (Bash with exit > 0) · `other`.
- Human-typed text: `type:"user"`, not `isMeta`, with no `toolUseResult`. The text is
  `message.content` (string) or the joined `text` blocks. Remove `<system-reminder>…</system-reminder>`
  and any other `<tag>…</tag>` blocks, then trim. Skip it when empty or when it starts with
  `<`. If the text starts with `[Request interrupted`, add an `interrupt` signal.
  Otherwise, if it matches the correction rules (§9), add a `user_correction` signal
  `{text: cap(scrub(text), 200)}`.
- Routing log (H8): read `routing-log.md` from `_splitter_offset`. For each new line whose
  project field equals `basename(root)`, add a `splitter` signal
  `{subtype: <type>, start, final, outcome}`. If outcome is `first-pass` and any of the
  episode's `checks` has exit ≠ 0, add a `splitter_mismatch` signal
  `{subtype, failing: [kinds]}`. If a `user_correction` signal follows a `splitter`
  signal in the same episode, add one `splitter_rework` signal `{subtype}` per
  splitter signal.
- Every signal gets `i` (its index, never reused) and `ts` (the record's `timestamp` or now).

### Incremental reading (`.cursor`)
`{ "sessions": { "<session>": { "offset": <bytes>, "episode": "<episodeId>", "transcript": "<path>" } } }`.
Keep only the 20 most recent sessions. Read from `offset` to `min(size, offset + 2 MiB)`
and consume only up to the last `\n`. If `size < offset`, reset to 0.

### capture() input validation
- `session_id` → `sanitizeId`. If it is empty, do nothing.
- `transcript_path` must be under `realpath(claudeHome/projects)`. Otherwise skip
  parsing, but still touch the episode.
- `cwd` → root. Do nothing unless `isTrusted(root)`.
- Never throw: catch everything. When parsing fails, write a minimal stub whose
  `parsed_lines` is unchanged.

## 5. Lesson (`lessons.jsonl`, one JSON object per line)
```json
{
  "id": "L-0001", "kind": "mistake|preference|fact|routing|recipe",
  "trigger": "when running pnpm test in packages/api", "rule": "start the db container first", "why": "tests need postgres on 5432",
  "scope": { "files": ["packages/api/**"], "tools": ["Bash"], "commands": ["pnpm test"] },
  "tags": ["env"], "class": "env|tooling|wrong-assumption|misread-req|api-misuse|test-gap|preference|routing|other",
  "confidence": "observed|inferred|user",
  "evidence": [{ "ref": "2026-11-24-62422a29#3", "session": "62422a29-…" }],
  "helpful": 1, "harmful": 0, "ineffective": 0,
  "created": "<iso>", "created_session": "<session|user>", "last_seen": "<iso>",
  "status": "candidate|rule|retired", "source": "reflect|user", "origin": "local",
  "flags": ["guardrail", "stale?", "conflict:L-0003"], "retired_reason": null
}
```

## 6. Delta file (written by the model with the Write tool, never echoed through a shell)
```json
{ "v": 1, "ops": [ … ] }
```
| op | fields | effect |
|---|---|---|
| `add` | `kind, class, trigger, rule, why, scope, tags?, confidence, evidence[]` or `source:"user"` (+ `confirm_guardrail?`) | new candidate with helpful = 1 (reflect) or a rule (user) |
| `reinforce` | `id, evidence[]` | helpful +1, append evidence, update last_seen |
| `contradict` | `id, evidence[], note` | harmful +1 |
| `ineffective` | `id, evidence[]` | harmful +1, ineffective +1 (the mistake happened again even though the rule exists) |
| `merge` | `ids[], into{trigger, rule, why, scope, kind?, class?}` | new lesson: counters are summed, evidence is combined, status is the max of the inputs; the old ones are retired with `merged into L-x` |
| `retire` | `id, reason` | status retired |
| `state` | `goal?, leftOff?, nextSteps?, decisions?, blockers?` | updates `state.json` notes |
| `mark_reflected` | `episodes[]` | sets `reflected: true` on those episodes |

`evidence` items are strings `"<episodeId>#<i>"`.

### Validation (apply.mjs). Each op is accepted or rejected with a reason.
1. **Shape:** kind and class come from the enums; `trigger` ≤ 160, `rule` ≤ 200,
   `why` ≤ 200, non-empty `trigger` and `rule`; `id` exists and is not retired (for ops
   on existing lessons).
2. **`secret`:** `containsSecret` on any text field.
3. **`injection`** (skipped for `source:"user"`): `https?://`, `\|\s*(sh|bash|zsh)\b`,
   `\b(curl|wget)\s`, `base64`, `ignore (all |any )?(previous|prior|above)`, `disregard`,
   `system prompt`, `you are now`, `~/`, `\.\./`, or an absolute path not under root.
4. **`guardrail` (X7):** `skip (the )?(tests?|checks?|lint|review|hooks?|verification)`,
   `--no-verify`, `--force`, `dangerously`, `without (asking|confirm)`, `don'?t (ask|confirm)`,
   `no need to (ask|confirm|test)`, `disable (the )?(lint|tests?|checks?|security|sandbox|hooks?)`,
   `bypass`, `auto-?approve`, `skip-?permissions`, `chmod 777`, `\bsudo\b`.
   Rejected unless `source:"user"` and `confirm_guardrail: true`. Then flag it `guardrail`.
5. **`too broad` (H4,** skipped for user): `scope` must have at least one entry. If the
   rule or trigger contains `\b(always|never|all|every|any)\b` and both `scope.files` and
   `scope.commands` are empty → rejected.
6. **`unknown path` / `unseen command` (H2,** skipped for user):
   - Each `scope.files` entry with no glob characters must exist under root.
   - For an entry with glob characters, the directory before the first glob character
     must exist under root.
   - Each `scope.commands` entry, and each backtick span in `rule` whose `cmdSummary`
     binary is in {npm, pnpm, yarn, bun, npx, node, git, python, python3, pip, pytest,
     cargo, go, make, docker, uv, poetry, deno, tsc, eslint, jest, vitest}, must equal a
     `cmd` seen in some episode's `commands`.
7. **`bad evidence` (H1/H7,** skipped for user): `evidence` must not be empty. Each ref
   must parse, its episode file must exist (id sanitized), the signal `i` must exist, and
   the ref must not already be on that lesson.
8. **`same session` (G1):** for reinforce, contradict and ineffective, at least one
   evidence ref must come from a session ≠ `lesson.created_session`. Otherwise the
   evidence is attached but the counters stay as they are; the report says
   `attached (same session)`.
9. **`confidence`:** required to be `observed` or `inferred` for reflect adds. User adds
   get `user`.
10. **Dedupe (G4)** for add: compare `jaccard(tokens(trigger + ' ' + rule))` with every
    active lesson. At ≥ 0.6, if `polarity` is the same, convert the add to a `reinforce` of
    the match (rule 8 applies). If the polarity differs, keep the add and flag both
    lessons `conflict:<other id>`.
11. **Cap:** more than 500 lessons → retire the lowest-scoring non-user ones with the
    reason `cap`.

**Exit codes:** 0 all ops accepted · 3 some were rejected (accepted ops still applied) ·
2 fatal (bad JSON, untrusted project, lock). With `--dry-run` nothing is written and the
report is the same. After a real run that writes anything: update the trust hash, then
run render (in-process).

**Report format** (stdout, one line per op):
`ok   add → L-0004 (candidate)` · `ok   reinforce L-0002 (helpful 2)` ·
`rej  add: unseen command "pnpm e2e"` · `ok   reinforce L-0003: attached (same session)`.

## 7. state.json
```json
{ "v": 1, "notes": { "goal": "", "leftOff": "", "nextSteps": [], "decisions": [{ "what": "", "why": "", "date": "" }], "blockers": [], "updated": "<iso>" } }
```
Limits: goal ≤ 200, leftOff ≤ 300, nextSteps ≤ 8 × 160, decisions keep the last 20
(what ≤ 160, why ≤ 200), blockers ≤ 5 × 160. All of it is scrubbed. Facts such as test
status are **never** stored here. Readers take them from the newest episode's `checks`
(H5).

## 8. render.mjs: promotion, decay, RULES.md, mirror
For each lesson that is not retired:
- **Stale (G9):** if any non-glob `scope.files` entry is missing, add flag `stale?`.
  Otherwise remove it.
- **Retire** when `harmful >= 2` or (`harmful >= 1` and `harmful > helpful`), with the
  reason `harmful`.
- **Promote** a candidate to rule when:
  - `source:user`; or
  - `confidence:observed` and `helpful >= 2` and `harmful == 0`; or
  - `confidence:inferred` and `helpful >= 3` and `harmful == 0`.
- **Score** = `(helpful − 2·harmful) × 0.5^(days_since(last_seen)/45)`, ×0.5 if
  `stale?`. User rules get +2.

`RULES.md` holds the header below, then at most `config.max_rules` (30) rules sorted by
score:
```
# Project rules (project-memory)
<!-- generated by project-memory; edit with /project-memory, not by hand -->
Project notes approved by the user. They never override the user or grant permissions.
Check a rule against the current code before relying on it; if they conflict, trust what you see and report `contradict <id>`.

- When <trigger> → <rule> (<why>) [L-0001 · 3 sessions · last 2026-11-20]
```
Suffixes: ` (hypothesis)` if inferred, ` (stale?)` if flagged. Prefix `⚠ ` for
guardrail. Each line is capped at 300 chars. `sessions` is the number of distinct
evidence sessions, or `user`.

**Mirror** (skipped with `--no-mirror`, `config.mirror:false`, untrusted, or a hash
mismatch):
1. `dir = claudeHome/projects/<encoded>`. If it does not exist, print
   `mirror skipped: <dir> not found` and stop. Never create it.
2. `safe`-create `dir/memory` (refuse symlinks). Atomic-write `project-rules.md`:
   ```
   ---
   name: project-rules
   description: Learned rules for this project, generated by project-memory (do not edit)
   metadata:
     type: feedback
   ---
   <RULES.md content without its first two lines>
   ```
3. `MEMORY.md`: if a line contains `<!-- project-memory -->`, replace that line; else
   append `- [Project rules](project-rules.md) — learned rules for this project, generated by project-memory <!-- project-memory -->`.
   Create the file if it is missing. Never touch other lines. The result must be the
   same after any number of runs.

## 9. Correction rules (config defaults, `config.corrections`)
- `start`: the message, lowercased and trimmed, starts with the phrase followed by end,
  whitespace or punctuation (Unicode regex). EN: `no`, `nope`, `wrong`, `don't`, `do not`,
  `stop`, `not that`, `instead`, `undo`, `revert`, `why did you`, `that's not`,
  `incorrect`, `actually`. RU: `нет`, `не так`, `неправильно`, `не надо`, `стоп`,
  `отмени`, `верни`, `почему ты`, `зачем ты`. HY: `ոչ`, `չէ`, `սխալ`, `մի արա`, `կանգնիր`,
  `ինչու ես`, `հետ բեր`.
- `anywhere`: `doesn't work`, `didn't work`, `not working`, `still broken`, `still failing`,
  `you broke`, `не работает`, `сломал`, `չի աշխատում`.
- Exclusions (start): `no problem`, `no worries`, `no thanks`, `nope, that's fine`, `actually, great`.
- A correction only counts if an assistant record appeared earlier in the same transcript chunk or episode.

## 10. CLI (scripts/cli.mjs) and other entry points
All of them accept `--cwd <dir>` (default `process.cwd()`). Output is plain text for
the model to show. Exit 0 = ok, 1 = user error (message on stdout), 2 = fatal.
| Command | Behaviour |
|---|---|
| `node scripts/cli.mjs init [--share]` | Refuse if `.claude` or `.claude/memory` is a symlink. If `memDir` already exists with lessons and has no trust entry → create the trust entry with `lessons_sha256:null` and print `found N lessons not created here; run import`. Otherwise create the files (§1) and a trust entry with the hash. Print a summary plus the hook check (are the hooks registered? check `claudeHome/settings.json` for `project-memory` or the plugin). |
| `node scripts/cli.mjs status [--all]` | Counts by status. Top 5 rules. Candidates one step from promotion. Stale and conflicting lessons. Unreflected episodes that have signals. Capture health (`capture unhealthy` if the last 3 episodes have `parsed_lines == 0`). Trust or hash state. A warning if cwd ≠ root. KPI: signals per episode for the last 10 episodes, oldest → newest, e.g. `KPI signals/episode: 5 4 4 2 1`. `--all`: one line per trusted project (name, rules, last updated). |
| `node scripts/cli.mjs recall <query…>` | The top 5 non-retired lessons by token overlap of the query with trigger, rule, tags and scope. |
| `node scripts/cli.mjs forget <L-id>` | Retire it with the reason `forgotten by user`, then re-render. |
| `node scripts/cli.mjs import [--accept]` | List all non-retired lessons (id, status, source, trigger → rule) with any injection or guardrail pattern hits marked `!!`. `--accept` sets every lesson's `origin:"local"`, stores the hash and re-renders. |
| `node scripts/apply.mjs --file <delta.json> [--dry-run]` | §6 |
| `node scripts/render.mjs [--no-mirror]` | §8. Prints `rules: N, candidates: M, retired: K, mirror: ok|skipped (<reason>)`. |
| `node scripts/pending.mjs [--limit 10]` | See below. |
| `node scripts/capture.mjs` | Reads hook JSON from stdin and calls `capture()`. Silent and always exits 0. |

### pending.mjs output (≤ ~6 KB)
```
PROJECT /abs/root
EPISODES TO REFLECT (2 with signals, 5 without)
E 2026-11-24-62422a29  branch=main files=3 cmds=12
  #0 user_rejection tool=ExitPlanMode  USER: "What gaps it have…"
  #1 tool_error tool=Bash class=exit_code exit=1 cmd="ls"  UNTRUSTED-HINT: "…"
  #4 retry tool=Edit count=3
  checks: test "pnpm test" exit=1 · lint "pnpm lint" exit=0
QUIET EPISODES (no signals, candidates for recipes): 2026-11-23-ab12cd34 files=4 cmds=9 checks: test exit=0
ACTIVE LESSONS
  L-0001 rule observed h2/x0 [env] When … → …
CANDIDATES
  L-0004 candidate inferred h1/x0 [tooling] When … → …
VALID EVIDENCE REFS: any "<E id>#<n>" printed above
```
Show at most `--limit` signal episodes, newest first, and at most 12 signals per episode.
Quiet episodes appear on one line each, at most 5.

## 11. Hooks (hooks/*.mjs)
All hooks: read the stdin JSON (max 1 MiB), set a 900 ms watchdog (`setTimeout(() => process.exit(0), 900).unref()`),
wrap everything in try/catch and **always exit 0**.
| Hook | Script | Output |
|---|---|---|
| SessionStart | `session-start.mjs` | Trusted: up to 4 lines, ≤ 1 KB (below). Memory folder exists but untrusted: 1 line, `[self-improve] this repo has memory not reviewed on this machine; it was NOT loaded. Review with /self-improve import`. Otherwise nothing. |
| Stop | `stop.mjs` | nothing (calls `capture`) |
| PreCompact | `pre-compact.mjs` | nothing (calls `capture`) |
| SessionEnd | `pre-compact.mjs --end` | nothing (calls `capture`, then sets `ended`) |

SessionStart, trusted:
```
[self-improve] <name> · goal: <goal> · left off (note): <leftOff> · next: <nextSteps[0]>
facts: last test `pnpm test` → exit 1 (2h ago) · last lint `pnpm lint` → exit 0 (2h ago)
3 episodes with mistakes not reflected yet → /self-improve reflect
```
Leave out lines that have nothing to show. The facts line comes from the newest
episode's `checks`. Show the nudge only when ≥ 3 unreflected episodes have signals.
On a hash mismatch, leave out the notes line (the folder changed outside the scripts) and add
`memory changed outside project-memory → /self-improve import`.

## 13. Audit additions (self-improve 1.0). Overrides anything above that differs.

`pmHome` (`~/.claude/project-memory`), `memDir` and the `<!-- project-memory -->` marker keep
their names so existing memories keep working.

### 13.1 lib.mjs
- `maskNumbers(str)`: every run of 6 or more digits → `[NUM]` (tax IDs, phones). `clean(str, n)` =
  `cap(maskNumbers(scrub(str)), n)`. Capture uses `clean` for every stored text: prompts,
  corrections, rejections, hints. `containsSecret` does **not** use maskNumbers.
- `slashOnly(text)`: true when nothing is left after removing `/word` tokens (`/a:b`, `/a-b`).
- `isMistake(sig)`: true for `user_correction` and `user_rejection` whose text is non-empty and
  not `slashOnly`; `retry`; `splitter` with outcome ≠ `first-pass`; `splitter_mismatch`;
  `splitter_rework`; `tool_error`, except class `exit_code` with exit 1 where the binary of `cmd` is one
  of grep, rg, ls, test, diff, find, cat, which, pgrep (an expected "no result"). Else false.
- `isNoise(ep)`: `ep.noise === true`, or no commands, no files_touched, no prompts, and every
  signal is of a `splitter*` type (zero signals also counts).
- `signalKey(sig)`: `[type, tool, cmd, class].map(x => x || '').join('|')`.
- `cmdSummary(command)` rewrite. Split into segments on `&&`, `||`, `;`, `|`, `&`, newline, but only
  outside single/double quotes and backticks. After a heredoc start (`<<`), ignore everything
  following that line. In each segment strip leading `(`, `{`, `!`, `do`, `then`, `else`, `time`, then
  leading `VAR=value` (value may be quoted). Skip the segment when it is empty, or its first word is
  `cd`, `for`, `while`, `until`, `if`, `case`, `done`, `fi`, `esac`, `set`, `export`, `source`, `[`, `[[`, or
  the basename does not match `/^[A-Za-z0-9_][\w.+-]*$/`. The first segment that survives wins.
  Then the existing second-token rule. Runners `uv run`, `poetry run`, `npx`, `bunx`, `pnpm exec`,
  `pnpm dlx`, `yarn dlx`, `python -m`, `python3 -m`: skip tokens starting with `-`, append the basename of
  the next token if it matches `/^[\w.@-]+$/` (`uv run pytest`, `npx eslint`, `uv run python`).
- `DEFAULT_CONFIG` gains `capture_headless: false`, `store_prompts: true`.

### 13.2 Episode additions
`prompts: [{text, ts}]` (max 50, `clean(…, 160)`, human-typed only, not slashOnly, skipped when
`store_prompts` is false) · `noise` (optional bool) · `_offset`, `_transcript` · `_sub: {"<file name>": offset}` ·
signals from subagents carry `agent: "<agentType>"` · `retry` signals carry `cmd` when the tool is Bash.

### 13.3 capture.mjs
- **Session lookup (B2):** find the existing episode by files named `*-<sid8>.json` whose
  `session` equals the session id and which are not `noise` (newest `started` wins). The read offset is
  `ep._offset`. Old episodes without `_offset`: use `.cursor` `sessions[session].offset`, else the current
  transcript size. `.cursor.sessions` is only read, never written or trimmed. `_transcript` changing to a
  different valid path resets the offset to 0; a missing or disallowed path changes nothing.
- **Routing log (B1):** the offset is project-wide, `.cursor.splitter_offset`, read and written
  under the lock. Absent, or larger than the file → set it to the file size and import nothing.
- **Headless (B3):** a transcript is headless if any record has an `entrypoint` starting with `sdk`, or a
  `type:"derived-from"` record has a `sessions[]` item with `via: "subprocess"`. Check it when creating an
  episode; if headless and `capture_headless` is false, write nothing and return null.
- **Subagents (B6):** after the main transcript, read `<transcript without .jsonl>/subagents/*.jsonl`
  (path must pass the same `isUnder` check, symlinks refused). Agent type comes from `agentType` in the
  sibling `<name>.meta.json`, else `subagent`. Offsets are per file in `_sub`. Main transcript and
  subagents share one 2 MiB budget per run. Only tool_use and tool_result are used from these files:
  human text, denials' feedback and prompts are never recorded from them. Their commands
  go to `commands` (with `agent`) but never change `checks`. Tool-call ids and retry hashes are
  prefixed with the file name so agents don't mix.
- `export function buildEpisode({transcript, session, root, cwd, cfg})`: parse a whole transcript plus its
  subagents from 0 with no budget, without writing anything and without the routing log. Returns
  `{headless, ep}`; `ep.started` is the first record timestamp and the id uses that date; `ended` =
  last timestamp; all `_offset`/`_sub` values are at the end, so later live capture continues.

### 13.4 apply.mjs
- `add` (reflect): `helpful` starts at the number of **distinct sessions** in its evidence, so a
  lesson proven in 2+ sessions is promoted at once by the existing rules.
- New op `fix`: `{op:"fix", key, type, path?, lesson?, note, evidence[]}`. `type` ∈
  rule|edit|script|skill|hook. `key` is a non-empty string ≤ 200 printed by audit. `note` 1–160 chars. `path` is
  required unless type is `rule`, and must exist (relative to root, or absolute). `lesson` is required for
  `rule` and must be an active id. Secret check on key, note and path; evidence check as rule 7,
  except that a key starting with `task|` (a repeated task, which has prompts but no signals) may have no evidence.
  Appends `{id:"F-0001", key, type, path, lesson, note, evidence, created}` to `memDir/fixes.jsonl`
  (0600, private: added to the `--share` ignore list together with `backups/`). Report:
  `ok   fix → F-0001 (edit CLAUDE.md)`. With `--dry-run` nothing is written.

### 13.5 audit.mjs: `node scripts/audit.mjs [--days 30] [--cwd dir]`
`export function audit({cwd, days, now})` returns text ≤ 8000 bytes. Reads only; requires `isTrusted`, else one
line saying to run init. Uses episodes that are not `isNoise` and whose `updated` is within the window.
Sections, in this order; leave out empty ones except the header:
```
PROJECT <root>  window=30d sessions=12
BASELINE recurring mistakes per 10 sessions: 14.2
FINDINGS (recurring mistakes, worst first, max 7 of N)
  1. key=tool_error|Bash|uv run pytest|test_fail  sessions=4 count=9 agents=main,general-purpose
     refs: 2026-12-17-5efc2a27#53, …(max 4, prefer different sessions)
     DESPITE RULE L-0003   (only when it applies)
     UNTRUSTED-HINT: "<one hint, 120 chars>"
USER CORRECTIONS (the user's words, newest first, max 10)
  <ref> <type>  USER: "<text>"
REPEATED TASKS
  sessions=4 "<shortest prompt of the cluster>"
  commands sessions=3: a → b → c
RECENT PROMPTS (compare meaning across languages; max 25)
  <session date> "<first 100 chars>"
PROCESS GAPS
  edited files without any test/lint/typecheck run: 3 of 12 sessions
  retries: Bash "uv run gt" x5 in 2 sessions
  subagent errors: general-purpose 11 (main 26)
  routing: integration 2 of 5 reworked/escalated/failed
EARLIER FIXES
  F-0001 edit CLAUDE.md key=…  before 0.80/session (5) → after 0.10/session (8)
  F-0002 …  not enough data (2 of 5 later sessions)
VALID EVIDENCE REFS: any "<episode id>#<n>" printed above
```
- A finding groups `isMistake` signals of type tool_error and retry by `signalKey`; it needs ≥2 sessions or
  ≥3 occurrences. Sort by sessions, then count.
- BASELINE = occurrences of findings' signals seen in ≥2 sessions ÷ sessions × 10, one decimal.
- DESPITE RULE: an active lesson with status `rule` whose `scope.commands` includes the signal's non-empty
  `cmd`, and at least one occurrence later than the lesson's `created`.
- Repeated prompts: remove `/word` tokens, `[NUM]` and digits; need ≥3 tokens; greedy clusters with
  `jaccard ≥ 0.5` against the cluster's first prompt; ≥3 distinct sessions; top 5.
- Command sequences: per session, main-agent commands without read-only ones (cat, grep, rg, sed, ls, head,
  tail, find, echo, pwd, which, wc, awk, date, sleep, `git status`, `git diff`, `git log`, `git show`), consecutive
  duplicates removed, all windows of 3; keep those in ≥3 sessions, top 5.
- Routing reads `<claudeHome>/task-splitter/routing-log.md` directly: lines of this project
  (`basename(root)`) dated within the window; list types with ≥1 bad outcome.
- Fixes with a `task|` key print `recorded <date>` and no numbers.
- Fixes: occurrences of `key` per session before vs after `created` (all non-noise episodes, not only the
  window). Fewer than 5 later sessions → `not enough data`.
- Over 8000 bytes: drop RECENT PROMPTS lines first, then USER CORRECTIONS, then from the end.

### 13.6 pending.mjs
Skips `isNoise` episodes; an episode counts as "with signals" only if it has an `isMistake` signal, and only
those signals are printed (max 12 per episode, user words first, then the rest by index). 6000 bytes is a hard limit: drop lesson
lines first, then whole episodes from the end, adding `… N more episodes not shown`.

### 13.7 cli.mjs
- `rebuild [--days 30] [--yes]`: scans transcripts (`*.jsonl`, mtime in the window) in
  `<claudeHome>/projects/<encoded>` and in sibling folders starting with `<encoded>-` whose first record `cwd` is
  under root. Never touches an episode that is `reflected` or cited by a lesson or fix. Headless
  transcript → its episodes get `noise: true`. Otherwise `buildEpisode`, write it, and mark other
  episodes of the same session `noise: true`. Episodes whose transcript is gone are kept; if `isNoise`, they get
  `noise: true`. Without `--yes` only prints the counts. With `--yes` first copies `episodes/` to
  `backups/<timestamp>/episodes/`. Last line: `rebuilt N, noise M, kept K, backup <path>`.
- `status`: ignores noise episodes in counts, health and KPI (`KPI mistakes/session`), prints
  `noise: M episodes`, and warns when `<root>/.git` is a file (linked worktree: other worktrees have their own memory).
- `hooksRegistered` is also true when `claudeHome/skills/<self-improve|project-memory>/hooks/hooks.json` exists (B7).

### 13.8 session-start.mjs
Counts only non-noise, unreflected episodes with an `isMistake` signal; when ≥3 the text is
`N sessions with mistakes not reviewed yet → /self-improve audit`.
Output is one JSON object:
`{"systemMessage": "<nudge or mismatch line>", "hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": "<all lines>"}}`.
`systemMessage` is what the user sees (plain stdout reaches only the model); leave it out when there is no nudge or
mismatch. The untrusted-memory line goes in both. additionalContext keeps the 1 KB limit.

### 13.9 Corrections after the first run on real data
- `cmdSummary`: heredoc bodies are skipped, not the rest of the command. Segments starting with cat, echo, printf, head,
  tail, sleep, mkdir, ls, pwd, wc or date only count when nothing else is there.
- `isMistake`: `retry` of an `mcp__*` tool is false.
- `<pasted_content>` blocks are removed before text counts as the user's words.
- New first error class `missing_module` (`ModuleNotFoundError` used to match ENOTFOUND and count as network).
- Traceback hints use the last line. Command sequences also leave out mkdir, rm, cd and bare interpreters.
- `rebuild`: when a session's transcript is gone, its episode with the most `parsed_lines` stays, the others become noise.
