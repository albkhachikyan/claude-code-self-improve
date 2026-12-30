import fs from 'node:fs';
import path from 'node:path';
import { readHookInput, guard } from './_io.mjs';
import { paths, readJson, listEpisodes, cap, isMistake, isNoise } from '../scripts/lib.mjs';
import { trustState } from '../scripts/render.mjs';

const MAX_BYTES = 1000;
const UNTRUSTED =
  '[self-improve] this repo has memory not reviewed on this machine; it was NOT loaded. Review with /self-improve import';
const NUDGE_MIN = 3;

// State notes are model-written: single line, bounded length.
const clean = (s, n) => cap(String(s ?? '').replace(/\s+/g, ' ').trim(), n);

function ago(iso) {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return 'now';
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

function notesLine(p) {
  const n = readJson(path.join(p.memDir, 'state.json'), null)?.notes || {};
  const next = Array.isArray(n.nextSteps) ? n.nextSteps[0] : '';
  const parts = [];
  if (n.goal) parts.push(`goal: ${clean(n.goal, 120)}`);
  if (n.leftOff) parts.push(`left off (note): ${clean(n.leftOff, 160)}`);
  if (next) parts.push(`next: ${clean(next, 100)}`);
  if (!parts.length) return '';
  return [`[self-improve] ${clean(path.basename(p.root), 40)}`, ...parts].join(' · ');
}

function factsLine(newest) {
  const checks = newest?.checks || {};
  const parts = [];
  for (const kind of ['test', 'lint', 'typecheck', 'build']) {
    const c = checks[kind];
    if (!c || !c.cmd) continue;
    parts.push(`last ${kind} \`${clean(c.cmd, 60)}\` → exit ${Number(c.exit)} (${ago(c.ts)})`);
  }
  return parts.length ? 'facts: ' + parts.join(' · ') : '';
}

function nudgeLine(episodes) {
  const open = episodes.filter((e) => !e.reflected && Array.isArray(e.signals) && e.signals.some(isMistake));
  const n = new Set(open.map((e) => e.session)).size;
  return n >= NUDGE_MIN ? `${n} sessions with mistakes not reviewed yet → /self-improve audit` : '';
}

function truncateBytes(text, max) {
  const buf = Buffer.from(text, 'utf8');
  return buf.length <= max ? text : buf.subarray(0, max).toString('utf8').replace(/�+$/, '');
}

// Plain stdout reaches only the model; systemMessage is what the user sees.
function emit(context, message) {
  process.stdout.write(JSON.stringify({
    systemMessage: message || undefined,
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
  }) + '\n');
}

await guard(async () => {
  const input = await readHookInput();
  const p = paths(input.cwd || process.cwd());
  if (!fs.existsSync(p.memDir)) return;

  const ts = trustState(p);
  const mismatch = ts.reason.startsWith('memory changed outside');
  if (!ts.ok && !mismatch) {
    emit(UNTRUSTED, UNTRUSTED);
    return;
  }

  const episodes = listEpisodes(p.memDir).filter((e) => !isNoise(e));
  // On a hash mismatch the memory folder was changed outside our scripts (e.g. git pull):
  // don't inject its notes, only facts from local episodes and the warning.
  const nudge = nudgeLine(episodes);
  const warning = mismatch ? 'memory changed outside project-memory → /self-improve import' : '';
  const lines = [
    mismatch ? '' : notesLine(p),
    factsLine(episodes[episodes.length - 1]),
    nudge,
    warning,
  ].filter(Boolean);
  if (!lines.length) return;
  emit(truncateBytes(lines.join('\n'), MAX_BYTES), [nudge, warning].filter(Boolean).join('\n'));
});
