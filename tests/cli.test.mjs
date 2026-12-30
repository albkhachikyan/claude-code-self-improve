import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeSandbox, seedEpisode, cli, runNode, REPO } from './helpers.mjs';

const SID = 'aaaaaaaa-1111';
const user = (sb, text = 'please run the tests', extra = {}) =>
  ({ type: 'user', timestamp: '2026-11-24T10:00:00Z', cwd: sb.proj, message: { role: 'user', content: text }, ...extra });

function put(sb, session, records, dir = sb.encodedDir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${session}.jsonl`);
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

const epDir = (sb) => path.join(sb.memDir, 'episodes');
const names = (sb) => fs.readdirSync(epDir(sb)).sort();
const read = (sb, id) => JSON.parse(fs.readFileSync(path.join(epDir(sb), id + '.json'), 'utf8'));
const seed = (sb, id, session = SID, extra = {}) => seedEpisode(sb, { id, session, commands: [{ cmd: 'old' }], ...extra });
const lastLine = (r) => r.out.trim().split('\n').pop();

async function withSandbox(fn, opts) {
  const sb = await makeSandbox(opts);
  try {
    await fn(sb);
  } finally { sb.cleanup(); }
}

// Every path below a folder with its content, to prove nothing changed.
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort()
  .map((n) => [n, fs.statSync(path.join(dir, n)).isFile() ? fs.readFileSync(path.join(dir, n), 'utf8') : '']);

test('rebuild refuses an untrusted project', () => withSandbox((sb) => {
  put(sb, SID, [user(sb)]);
  const r = cli(sb, 'rebuild', '--yes');
  assert.equal(r.code, 1);
  assert.match(r.out, /refused/);
  assert.ok(!fs.existsSync(path.join(sb.proj, '.claude')));
}, { init: false }));

test('rebuild writes nothing without --yes', () => withSandbox((sb) => {
  put(sb, SID, [user(sb)]);
  seed(sb, '2026-11-20-aaaaaaaa');
  const before = snapshot(sb.memDir);
  const r = cli(sb, 'rebuild', '--days', '9999');
  assert.equal(r.code, 0, r.out);
  assert.equal(lastLine(r), 'would rebuild 1, noise 0, kept 0');
  assert.deepEqual(snapshot(sb.memDir), before);
}));

test('rebuild reuses the oldest id, marks duplicates as noise and backs up first', () => withSandbox((sb) => {
  put(sb, SID, [user(sb)]);
  seed(sb, '2026-11-20-aaaaaaaa');
  seedEpisode(sb, { id: '2026-11-22-aaaaaaaa', session: SID, commands: [{ cmd: 'dup' }] });
  const r = cli(sb, 'rebuild', '--yes');
  assert.equal(r.code, 0, r.out);
  assert.match(lastLine(r), /^rebuilt 1, noise 1, kept 0, backup /);
  assert.equal(read(sb, '2026-11-20-aaaaaaaa').prompts[0].text, 'please run the tests');
  assert.equal(read(sb, '2026-11-22-aaaaaaaa').noise, true);
  const backup = lastLine(r).split('backup ')[1];
  const saved = JSON.parse(fs.readFileSync(path.join(backup, 'episodes', '2026-11-20-aaaaaaaa.json'), 'utf8'));
  assert.equal(saved.commands[0].cmd, 'old');
}));

test('rebuild leaves every episode of a reflected or cited session alone', () => withSandbox((sb) => {
  const cases = { bbbbbbbb: 'reflected', cccccccc: 'lessons.jsonl', dddddddd: 'fixes.jsonl' };
  for (const [sid, how] of Object.entries(cases)) {
    put(sb, sid, [user(sb)]);
    seed(sb, `2026-11-20-${sid}`, sid);
    seed(sb, `2026-11-22-${sid}`, sid, { reflected: how === 'reflected' });
    if (how !== 'reflected') {
      fs.writeFileSync(path.join(sb.memDir, how), JSON.stringify({ id: 'X', evidence: [{ ref: `2026-11-22-${sid}#0` }] }) + '\n');
    }
  }
  const before = snapshot(epDir(sb));
  const r = cli(sb, 'rebuild', '--yes');
  assert.match(lastLine(r), /^rebuilt 0, noise 0, kept 6,/);
  assert.deepEqual(snapshot(epDir(sb)), before);
}));

test('rebuild never follows a symlinked transcript', () => withSandbox((sb) => {
  const real = put(sb, 'elsewhere', [user(sb)], path.join(sb.claudeHome, 'projects', 'other'));
  fs.symlinkSync(real, path.join(sb.encodedDir, `${SID}.jsonl`));
  fs.symlinkSync(path.dirname(real), `${sb.encodedDir}-link`);
  const r = cli(sb, 'rebuild', '--yes');
  assert.match(lastLine(r), /^rebuilt 0,/);
  assert.deepEqual(names(sb), []);
}));

test('rebuild reads sibling folders only when their cwd is inside the project', () => withSandbox((sb) => {
  put(sb, 'bbbbbbbb', [user(sb, 'inside', { cwd: path.join(sb.proj, 'deleted-sub') })], `${sb.encodedDir}-sub`);
  put(sb, 'cccccccc', [user(sb, 'outside', { cwd: `${sb.proj}-other` })], `${sb.encodedDir}-other`);
  cli(sb, 'rebuild', '--yes');
  assert.deepEqual(names(sb), ['2026-11-24-bbbbbbbb.json']);
}));

