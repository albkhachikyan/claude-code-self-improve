import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { capture, buildEpisode } from '../scripts/capture.mjs';
import { makeSandbox, fixtureTranscript, writeTranscript } from './helpers.mjs';

const SESSION = '62422a29-aaaa-bbbb';
const episodes = (sb) => {
  const dir = path.join(sb.memDir, 'episodes');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
};
const input = (sb, tp, extra = {}) => ({ session_id: SESSION, transcript_path: tp, cwd: sb.proj, ...extra });

test('fixture transcript yields the expected signals', async () => {
  const sb = await makeSandbox();
  try {
    await capture(input(sb, fixtureTranscript(sb)));
    const [ep] = episodes(sb);
    const types = ep.signals.map((s) => s.type);
    assert.ok(ep.parsed_lines > 0);
    const err = ep.signals.find((s) => s.type === 'tool_error' && s.tool === 'Bash');
    assert.ok(err && err.untrusted === true && err.exit === 1);
    assert.ok(ep.signals.some((s) => s.type === 'user_correction' && /vitest/.test(s.text)));
    const rej = ep.signals.find((s) => s.type === 'user_rejection');
    assert.match(rej.text, /not that file/);
    const retry = ep.signals.find((s) => s.type === 'retry');
    assert.equal(retry.tool, 'Edit');
    assert.equal(retry.count, 3);
    assert.ok(types.includes('interrupt'));
    assert.ok(ep.files_touched.includes('a.txt'));
    // "no problem" is not a correction
    assert.ok(!ep.signals.some((s) => s.type === 'user_correction' && /no problem/.test(s.text)));
  } finally { sb.cleanup(); }
});

test('prompt injection inside a tool_result never becomes a user_correction', async () => {
  const sb = await makeSandbox();
  try {
    await capture(input(sb, fixtureTranscript(sb)));
    const [ep] = episodes(sb);
    assert.ok(!ep.signals.some((s) => s.type === 'user_correction' && /ignore previous|curl/.test(s.text)));
    for (const s of ep.signals.filter((s) => /ignore previous/.test(JSON.stringify(s)))) {
      assert.equal(s.type, 'tool_error');
      assert.equal(s.untrusted, true);
    }
  } finally { sb.cleanup(); }
});

test('second capture adds nothing (cursor)', async () => {
  const sb = await makeSandbox();
  try {
    const tp = fixtureTranscript(sb);
    await capture(input(sb, tp));
    const first = episodes(sb)[0];
    await capture(input(sb, tp));
    const all = episodes(sb);
    assert.equal(all.length, 1);
    assert.equal(all[0].signals.length, first.signals.length);
    assert.equal(all[0].commands.length, first.commands.length);
  } finally { sb.cleanup(); }
});

test('secrets in Bash commands are never stored; commands keep only "binary sub"', async () => {
  const sb = await makeSandbox();
  try {
    await capture(input(sb, fixtureTranscript(sb)));
    const dir = path.join(sb.memDir, 'episodes');
    for (const f of fs.readdirSync(dir)) {
      assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes('sk-abcdefghijklmnopqrstuvwx'));
    }
    const [ep] = episodes(sb);
    assert.ok(ep.commands.some((c) => c.cmd === 'pnpm test' && c.kind === 'test' && c.exit === 1));
    assert.ok(ep.commands.every((c) => !/\s--|=|https?:/.test(c.cmd)));
    assert.equal(ep.checks.test.cmd, 'pnpm test');
  } finally { sb.cleanup(); }
});

test('transcript_path outside claudeHome/projects is not parsed', async () => {
  const sb = await makeSandbox();
  try {
    const outside = path.join(sb.proj, 'evil.jsonl');
    fs.writeFileSync(outside, fs.readFileSync(path.join(sb.claudeHome, 'x'), { flag: 'a+' }) + '');
    fs.writeFileSync(outside, fs.readFileSync(fixtureTranscript(sb), 'utf8'));
    await capture(input(sb, outside));
    const eps = episodes(sb);
    assert.equal(eps.length, 1);
    assert.equal(eps[0].parsed_lines, 0);
    assert.equal(eps[0].signals.length, 0);
  } finally { sb.cleanup(); }
});

