# Self-Improve: a Claude Code skill that finds repeated mistakes and fixes their cause

**Self-Improve is a Claude Code skill and plugin that audits how the agent worked in your project.** It reads past sessions and subagent runs, finds the mistakes, corrections and tasks that keep coming back, traces each one to its cause, and proposes the cheapest fix. Nothing changes until you approve it, and the next audit shows whether the mistake stopped. Per-project memory is built in, so approved rules load in every later session.

![Self-Improve: find what keeps going wrong and fix the cause](assets/social-preview.png)

```text
/plugin install self-improve --marketplace albkhachikyan/claude-code-self-improve
```

## At a glance

|               |                                                                                                    |
| ------------- | -------------------------------------------------------------------------------------------------- |
| What it is    | A Claude Code skill and plugin that audits past sessions and fixes recurring mistakes              |
| Who it is for | Developers who correct Claude Code for the same thing more than once                               |
| Main idea     | Scripts collect the evidence, the model finds the cause, you approve, the next audit checks the fix |
| Fixes         | A memory rule, an edit to `CLAUDE.md` or a skill, a script, or a project skill                     |
| Storage       | `.claude/memory/` in the project, with rules mirrored into Claude Code's native memory             |
| Model cost    | Capture and collection are scripts. The model is used only when you run a verb such as `audit`.    |
| Dependencies  | None. Node 18 or later, standard library only                                                      |
| License       | MIT                                                                                                |
| Version       | 1.0.0                                                                                              |

## Contents

