import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { render } from '../scripts/render.mjs';
import { importLessons } from '../scripts/cli.mjs';
import { makeSandbox, readRules, renderCli, cli } from './helpers.mjs';

const lessonsFile = (sb) => path.join(sb.memDir, 'lessons.jsonl');
// Writes lessons directly and re-blesses the hash through import --accept.
function putLessons(sb, rows) {
  fs.writeFileSync(lessonsFile(sb), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  importLessons({ cwd: sb.proj, accept: true });
}
const lesson = (n, o = {}) => ({
  id: 'L-' + String(n).padStart(4, '0'), kind: 'preference', trigger: `when doing thing ${n}`, rule: `do it way ${n}`, why: `because ${n}`,
  scope: { files: [], tools: [], commands: [] }, tags: [], class: 'preference', confidence: 'user', evidence: [],
  helpful: 1, harmful: 0, ineffective: 0, created: new Date().toISOString(), created_session: 'user', last_seen: new Date().toISOString(),
  status: 'rule', source: 'user', origin: 'local', flags: [], retired_reason: null, ...o,
});
const nativeDir = (sb) => path.join(sb.encodedDir, 'memory');

test('RULES.md header and 30-rule cap', async () => {
  const sb = await makeSandbox();
  try {
    putLessons(sb, Array.from({ length: 40 }, (_, i) => lesson(i + 1)));
    const md = readRules(sb);
    assert.equal(md.split('\n')[0], '# Project rules (project-memory)');
    assert.equal(md.split('\n').filter((l) => l.startsWith('- ')).length, 30);
  } finally { sb.cleanup(); }
});

test('suffixes (hypothesis) and (stale?)', async () => {
  const sb = await makeSandbox();
  try {
    putLessons(sb, [
      lesson(1, { source: 'reflect', confidence: 'inferred', helpful: 3, created_session: 's1', evidence: [{ ref: 'e#0', session: 's1' }] }),
      lesson(2, { scope: { files: ['gone/file.ts'], tools: [], commands: [] } }),
    ]);
    const md = readRules(sb);
    assert.match(md, /L-0001[^\n]*\(hypothesis\)/);
    assert.match(md, /L-0002[^\n]*\(stale\?\)/);
  } finally { sb.cleanup(); }
});

test('mirror writes project-rules.md with frontmatter; MEMORY.md has one marker and keeps other lines', async () => {
  const sb = await makeSandbox();
  try {
    fs.mkdirSync(nativeDir(sb), { recursive: true });
    fs.writeFileSync(path.join(nativeDir(sb), 'MEMORY.md'), '- [Other](other.md) — unrelated\n');
    putLessons(sb, [lesson(1)]);
    for (let i = 0; i < 3; i++) render({ cwd: sb.proj });
    const pr = fs.readFileSync(path.join(nativeDir(sb), 'project-rules.md'), 'utf8');
    assert.match(pr, /^---\nname: project-rules\n/);
    assert.match(pr, /type: feedback/);
    assert.match(pr, /L-0001/);
    const idx = fs.readFileSync(path.join(nativeDir(sb), 'MEMORY.md'), 'utf8');
    assert.equal(idx.split('\n').filter((l) => l.includes('<!-- project-memory -->')).length, 1);
    assert.match(idx, /\[Other\]\(other\.md\)/);
  } finally { sb.cleanup(); }
});

test('mirror skipped when native project dir is missing, and not created', async () => {
  const sb = await makeSandbox();
  try {
    fs.rmSync(sb.encodedDir, { recursive: true, force: true });
    putLessons(sb, [lesson(1)]);
    const r = render({ cwd: sb.proj });
    assert.match(r.line, /mirror: skipped/);
    assert.ok(!fs.existsSync(sb.encodedDir));
    const out = renderCli(sb);
    assert.match(out.stdout, /mirror: skipped/);
    assert.ok(!fs.existsSync(sb.encodedDir));
  } finally { sb.cleanup(); }
});

test('hash mismatch refuses render and mirror; import --accept restores', async () => {
  const sb = await makeSandbox();
  try {
    putLessons(sb, [lesson(1)]);
    fs.rmSync(path.join(nativeDir(sb), 'project-rules.md'), { force: true });
    fs.appendFileSync(lessonsFile(sb), JSON.stringify(lesson(2)) + '\n');
    const out = renderCli(sb);
    assert.equal(out.code, 1, out.out);
    assert.ok(!fs.existsSync(path.join(nativeDir(sb), 'project-rules.md')));
    assert.ok(!/L-0002/.test(readRules(sb)));
    const acc = cli(sb, 'import', '--accept');
    assert.equal(acc.code, 0, acc.out);
    assert.match(readRules(sb), /L-0002/);
    assert.ok(fs.existsSync(path.join(nativeDir(sb), 'project-rules.md')));
    assert.equal(renderCli(sb).code, 0);
  } finally { sb.cleanup(); }
});

test('render --no-mirror skips the mirror', async () => {
  const sb = await makeSandbox();
  try {
    putLessons(sb, [lesson(1)]);
    fs.rmSync(path.join(nativeDir(sb), 'project-rules.md'), { force: true });
    const out = renderCli(sb, '--no-mirror');
    assert.match(out.stdout, /mirror: skipped/);
    assert.ok(!fs.existsSync(path.join(nativeDir(sb), 'project-rules.md')));
  } finally { sb.cleanup(); }
});