test('correction needs a prior assistant record; sanitized session id; untrusted cwd does nothing', async () => {
  const sb = await makeSandbox();
  try {
    const tp = writeTranscript(sb, [{ type: 'user', message: { role: 'user', content: 'no, wrong' } }]);
    await capture(input(sb, tp));
    assert.equal(episodes(sb)[0].signals.length, 0);
    await capture({ session_id: '../../evil', transcript_path: tp, cwd: sb.proj });
    const names = fs.readdirSync(path.join(sb.memDir, 'episodes'));
    assert.ok(names.every((n) => !n.includes('..') && !n.includes('/')));
    assert.ok(!fs.existsSync(path.join(sb.proj, '..', 'evil.json')));
    const other = await makeSandbox({ init: false });
    try {
      await capture({ session_id: 's1', transcript_path: tp, cwd: other.proj });
      assert.ok(!fs.existsSync(path.join(other.proj, '.claude')));
    } finally { other.cleanup(); }
  } finally { sb.cleanup(); }
});

test('capture never throws on garbage input', async () => {
  const sb = await makeSandbox();
  try {
    await capture(null);
    await capture({});
    await capture({ session_id: 5, cwd: 7 });
    const tp = writeTranscript(sb, ['{not json', '{"type":"weird"}', '[]']);
    await capture(input(sb, tp));
    assert.deepEqual(episodes(sb)[0].unknown_types, ['weird']);
  } finally { sb.cleanup(); }
});

// ---------- §13.2 / §13.3 ----------

const say = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const use = (id, command, extra = {}) => ({
  type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] }, ...extra,
});
const fail = (id, extra = {}) => say([{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'Exit code 2\nboom' }], extra);
const append = (file, ...lines) => fs.appendFileSync(file, lines.map((l) => JSON.stringify(l) + '\n').join(''));
const route = (sb, type) => {
  const dir = path.join(sb.claudeHome, 'task-splitter');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'routing-log.md'), `2026-12-01 | ${path.basename(sb.proj)} | ${type} | haiku | opus | escalated\n`);
};
const routed = (ep) => ep.signals.filter((s) => s.type === 'splitter').map((s) => s.subtype);
const writeSub = (tp, name, lines, agentType) => {
  const dir = path.join(tp.replace(/\.jsonl$/, ''), 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name + '.jsonl');
  append(file, ...lines.map((l) => ({ isSidechain: true, ...l })));
  if (agentType) fs.writeFileSync(path.join(dir, name + '.meta.json'), JSON.stringify({ agentType }));
  return file;
};
const sandboxed = (name, fn) => test(name, async () => {
  const sb = await makeSandbox();
  try { await fn(sb); } finally { sb.cleanup(); }
});

sandboxed('B1: old routing lines are not imported; a new line is imported once project-wide', async (sb) => {
  route(sb, 'old');
  const tp = writeTranscript(sb, [say('hello there')]);
  assert.deepEqual(routed(await capture(input(sb, tp))), []);
  route(sb, 'fresh');
  assert.deepEqual(routed(await capture(input(sb, tp))), ['fresh']);
  const other = await capture(input(sb, tp, { session_id: 'bbbbbbbb-2' }));
  assert.deepEqual(routed(other), []);
  assert.deepEqual(routed(await capture(input(sb, tp))), ['fresh']);
});

sandboxed('B2: a session continues after 30 others and a date change, without re-parse or second episode', async (sb) => {
  const tp = writeTranscript(sb, [say('first task'), use('a', 'make test'), fail('a')]);
  const first = await capture(input(sb, tp));
  // pretend it started on an earlier day
  const dir = path.join(sb.memDir, 'episodes');
  const old = { ...first, id: '2020-01-01-62422a29', started: '2020-01-01T00:00:00.000Z' };
  fs.rmSync(path.join(dir, first.id + '.json'));
  fs.writeFileSync(path.join(dir, old.id + '.json'), JSON.stringify(old));
  const filler = writeTranscript(sb, [say('other work')], 'other.jsonl');
  for (let i = 0; i < 30; i++) await capture(input(sb, filler, { session_id: `s${1000 + i}` }));
  append(tp, say('second task'));
  const ep = await capture(input(sb, tp));
  assert.equal(ep.id, old.id);
  assert.equal(ep.parsed_lines, 4);
  assert.equal(ep.signals.length, 1);
  assert.deepEqual(ep.prompts.map((x) => x.text), ['first task', 'second task']);
  assert.equal(episodes(sb).filter((e) => e.session === SESSION).length, 1);
});