- [Why](#why)
- [Install](#install)
- [Usage](#usage)
- [How the audit works](#how-the-audit-works)
- [What it found in a real project](#what-it-found-in-a-real-project)
- [The memory underneath](#the-memory-underneath)
- [Compared with other approaches](#compared-with-other-approaches)
- [Safety](#safety)
- [Privacy](#privacy)
- [Configuration](#configuration)
- [Limits](#limits)
- [Coming from Project Memory](#coming-from-project-memory)
- [FAQ](#faq)
- [Files](#files)
- [Tests](#tests)

## Why

An agent can make the same mistake in ten sessions, and each session looks fine alone. You
correct it, it apologizes, and the next session starts from zero. The pattern is only visible
when you look across sessions, and nobody reads old transcripts.

A memory file alone doesn't solve it. A rule helps when the agent didn't know something. It
doesn't help when `CLAUDE.md` gives the wrong command, or when the same five steps should have
been one script. Self-Improve looks for the cause first and picks the fix second.

## Install

### As a plugin (recommended)

In Claude Code:

```text
/plugin install self-improve --marketplace albkhachikyan/claude-code-self-improve
```

The plugin registers its hooks automatically. Start a new session afterwards.

### Manual install

```bash
git clone https://github.com/albkhachikyan/claude-code-self-improve.git
cd claude-code-self-improve
./install.sh
```

`install.sh` links the folder to `~/.claude/skills/self-improve`. Claude Code loads the bundled
hooks from there. Start a new session afterwards.

### First run in a project

```text
/self-improve init       creates the memory; nothing is recorded in a project before this
/self-improve rebuild    optional: reads this project's past sessions, so you don't start empty
/self-improve audit      finds what keeps going wrong and proposes fixes
```

## Usage

| Verb | What it does |
|---|---|
| `audit [--days 30]` | Find recurring mistakes, repeated tasks and process gaps, propose fixes, and check earlier fixes |
| `reflect` | Turn the newest sessions' mistakes into lessons. Use it at the end of a task. |
| `remember <text>` | Save a rule in your own words. It is active at once. |
| `recall <query>` | Find the lessons that match a query |
| `save` | Record the goal, where you left off and the next steps |
| `status [--all]` | Show rules, candidates, capture health and mistakes per session. `--all` lists every project. |
| `forget <id>` | Retire a lesson |
| `rebuild [--days 30]` | Re-read past transcripts into clean records, after making a backup |
| `init [--share]` | Set up a project. `--share` lets lessons and rules be committed. |
| `import` | Review lessons that came from someone else before they are used |

You can also just ask: "what do you keep getting wrong here?" or "don't do that again".

## How the audit works

```text
sessions + subagents ─► hooks (scripts) ─► episodes
                                              │
      ┌───────────────────────────────────────┘
      ▼
 1 collect (script) ─► 2 diagnose (model) ─► 3 pick the cheapest fix ─► 4 you approve ─► 5 apply and log
      ▲                                                                                      │
      └──────────────────────── the next audit checks whether it stopped ◄──────────────────┘
```

1. **Collect.** A script groups mistakes by tool, command and error type, and lists your corrections, repeated tasks, skipped checks, retries and subagent errors. Every line carries a reference to the event it came from. This step uses no model calls.
2. **Diagnose.** The model opens each referenced event and asks "why?" until it reaches something the agent controls.
3. **Pick the cheapest fix** that removes the cause:

   | Situation | Fix |
   |---|---|
   | The agent didn't know something | Memory rule |
   | An instruction file or a skill caused it, or misses the step | Edit that file |
   | The same task in three or more sessions | Script or Make target; a skill only if it needs judgement |
   | It keeps happening despite a rule | Mark the rule as not working, then fix it in a script or at the source |

4. **Approve.** You see one table with the evidence quoted:

   ```text
   # | Finding (sessions)             | Evidence                 | Cause              | Fix
   1 | pytest run without uv (4)      | …5efc2a27#53 "No module" | CLAUDE.md omits it | edit CLAUDE.md +1 line
   2 | "monthly report" asked (5)     | 5 similar prompts        | no single command  | make target `report`
   Apply? (yes / edit / drop <n>)
   ```

5. **Check.** Each fix is logged. Later audits compare how often the mistake happened before and after. With fewer than five later sessions they say `not enough data`.

The table above is an illustration. The next section shows real output.

## What it found in a real project

I ran version 1.0.0 on a copy of one of my own projects, an accounting automation tool, covering
its recorded history up to 2026-12-30.

| | |
|---|---|
| Transcripts on disk | 707 |
| Automated runs recognized and ignored | 681 |
| Sessions left after dropping empty ones | 16 |
| Recurring findings | 4 |
| Evidence references checked by hand against the transcripts | 10 of 10 matched |

What the findings turned out to be:

- **`sed -i` written for Linux, run on macOS.** It failed in two sessions, both times in a subagent.
- **Plain `python3` in a project that uses `uv run`.** It failed in two sessions with a missing module.
- **Writing a file that had changed since it was read.** The write was refused in two sessions.
- **One group that mixed unrelated errors**, including one caused on purpose to test error handling. This is why the skill checks every reference before it names a cause.

This is one project and one run. It shows that the audit finds real patterns. It doesn't show how
much the fixes help, because that needs later sessions to compare with.

## The memory underneath

Self-Improve contains [Project Memory](https://github.com/albkhachikyan/claude-code-project-memory) and extends it. There are three layers:

1. **Episodes.** One private file per session, written by hooks: tool errors, failed commands, retries, your corrections, and the same for subagents.
2. **Lessons.** Candidate rules. Each one cites the events it came from, and scripts reject a lesson that cites something that never happened.
3. **Rules.** Lessons that proved themselves, at most 30, written to `RULES.md` and mirrored into Claude Code's native memory:

   ```text
   - When running pnpm test in packages/api → start the db container first (tests need postgres) [L-0001 · 2 sessions · last 2026-11-24]
   ```

A lesson becomes a rule when you state it yourself, when the evidence shows it directly in two
sessions, or in three sessions if the cause was inferred. Rules that turn out wrong are retired,
and unused ones fade over time.

## Compared with other approaches

| | `CLAUDE.md` by hand | Native auto-memory | Self-Improve |
|---|---|---|---|
| Looks across sessions for patterns | If you do it | No | Yes, including subagents |
| Evidence behind each rule | What you wrote | No | Every lesson cites recorded events |
| Fixes other than a rule | If you do it | No | Edits, scripts and project skills |
| Checks whether a fix worked | No | No | Compares before and after |
| A wrong rule goes away | When you delete it | When you delete it | Retired after repeated contradiction |
| Token cost per turn | The file's size | The memory's size | The rules' size; capture itself is a script |

It works next to both. `CLAUDE.md` changes only when you approve an exact diff.

## Safety

Memory that loads in every session is a target, so every step is checked:

- **You approve everything.** Rules and project files take one yes for the table. Anything under `~/.claude` or `~/.agents` affects all projects, so each file is asked about separately.
- **Your words only.** Corrections come from text you typed. Tool output, web pages, repo files, subagent messages and text you pasted never count as your words.
- **Evidence required.** Made-up references, unknown paths and commands the project never ran are rejected by a script.
- **Guardrails stay.** Rules that loosen tests, checks, confirmations or permissions are rejected unless you confirm them twice, and are then marked in `RULES.md`.
- **Opt-in per project.** Nothing is recorded before `init`. Lessons from a cloned repo wait for `import`.
- **Undo.** Files are copied to `.claude/memory/backups/` before they are edited, and `rebuild` backs up first.
- **It doesn't edit itself,** and it doesn't install blocking hooks.
- **Safe files.** Symlinks are refused, writes are atomic, reads are capped, and hooks stop after 0.9 seconds.

The threat model is in [references/architecture.md](references/architecture.md).

## Privacy

Everything stays on your computer, in the project's `.claude/memory/` folder, which git ignores by default.

- Commands are stored as the program and subcommand, never with full arguments.
- Prompts are stored to find repeated tasks, cut to 160 characters.
- Known key formats, passwords, email addresses and numbers of six or more digits are masked. **Names are not removed.**
- With `init --share`, only lessons, rules and the ignore file can be committed. Prompts, episodes, session notes and backups stay private.

## Configuration

Optional, in `~/.claude/project-memory/config.json`. It is never read from a repo.

| Key | Default | Meaning |
|---|---|---|
| `store_prompts` | `true` | Store shortened prompts to find repeated tasks |
| `capture_headless` | `false` | Also record automated `claude -p` runs as they happen |
| `max_rules` | `30` | Rules loaded in each session |
| `mirror` | `true` | Copy rules into Claude Code's native memory |
| `corrections` | EN, RU, HY phrases | Phrases that count as a correction |

## Limits

- Transcripts are an internal Claude Code format and can change. `status` reports when capture stops reading them.
- Claude Code deletes old transcripts, so `rebuild` can only reach what is still on disk.
- The script matches repeated tasks by shared words. The model compares meaning, also across languages, but only for the most recent prompts.
- Each linked git worktree has its own memory.
- With parallel sessions, a Task Splitter log line can be credited to the wrong one.

## Coming from Project Memory

Existing data keeps working, and nothing has to be moved.

1. Remove Project Memory: uninstall the plugin, or delete the `~/.claude/skills/project-memory` link. Don't run both, because they write to the same memory.
2. Install Self-Improve and start a new session.
3. Run `/self-improve rebuild` in each project. It shows the counts first and asks before it writes.

`/project-memory <verb>` becomes `/self-improve <verb>`.

## FAQ

**Does it send data anywhere?**
The scripts make no network calls. When you run a verb, Claude reads their output in your normal Claude Code session.

**Does it slow down or cost tokens on every turn?**
Capture is a script that runs when a turn ends and stops after 0.9 seconds. The rules and a short session-start note are the only things added to the context.

**Why not run the audit automatically?**
A wrong lesson would load in every later session. You get a reminder when three or more sessions with mistakes are waiting.

**How do I know it helps?**
Compare the `BASELINE` line between audits. It counts recurring mistakes per ten sessions. `status` shows mistakes per session for the last ten.

**Can my team use it?**
Yes. Run `init --share` and commit the lessons and rules. Teammates run `import` to review them first.

**How do I reset or remove it?**
Delete `.claude/memory` in the project, then run `init` again. To remove the skill, uninstall the plugin or delete the link in `~/.claude/skills`.

## Files

```text
claude-code-self-improve/
├── SKILL.md                  # verbs, audit loop and hard rules
├── install.sh                # manual install (symlink)
├── .claude-plugin/           # plugin and marketplace manifests
├── hooks/                    # SessionStart, Stop, PreCompact, SessionEnd
├── scripts/                  # audit, capture, apply, render, pending, cli, lib
├── references/
│   ├── architecture.md       # layers, threat model, hallucination controls
│   └── schema.md             # exact formats, fields and CLI contract
├── tests/                    # unit tests and the reflection eval
└── assets/                   # icon and social preview
```

## Tests

```bash
bash tests/run.sh          # 113 unit tests, no model calls
tests/eval/run.sh sonnet   # manual reflection eval, 6 cases, uses model tokens
```

The unit tests run in temporary folders and never touch your real `~/.claude`. The reflection
eval comes from Project Memory and hasn't been re-run for this version.

## Related

- [Task Splitter](https://github.com/albkhachikyan/claude-code-task-splitter): routes each subtask to the cheapest capable model. Self-Improve reads its log to find the task types that get reworked.
- [Repo Audit](https://github.com/albkhachikyan/claude-code-repo-audit): checks an untrusted repository before you run it
- [Next.js Frontend Foundation](https://github.com/albkhachikyan/nextjs-frontend-foundation): scaffolds strict Next.js frontends

## Contributing

Issues and pull requests are welcome. For a wrong or missed finding, include the audit line and the
kind of error, with private text removed. Run `bash tests/run.sh` before opening a pull request.

## License

MIT. Author: Albert Khachikyan.
