# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-30

Based on project-memory 1.0.0.

### Added

- `audit [--days 30]`: the improvement loop. Collects findings across sessions with a script, then the model diagnoses causes, proposes the cheapest fix, and checks earlier fixes against a baseline.
- `rebuild [--days 30]`: re-reads this project's past transcripts into clean episodes. Shows counts first, and backs up episodes before `--yes` applies them.
- Fix log: approved fixes are recorded with their evidence, so later audits can show whether a mistake went down.
- Subagent capture: errors and commands from subagent transcripts are recorded.
- Prompts: human-typed prompts are stored, scrubbed, for repeated-task detection. Turn off with `store_prompts: false`.

### Changed

- A lesson with evidence from several sessions counts all of them, so a proven one becomes a rule at once.
- The session-start reminder is sent as a message to the user, not only to the model.

### Fixed

- Each new session imported the whole Task Splitter log again and stored it as signals.
- After 20 other sessions, a session was read again from the start and recorded twice.
- Automated `claude -p` runs were recorded as if they were the user's sessions.
- Pasted text was treated as the user's own words.
- `reflect` showed routine log lines before real mistakes and ignored its size limit.
- Command names hid the real tool (`uv run` is now `uv run pytest`) or were shell fragments.
- Python's `ModuleNotFoundError` was classed as a network error.
- `init` said the hooks were missing for a skills-folder install.
- With the manual (linked) install, every script exited silently without doing anything.
