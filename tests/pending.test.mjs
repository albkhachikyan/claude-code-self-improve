import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeSandbox, seedEpisode } from './helpers.mjs';
import { pending } from '../scripts/pending.mjs';

const id = (n) => `2026-11-24-${String(n).padStart(8, '0')}`;
const seed = (sb, n, signals, extra = {}) => seedEpisode(sb, { id: id(n), session: `s${n}`, signals, ...extra });
const armenian = 'ոչ, սա սխալ է, օգտագործիր մյուս հրամանը '.repeat(4);

test('pending skips noise and prints only mistakes, user words first', async () => {
  const sb = await makeSandbox();
  try {
    seed(sb, 1, [
      { type: 'tool_error', tool: 'Bash', class: 'exit_code', exit: 1, cmd: 'grep' },
      { type: 'tool_error', tool: 'Edit', class: 'edit_mismatch' },
      { type: 'user_correction', text: 'no, use pnpm' },
    ]);
    seed(sb, 2, [{ type: 'splitter', outcome: 'escalated' }]); // noise: nothing else happened
    seed(sb, 3, [{ type: 'interrupt' }], { commands: [{ cmd: 'ls' }] });
    const out = pending({ cwd: sb.proj });
    assert.match(out, /1 with signals, 1 without/);
    assert.ok(out.indexOf('#2 user_correction') < out.indexOf('#1 tool_error'), out);
    assert.doesNotMatch(out, /#0 /);
    assert.ok(!out.includes(id(2)), out);
  } finally { sb.cleanup(); }
});

test('pending keeps 12 signals and does not lose the user words to the cap', async () => {
  const sb = await makeSandbox();
  try {
    const errors = Array.from({ length: 14 }, () => ({ type: 'tool_error', tool: 'Edit', class: 'other' }));
    seed(sb, 1, [...errors, { type: 'user_correction', text: 'no, the other file' }]);
    const out = pending({ cwd: sb.proj });
    assert.equal(out.match(/^ {2}#\d+ /gm).length, 12);
    assert.match(out, /USER: "no, the other file"/);
    assert.match(out, /3 more signals not shown/);
  } finally { sb.cleanup(); }
});

test('pending stays within 6000 bytes: lessons go first, then whole episodes', async () => {
  const sb = await makeSandbox();
  try {
    for (let n = 1; n <= 30; n++) seed(sb, n, [{ type: 'user_correction', text: armenian }, { type: 'user_rejection', text: armenian }]);
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: `L-000${i}`, status: 'rule', trigger: armenian, rule: armenian, helpful: 1, harmful: 0 }));
    fs.writeFileSync(path.join(sb.memDir, 'lessons.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
    const out = pending({ cwd: sb.proj });
    assert.ok(Buffer.byteLength(out) <= 6000, `${Buffer.byteLength(out)} bytes`);
    assert.doesNotMatch(out, /L-000/);
    const shown = out.match(/^E /gm).length;
    assert.ok(shown >= 1 && shown < 10, String(shown));
    assert.ok(out.includes(`… ${10 - shown} more episodes not shown`), out);
    assert.match(out, /VALID EVIDENCE REFS/);
  } finally { sb.cleanup(); }
});

test('pending shortens a single oversized episode instead of hiding it', async () => {
  const sb = await makeSandbox();
  try {
    seed(sb, 1, Array.from({ length: 12 }, () => ({ type: 'user_correction', text: armenian.repeat(3) })));
    const out = pending({ cwd: sb.proj });
    assert.ok(Buffer.byteLength(out) <= 6000);
    assert.match(out, /^E /m);
    assert.match(out, /#0 user_correction/);
  } finally { sb.cleanup(); }
});
