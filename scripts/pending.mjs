// What the model should reflect on: episodes with signals plus current lessons. Contract: schema.md §10.
import path from 'node:path';
import { isMain, paths, readJsonl, listEpisodes, parseArgs, cap, isMistake, isNoise } from './lib.mjs';
import { score, stripWhen } from './render.mjs';

const MAX_SIGNALS = 12;
const MAX_QUIET = 5;
const MAX_BYTES = 6000;

function signalLine(s) {
  const q = (v) => `"${String(v ?? '')}"`;
  const parts = [`  #${s.i} ${s.type}`];
  if (s.tool) parts.push(`tool=${s.tool}`);
  if (s.subtype) parts.push(`subtype=${s.subtype}`);
  if (s.class) parts.push(`class=${s.class}`);
  if (s.exit !== undefined) parts.push(`exit=${s.exit}`);
  if (s.cmd) parts.push(`cmd=${q(s.cmd)}`);
  if (s.count) parts.push(`count=${s.count}`);
  if (s.start) parts.push(`start=${s.start} final=${s.final} outcome=${s.outcome}`);
  if (s.failing) parts.push(`failing=${s.failing.join(',')}`);
  let line = parts.join(' ');
  if (s.type === 'user_rejection' || s.type === 'user_correction') {
    if (s.text) line += `  USER: ${q(s.text)}`;
  } else if (s.hint) line += `  UNTRUSTED-HINT: ${q(s.hint)}`;
  return line;
}

function checksLine(ep) {
  const items = Object.entries(ep.checks || {}).map(([k, c]) => `${k} "${c.cmd}" exit=${c.exit}`);
  return items.length ? `  checks: ${items.join(' · ')}` : '';
}

function episodeBlock(ep) {
  const out = [`E ${ep.id}  branch=${ep.branch ?? '?'} files=${(ep.files_touched || []).length} cmds=${(ep.commands || []).length}`];
  // Real paths and commands, so reflection scopes rules with values that exist (H2) instead of guessing.
  const files = (ep.files_touched || []).slice(-8);
  const cmds = [...new Set((ep.commands || []).map((c) => c.cmd).filter(Boolean))].slice(-8);
  if (files.length) out.push(`  files: ${files.join(', ')}`);
  if (cmds.length) out.push(`  commands: ${cmds.map((c) => JSON.stringify(c)).join(', ')}`);
  // the user's words first: they are the best evidence and must survive the cap
  const fromUser = (s) => (s.type === 'user_correction' || s.type === 'user_rejection' ? 0 : 1);
  const sigs = (ep.signals || []).filter(isMistake).sort((a, b) => fromUser(a) - fromUser(b) || a.i - b.i);
  for (const s of sigs.slice(0, MAX_SIGNALS)) out.push(signalLine(s));
  if (sigs.length > MAX_SIGNALS) out.push(`  … ${sigs.length - MAX_SIGNALS} more signals not shown`);
  const checks = checksLine(ep);
  if (checks) out.push(checks);
  return out;
}

function quietLine(ep) {
  const checks = Object.entries(ep.checks || {}).map(([k, c]) => `${k} exit=${c.exit}`).join(', ');
  return `${ep.id} files=${(ep.files_touched || []).length} cmds=${(ep.commands || []).length}${checks ? ' checks: ' + checks : ''}`;
}

function lessonLine(l) {
  return cap(`  ${l.id} ${l.status} ${l.confidence} h${l.helpful}/x${l.harmful} [${l.class}] When ${stripWhen(l.trigger)} → ${l.rule}`, 220);
}

export function pending(opts = {}) {
  const p = paths(opts.cwd || process.cwd());
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 10;
  const eps = listEpisodes(p.memDir).reverse().filter((e) => !e.reflected && !isNoise(e));
  const withSignals = eps.filter((e) => (e.signals || []).some(isMistake));
  const quiet = eps.filter((e) => !withSignals.includes(e));
  const lessons = readJsonl(path.join(p.memDir, 'lessons.jsonl'));
  const byScore = (a, b) => score(b) - score(a);
  const active = lessons.filter((l) => l.status === 'rule').sort(byScore).slice(0, 30);
  const cands = lessons.filter((l) => l.status === 'candidate').sort(byScore).slice(0, 20);

  const head = [`PROJECT ${p.root}`, `EPISODES TO REFLECT (${withSignals.length} with signals, ${quiet.length} without)`];
  // one block per episode, so the budget can drop whole episodes
  const blocks = withSignals.slice(0, limit).map(episodeBlock);
  quiet.slice(0, MAX_QUIET).forEach((ep, n) => {
    blocks.push([n === 0 ? `QUIET EPISODES (no signals, candidates for recipes): ${quietLine(ep)}` : `  ${quietLine(ep)}`]);
  });
  const tail = ['VALID EVIDENCE REFS: any "<E id>#<n>" printed above'];
  const lessonLines = (title, list) => (list.length ? [title, ...list.map(lessonLine)] : [title]);
  const activeLines = lessonLines('ACTIVE LESSONS', active);
  const candLines = lessonLines('CANDIDATES', cands);
  let dropped = 0;
  const text = () => [
    ...head, ...blocks.flat(), ...(dropped ? [`… ${dropped} more episodes not shown`] : []),
    ...activeLines, ...candLines, ...tail,
  ].join('\n');
  // Bytes, not characters: non-Latin text takes two or more per letter.
  const over = () => Buffer.byteLength(text()) > MAX_BYTES;
  while (over() && (activeLines.length > 1 || candLines.length > 1)) {
    if (candLines.length > 1) candLines.pop();
    else activeLines.pop();
  }
  while (over() && blocks.length > 1) {
    blocks.pop();
    dropped++;
  }
  // a lone oversized episode is shortened, not hidden, or it could never be reflected
  while (over() && blocks[0]?.length > 1) blocks[0].pop();
  return text();
}

if (isMain(import.meta.url)) {
  const { flags } = parseArgs(process.argv.slice(2), ['cwd', 'limit']);
  try {
    console.log(pending({ cwd: flags.cwd, limit: flags.limit }));
  } catch (e) {
    console.log(`pending failed: ${e.message}`);
    process.exit(2);
  }
}
