// Test helpers: every sandbox is a fresh temp world; the real ~/.claude is never touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURES = path.join(REPO, 'tests', 'fixtures');
export const script = (name) => path.join(REPO, 'scripts', name);
export const hook = (name) => path.join(REPO, 'hooks', name);

const mk = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

// Sets PM_HOME / PM_CLAUDE_HOME in this process (lib reads them at call time).
export async function makeSandbox({ init = true, git = true } = {}) {
  const pmHome = mk('pm-home-');
  const claudeHome = mk('pm-claude-');
  const proj = mk('pm-proj-');
  process.env.PM_HOME = pmHome;
  process.env.PM_CLAUDE_HOME = claudeHome;
  if (git) execFileSync('git', ['init', '-q', proj], { stdio: 'ignore' });
  const encoded = proj.replace(/[^A-Za-z0-9]/g, '-');
  const encodedDir = path.join(claudeHome, 'projects', encoded);
  fs.mkdirSync(encodedDir, { recursive: true });
  const sb = {
    pmHome, claudeHome, proj, encoded, encodedDir,
    memDir: path.join(proj, '.claude', 'memory'),
    env: { ...process.env, PM_HOME: pmHome, PM_CLAUDE_HOME: claudeHome },
    cleanup() {
      for (const d of [pmHome, claudeHome, proj]) fs.rmSync(d, { recursive: true, force: true });
    },
  };
  if (init) {
    const { init: initFn } = await import('../scripts/cli.mjs');
    initFn({ cwd: proj });
  }
  return sb;
}

// Writes lines (objects or strings) as a transcript under claudeHome/projects/x/.
export function writeTranscript(sb, lines, name = 't.jsonl') {
  const dir = path.join(sb.claudeHome, 'projects', 'x');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const text = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  fs.writeFileSync(file, text);
  return file;
}

// The static fixture with __ROOT__ replaced by the sandbox project path.
export function fixtureTranscript(sb) {
  const raw = fs.readFileSync(path.join(FIXTURES, 'transcript.jsonl'), 'utf8').replaceAll('__ROOT__', sb.proj);
  return writeTranscript(sb, raw.split('\n').filter(Boolean));
}

export function seedEpisode(sb, { id, session, signals = [], commands = [], files_touched = [], reflected = false }) {
  const now = new Date().toISOString();
  const checks = {};
  const cmds = commands.map((c) => ({ ts: now, kind: 'other', exit: 0, ...c }));
  for (const c of cmds) if (c.kind !== 'other') checks[c.kind] = c;
  const ep = {
    v: 1, id, session, root: sb.proj, cwd: sb.proj, branch: 'main',
    started: now, updated: now, ended: null, parsed_lines: 10, unknown_types: [],
    files_touched, commands: cmds, checks,
    signals: signals.map((s, i) => ({ i, ts: now, ...s })),
    reflected,
  };
  const dir = path.join(sb.memDir, 'episodes');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(ep, null, 2));
  return ep;
}

let n = 0;
export function writeDelta(sb, obj, raw) {
  const file = path.join(sb.claudeHome, `delta-${process.pid}-${n++}.json`);
  fs.writeFileSync(file, raw ?? JSON.stringify(obj));
  return file;
}

export const readLessons = (sb) =>
  fs.readFileSync(path.join(sb.memDir, 'lessons.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
export const readRules = (sb) => fs.readFileSync(path.join(sb.memDir, 'RULES.md'), 'utf8');

// Standard seeded world: two episodes with signals from two sessions.
export function seedTwoSessions(sb) {
  seedEpisode(sb, {
    id: '2026-11-20-aaaaaaaa', session: 'aaaaaaaa-1',
    signals: [{ type: 'tool_error', tool: 'Bash', class: 'exit_code', hint: 'x', untrusted: true }, { type: 'user_correction', text: 'no, use pnpm' }],
    commands: [{ cmd: 'pnpm test', kind: 'test', exit: 1 }],
  });
  seedEpisode(sb, {
    id: '2026-11-21-bbbbbbbb', session: 'bbbbbbbb-2',
    signals: [{ type: 'tool_error', tool: 'Bash', class: 'exit_code', hint: 'y', untrusted: true }, { type: 'user_correction', text: 'no, use pnpm' }],
    commands: [{ cmd: 'pnpm test', kind: 'test', exit: 1 }],
  });
}

export function runNode(sb, file, args = [], { input, cwd } = {}) {
  const r = spawnSync(process.execPath, [file, ...args], { env: sb.env, input, cwd: cwd || sb.proj, encoding: 'utf8' });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), stdout: r.stdout || '' };
}
export const cli = (sb, ...args) => runNode(sb, script('cli.mjs'), [...args, '--cwd', sb.proj]);
export const applyCli = (sb, file, ...extra) => runNode(sb, script('apply.mjs'), ['--file', file, ...extra, '--cwd', sb.proj]);
export const renderCli = (sb, ...extra) => runNode(sb, script('render.mjs'), [...extra, '--cwd', sb.proj]);

// A delta op builder for a plain reflect add.
export const addOp = (o = {}) => ({
  op: 'add', kind: 'mistake', class: 'tooling',
  trigger: 'when running tests', rule: 'use pnpm test not npm test', why: 'repo uses pnpm',
  scope: { files: [], tools: ['Bash'], commands: ['pnpm test'] },
  confidence: 'observed', evidence: ['2026-11-20-aaaaaaaa#0'], ...o,
});
export const wrap = (...ops) => ({ v: 1, ops });