test('one bad transcript does not stop the rest, and old ones are outside the window', () => withSandbox((sb) => {
  fs.chmodSync(put(sb, 'bbbbbbbb', [user(sb)]), 0);
  put(sb, 'cccccccc', [user(sb)]);
  const old = put(sb, 'dddddddd', [user(sb)]);
  const past = new Date(Date.now() - 40 * 86400000);
  fs.utimesSync(old, past, past);
  const r = cli(sb, 'rebuild', '--yes');
  assert.equal(r.code, 0, r.out);
  const expected = ['2026-11-24-cccccccc.json'];
  // root can read anything, so the chmod proves nothing there
  if (process.getuid?.() === 0) expected.unshift('2026-11-24-bbbbbbbb.json');
  assert.deepEqual(names(sb), expected);
}));

test('rebuild writes no episode for an empty session', () => withSandbox((sb) => {
  put(sb, SID, [{ type: 'summary', cwd: sb.proj }]);
  cli(sb, 'rebuild', '--yes');
  assert.deepEqual(names(sb), []);
}));

test('rebuild marks headless sessions and empty leftovers as noise, keeps the rest', () => withSandbox((sb) => {
  put(sb, SID, [user(sb, 'x', { entrypoint: 'sdk-cli' })]);
  seed(sb, '2026-11-20-aaaaaaaa');
  seedEpisode(sb, { id: '2026-11-20-bbbbbbbb', session: 'bbbbbbbb' }); // gone and empty
  seed(sb, '2026-11-20-cccccccc', 'cccccccc'); // gone but has work
  const r = cli(sb, 'rebuild', '--yes');
  assert.match(lastLine(r), /^rebuilt 0, noise 2, kept 1,/);
  assert.equal(read(sb, '2026-11-20-aaaaaaaa').noise, true);
  assert.equal(read(sb, '2026-11-20-bbbbbbbb').noise, true);
  assert.equal(read(sb, '2026-11-20-cccccccc').noise, undefined);
}));

test('rebuild keeps backups out of an older shared memory', () => withSandbox((sb) => {
  const ignore = path.join(sb.memDir, '.gitignore');
  fs.writeFileSync(ignore, 'episodes/\n');
  cli(sb, 'rebuild', '--yes');
  assert.equal(fs.readFileSync(ignore, 'utf8'), 'episodes/\nbackups/\n');
}));

test('status leaves noise out of counts and KPI', () => withSandbox((sb) => {
  const bad = [{ type: 'user_correction', text: 'no' }];
  seed(sb, '2026-11-20-aaaaaaaa', SID, { signals: bad });
  seedEpisode(sb, { id: '2026-11-21-bbbbbbbb', session: 'b' });
  const r = cli(sb, 'status');
  assert.match(r.out, /episodes: 1, unreflected with mistakes: 1/);
  assert.match(r.out, /noise: 1 episodes/);
  assert.match(r.out, /KPI mistakes\/session: 1$/m);
  assert.doesNotMatch(r.out, /linked worktree/);
}));

test('status warns in a linked worktree', () => withSandbox((sb) => {
  fs.writeFileSync(path.join(sb.proj, '.git'), 'gitdir: /nowhere\n');
  assert.match(cli(sb, 'status').out, /linked worktree/);
}, { git: false }));

test('init sees hooks of an installed skill', () => withSandbox((sb) => {
  assert.match(cli(sb, 'init').out, /hooks: NOT found/);
  const dir = path.join(sb.claudeHome, 'skills', 'self-improve', 'hooks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'hooks.json'), '{}');
  assert.match(cli(sb, 'init').out, /hooks: registered/);
}));

test('rebuild: a session whose transcript is gone keeps only its fullest episode', async () => {
  const sb = await makeSandbox();
  try {
    const seed = (id, lines) => {
      const ep = seedEpisode(sb, { id, session: 'cccccccc-9', commands: [{ cmd: 'make test', kind: 'test', exit: 0 }] });
      const file = path.join(sb.memDir, 'episodes', id + '.json');
      fs.writeFileSync(file, JSON.stringify({ ...ep, parsed_lines: lines }));
      return () => JSON.parse(fs.readFileSync(file, 'utf8')).noise === true;
    };
    const older = seed('2026-12-11-cccccccc', 526);
    const newer = seed('2026-12-18-cccccccc', 531);
    cli(sb, 'rebuild', '--yes');
    assert.equal(older(), true);
    assert.equal(newer(), false);
  } finally {
    sb.cleanup();
  }
});

test('every script runs when the skill folder is a symlink (install.sh)', async () => {
  const sb = await makeSandbox();
  try {
    const link = path.join(sb.claudeHome, 'linked-skill');
    fs.symlinkSync(REPO, link);
    for (const [name, ...args] of [['cli', 'status'], ['audit'], ['pending'], ['render'], ['apply']]) {
      const r = runNode(sb, path.join(link, 'scripts', name + '.mjs'), args);
      assert.notEqual(r.stdout.trim(), '', `${name}.mjs printed nothing`);
    }
  } finally {
    sb.cleanup();
  }
});
