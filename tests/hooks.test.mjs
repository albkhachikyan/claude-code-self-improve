import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeSandbox, runNode, hook, seedEpisode, fixtureTranscript } from './helpers.mjs';

const context = (r) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
const has = (n) => fs.existsSync(hook(n));
const hookInput = (sb, extra = {}) => JSON.stringify({ session_id: 'abcd1234', cwd: sb.proj, hook_event_name: 'x', ...extra });

test('stop.mjs exits 0 silently on valid, invalid and empty stdin', { skip: !has('stop.mjs') }, async () => {
  const sb = await makeSandbox();
  try {
    const valid = runNode(sb, hook('stop.mjs'), [], { input: hookInput(sb, { transcript_path: fixtureTranscript(sb) }) });
    assert.equal(valid.code, 0);
    assert.equal(valid.out, '');
    assert.ok(fs.readdirSync(path.join(sb.memDir, 'episodes')).length >= 1);
    for (const input of ['{not json', '', 'null', '[1,2]']) {
      const r = runNode(sb, hook('stop.mjs'), [], { input });
      assert.equal(r.code, 0, `input ${JSON.stringify(input)}`);
      assert.equal(r.out, '');
    }
  } finally { sb.cleanup(); }
});

test('pre-compact.mjs exits 0 silently, --end marks the episode ended', { skip: !has('pre-compact.mjs') }, async () => {
  const sb = await makeSandbox();
  try {
    const r = runNode(sb, hook('pre-compact.mjs'), ['--end'], { input: hookInput(sb, { transcript_path: fixtureTranscript(sb) }) });
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    const f = fs.readdirSync(path.join(sb.memDir, 'episodes'))[0];
    assert.ok(JSON.parse(fs.readFileSync(path.join(sb.memDir, 'episodes', f), 'utf8')).ended);
    assert.equal(runNode(sb, hook('pre-compact.mjs'), [], { input: '' }).code, 0);
  } finally { sb.cleanup(); }
});

test('session-start prints nothing without a memory folder', { skip: !has('session-start.mjs') }, async () => {
  const sb = await makeSandbox({ init: false });
  try {
    const r = runNode(sb, hook('session-start.mjs'), [], { input: hookInput(sb) });
    assert.equal(r.code, 0);
    assert.equal(r.out.trim(), '');
  } finally { sb.cleanup(); }
});

test('session-start prints the untrusted line for an unreviewed memory folder', { skip: !has('session-start.mjs') }, async () => {
  const sb = await makeSandbox({ init: false });
  try {
    fs.mkdirSync(sb.memDir, { recursive: true });
    fs.writeFileSync(path.join(sb.memDir, 'lessons.jsonl'), '');
    const r = runNode(sb, hook('session-start.mjs'), [], { input: hookInput(sb) });
    assert.equal(r.code, 0);
    const out = JSON.parse(r.stdout);
    assert.match(context(r), /not reviewed on this machine.*NOT loaded/);
    assert.equal(out.systemMessage, context(r));
    assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.ok(context(r).split('\n').length === 1);
  } finally { sb.cleanup(); }
});

test('session-start trusted: < 1000 bytes with a facts line', { skip: !has('session-start.mjs') }, async () => {
  const sb = await makeSandbox();
  try {
    seedEpisode(sb, { id: '2026-11-24-aaaaaaaa', session: 'aaaaaaaa-1', commands: [{ cmd: 'pnpm test', kind: 'test', exit: 1 }, { cmd: 'pnpm lint', kind: 'lint', exit: 0 }] });
    const r = runNode(sb, hook('session-start.mjs'), [], { input: hookInput(sb) });
    assert.equal(r.code, 0);
    assert.ok(Buffer.byteLength(context(r)) <= 1000, `${Buffer.byteLength(context(r))} bytes`);
    assert.match(context(r), /facts: last test `pnpm test` → exit 1/);
    assert.equal(JSON.parse(r.stdout).systemMessage, undefined);
  } finally { sb.cleanup(); }
});

test('session-start on a hash mismatch omits state notes and warns', { skip: !has('session-start.mjs') }, async () => {
  const sb = await makeSandbox();
  try {
    const stateFile = path.join(sb.memDir, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ v: 1, notes: { goal: 'INJECTED-GOAL from a pulled commit' } }));
    fs.appendFileSync(path.join(sb.memDir, 'lessons.jsonl'), JSON.stringify({ id: 'L-0099', status: 'rule', trigger: 'x', rule: 'y' }) + '\n');
    const r = runNode(sb, hook('session-start.mjs'), [], { input: hookInput(sb) });
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.out, /INJECTED-GOAL/);
    assert.match(context(r), /memory changed outside project-memory/);
    assert.match(JSON.parse(r.stdout).systemMessage, /memory changed outside project-memory/);
  } finally { sb.cleanup(); }
});

test('session-start nudges at 3 sessions with real mistakes, ignoring noise and expected errors', async () => {
  const sb = await makeSandbox();
  try {
    const bad = [{ type: 'user_correction', text: 'no, use pnpm' }];
    const grep = [{ type: 'tool_error', tool: 'Bash', class: 'exit_code', exit: 1, cmd: 'grep' }];
    const seed = (n, signals) => seedEpisode(sb, { id: `2026-11-2${n}-aaaaaaa${n}`, session: `aaaaaaa${n}`, signals, commands: [{ cmd: 'ls' }] });
    const run = () => runNode(sb, hook('session-start.mjs'), [], { input: hookInput(sb) });
    seed(1, bad);
    seed(2, bad);
    seed(3, grep);
    assert.equal(run().out, '');
    seed(4, bad);
    const r = run();
    const line = '3 sessions with mistakes not reviewed yet → /self-improve audit';
    assert.equal(JSON.parse(r.stdout).systemMessage, line);
    assert.equal(context(r), line);
  } finally { sb.cleanup(); }
});

test('init --share never shares state.json or episodes', async () => {
  const sb = await makeSandbox({ init: false });
  try {
    const { init: initFn } = await import('../scripts/cli.mjs');
    initFn({ cwd: sb.proj, share: true });
    const ignore = fs.readFileSync(path.join(sb.memDir, '.gitignore'), 'utf8').split('\n');
    assert.ok(ignore.includes('state.json') && ignore.includes('episodes/'), ignore.join(','));
    assert.ok(ignore.includes('fixes.jsonl') && ignore.includes('backups/'), ignore.join(','));
  } finally { sb.cleanup(); }
});