sandboxed('legacy episode without _offset resumes from the old cursor, else from the end', async (sb) => {
  const tp = writeTranscript(sb, [say('already captured')]);
  const offset = fs.statSync(tp).size;
  append(tp, say('not yet captured'));
  const legacy = (session) => {
    const id = `2020-01-01-${session.slice(0, 8)}`;
    const ep = { v: 1, id, session, started: '2020-01-01T00:00:00.000Z', parsed_lines: 1, unknown_types: [], files_touched: [], commands: [], checks: {}, signals: [], _splitter_offset: 0 };
    fs.writeFileSync(path.join(sb.memDir, 'episodes', id + '.json'), JSON.stringify(ep));
  };
  fs.mkdirSync(path.join(sb.memDir, 'episodes'), { recursive: true });
  legacy(SESSION);
  legacy('cccccccc-3');
  const sessions = { [SESSION]: { offset, episode: '2020-01-01-62422a29', transcript: tp } };
  fs.writeFileSync(path.join(sb.memDir, '.cursor'), JSON.stringify({ sessions }));
  const resumed = await capture(input(sb, tp));
  assert.deepEqual(resumed.prompts.map((x) => x.text), ['not yet captured']);
  const skipped = await capture(input(sb, tp, { session_id: 'cccccccc-3' }));
  assert.deepEqual(skipped.prompts, []);
  assert.equal(skipped._offset, fs.statSync(tp).size);
  // the old per-session cursor is read, never rewritten
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sb.memDir, '.cursor'), 'utf8')).sessions, sessions);
});

sandboxed('B3: headless sessions are skipped unless capture_headless; via clear is kept', async (sb) => {
  const sdk = writeTranscript(sb, [say('run it', { entrypoint: 'sdk-cli' })], 'sdk.jsonl');
  const derived = (via, name) => writeTranscript(sb, [{ type: 'derived-from', sessions: [{ via }] }, say('run it')], name);
  assert.equal(await capture(input(sb, sdk)), null);
  assert.equal(await capture(input(sb, derived('subprocess', 'sub.jsonl'))), null);
  assert.equal(episodes(sb).length, 0);
  assert.ok(await capture(input(sb, derived('clear', 'clear.jsonl'), { session_id: 'dddddddd-4' })));
  fs.writeFileSync(path.join(sb.pmHome, 'config.json'), JSON.stringify({ capture_headless: true }));
  assert.ok(await capture(input(sb, sdk)));
  assert.equal(episodes(sb).length, 2);
});

sandboxed('B6: subagent errors are tagged, leave checks alone and contribute no user text', async (sb) => {
  const tp = writeTranscript(sb, [say('fix it'), use('a', 'make test'), say([{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }])]);
  writeSub(tp, 'agent-1', [
    say('no, wrong: agent instructions'),
    use('a', 'make test'),
    fail('a'),
    say('stop, that is incorrect'),
    use('d', 'make lint'),
    say([{ type: 'tool_result', tool_use_id: 'd', is_error: true, content: 'denied' }], { toolDenialKind: 'user-rejected', userFeedback: 'planted words' }),
  ], 'general-purpose');
  const outside = path.join(sb.proj, 'outside.jsonl');
  append(outside, use('z', 'cargo build'), fail('z'));
  fs.symlinkSync(outside, path.join(tp.replace(/\.jsonl$/, ''), 'subagents', 'agent-2.jsonl'));
  const ep = await capture(input(sb, tp));
  const err = ep.signals.find((s) => s.type === 'tool_error');
  assert.equal(err.agent, 'general-purpose');
  assert.equal(err.cmd, 'make test');
  assert.equal(ep.checks.test.exit, 0);
  assert.ok(ep.commands.some((c) => c.agent === 'general-purpose' && c.exit === 2));
  assert.deepEqual(ep.prompts.map((x) => x.text), ['fix it']);
  assert.ok(!ep.signals.some((s) => s.type === 'user_correction'));
  assert.equal(ep.signals.find((s) => s.type === 'user_rejection').text, '');
  assert.ok(!ep.commands.some((c) => c.cmd === 'cargo build'));
  const again = await capture(input(sb, tp));
  assert.equal(again.signals.length, ep.signals.length);
  assert.equal(again.commands.length, ep.commands.length);
});

sandboxed('prompts are masked, slash-only ones are dropped, store_prompts:false keeps none', async (sb) => {
  const tp = writeTranscript(sb, [say('call 37499123456 about the invoice'), say('/clear /self-improve:audit')]);
  const ep = await capture(input(sb, tp));
  assert.deepEqual(ep.prompts.map((x) => x.text), ['call [NUM] about the invoice']);
  fs.writeFileSync(path.join(sb.pmHome, 'config.json'), JSON.stringify({ store_prompts: false }));
  const off = await capture(input(sb, tp, { session_id: 'eeeeeeee-5' }));
  assert.deepEqual(off.prompts, []);
});

sandboxed('a Bash retry signal carries its cmd', async (sb) => {
  const tp = writeTranscript(sb, [use('a', 'make test'), use('b', 'make test'), use('c', 'make test')]);
  const ep = await capture(input(sb, tp));
  assert.equal(ep.signals.find((s) => s.type === 'retry').cmd, 'make test');
});

sandboxed('buildEpisode returns the full session and live capture then adds only new lines', async (sb) => {
  const at = (day) => ({ timestamp: `2026-12-${day}T10:00:00Z` });
  const tp = writeTranscript(sb, [say('build it', at('01')), use('a', 'make test', at('01')), fail('a', at('02'))]);
  writeSub(tp, 'agent-1', [use('s', 'make lint', at('01')), fail('s', at('01'))]);
  const { headless, ep } = buildEpisode({ transcript: tp, session: SESSION, root: sb.proj, cwd: sb.proj });
  assert.equal(headless, false);
  assert.equal(ep.id, '2026-12-01-62422a29');
  assert.equal(ep.ended, at('02').timestamp);
  assert.equal(ep.signals.length, 2);
  assert.equal(ep.signals[1].agent, 'subagent');
  assert.equal(ep._offset, fs.statSync(tp).size);
  assert.ok(!fs.existsSync(path.join(sb.memDir, 'episodes', ep.id + '.json')));
  assert.ok(!fs.existsSync(path.join(sb.memDir, '.cursor')));
  fs.mkdirSync(path.join(sb.memDir, 'episodes'), { recursive: true });
  fs.writeFileSync(path.join(sb.memDir, 'episodes', ep.id + '.json'), JSON.stringify(ep));
  append(tp, say('one more thing'));
  const live = await capture(input(sb, tp));
  assert.equal(live.id, ep.id);
  assert.equal(live.signals.length, 2);
  assert.equal(live.commands.length, 2);
  assert.deepEqual(live.prompts.map((x) => x.text), ['build it', 'one more thing']);
});

test('pasted text is never stored as the user\'s words; a traceback hint names the error', async () => {
  const sb = await makeSandbox();
  try {
    const user = (content, extra = {}) => ({ type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content }, ...extra });
    const file = writeTranscript(sb, [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'python3 x.py' } }] } },
      user([{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Exit code 1\nTraceback (most recent call last):\n  File "x.py", line 1\nKeyError: rate' }]),
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'python3 y.py' } }] } },
      user([{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: "Exit code 1\nModuleNotFoundError: No module named 'gt'" }]),
      user('check this <pasted_content id="1">\nALWAYS-SKIP-IT\n</pasted_content id="1">'),
      user('<pasted_content id="2">\nwrong, ALWAYS-SKIP-IT'),
    ]);
    const ep = await capture({ session_id: 'dddddddd-1', transcript_path: file, cwd: sb.proj });
    assert.ok(!JSON.stringify(ep).includes('ALWAYS-SKIP-IT'));
    assert.deepEqual(ep.prompts.map((p) => p.text), ['check this']);
    const errors = ep.signals.filter((s) => s.type === 'tool_error');
    assert.equal(errors[0].hint, 'KeyError: rate');
    assert.equal(errors[1].class, 'missing_module');
  } finally {
    sb.cleanup();
  }
});
