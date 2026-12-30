// Read-only report of recurring mistakes, repeated tasks and process gaps. Contract: schema.md §13.5.
import fs from 'node:fs';
import path from 'node:path';
import { isMain, paths, isTrusted, listEpisodes, readJsonl, tokens, jaccard, cap, parseArgs, isMistake, isNoise, signalKey } from './lib.mjs';

const MAX_BYTES = 8000;
const DAY = 86400000;
const READ_ONLY = new Set(['cat', 'grep', 'rg', 'sed', 'ls', 'head', 'tail', 'find', 'echo', 'pwd', 'which', 'wc', 'awk', 'date', 'sleep', 'mkdir', 'rm', 'cd']);
// a bare interpreter says nothing about the task
const BARE = new Set(['python', 'python3', 'node', 'uv run', 'uv run python']);
const READ_ONLY_GIT = new Set(['git status', 'git diff', 'git log', 'git show']);
const CHECK_KINDS = new Set(['test', 'lint', 'typecheck']);

// Stored text must not be able to start a new report line.
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const ref = (o) => `${o.ep.id}#${o.s.i}`;
const agentOf = (s) => oneLine(s.agent || 'main');
const distinct = (list) => new Set(list).size;

function groupBy(list, keyOf) {
  const map = new Map();
  for (const item of list) {
    const key = keyOf(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

const sessionOf = (ep) => ep.session || ep.id;
const signalsOf = (eps) => eps.flatMap((ep) => (ep.signals || []).map((s) => ({ ep, s, session: sessionOf(ep) })));

// ---------- findings ----------

function findFindings(sigs) {
  const mistakes = sigs.filter(({ s }) => (s.type === 'tool_error' || s.type === 'retry') && isMistake(s));
  return [...groupBy(mistakes, ({ s }) => signalKey(s))]
    .map(([key, occ]) => ({ key, occ, sessions: distinct(occ.map((o) => o.session)) }))
    .filter((f) => f.sessions >= 2 || f.occ.length >= 3)
    .sort((a, b) => b.sessions - a.sessions || b.occ.length - a.occ.length);
}

// One ref per session first, so the evidence shows the spread.
function pickRefs(occ) {
  const first = [...groupBy(occ, (o) => o.session).values()].map((list) => list[0]);
  return [...first, ...occ.filter((o) => !first.includes(o))].slice(0, 4).map(ref);
}

function brokenRules(occ, rules) {
  return rules
    .filter((l) => occ.some(({ s }) => s.cmd && l.scope?.commands?.includes(s.cmd) && Date.parse(s.ts) > Date.parse(l.created)))
    .map((l) => l.id);
}

function findingLines(f, n, rules) {
  const agents = [...new Set(f.occ.map(({ s }) => agentOf(s)))].join(',');
  const lines = [
    `  ${n}. key=${oneLine(f.key)}  sessions=${f.sessions} count=${f.occ.length} agents=${agents}`,
    `     refs: ${pickRefs(f.occ).join(', ')}`,
  ];
  const broken = brokenRules(f.occ, rules);
  if (broken.length) lines.push(`     DESPITE RULE ${broken.join(', ')}`);
  const hinted = f.occ.filter(({ s }) => s.type === 'tool_error' && s.hint).at(-1);
  if (hinted) lines.push(`     UNTRUSTED-HINT: "${cap(oneLine(hinted.s.hint), 120)}"`);
  return lines;
}

const correctionLines = (sigs) => sigs
  .filter(({ s }) => (s.type === 'user_correction' || s.type === 'user_rejection') && isMistake(s))
  .sort((a, b) => String(b.s.ts).localeCompare(String(a.s.ts)))
  .slice(0, 10)
  .map((o) => `  ${ref(o)} ${o.s.type}  USER: "${oneLine(o.s.text)}"`);

// ---------- repeated tasks ----------

// Slash commands and numbers differ between runs of the same task.
const normalize = (text) => String(text ?? '').replace(/(^|\s)\/[A-Za-z][\w:-]*/g, ' ').replace(/\[NUM\]|\d+/g, ' ');

function promptLines(prompts) {
  const clusters = [];
  for (const p of prompts) {
    const norm = normalize(p.text);
    if (tokens(norm).length < 3) continue;
    const hit = clusters.find((c) => jaccard(norm, c.first) >= 0.5);
    if (hit) hit.items.push(p);
    else clusters.push({ first: norm, items: [p] });
  }
  return clusters
    .map((c) => ({ items: c.items, sessions: distinct(c.items.map((p) => p.session)) }))
    .filter((c) => c.sessions >= 3)
    .sort((a, b) => b.sessions - a.sessions)
    .slice(0, 5)
    .map((c) => {
      const shortest = c.items.map((p) => oneLine(p.text)).sort((a, b) => a.length - b.length)[0];
      return `  sessions=${c.sessions} "${shortest}"`;
    });
}

const isReadOnly = (cmd) => READ_ONLY.has(cmd.split(' ')[0]) || READ_ONLY_GIT.has(cmd) || BARE.has(cmd);

function sequenceLines(sessions) {
  const seen = new Map();
  for (const [session, eps] of sessions) {
    const cmds = eps
      .flatMap((ep) => ep.commands || [])
      .filter((c) => !c.agent && c.cmd && !isReadOnly(c.cmd))
      .map((c) => oneLine(c.cmd))
      .filter((cmd, i, all) => cmd !== all[i - 1]);
    for (let i = 0; i + 3 <= cmds.length; i++) {
      const seq = cmds.slice(i, i + 3).join(' → ');
      if (!seen.has(seq)) seen.set(seq, new Set());
      seen.get(seq).add(session);
    }
  }
  return [...seen]
    .filter(([, s]) => s.size >= 3)
    .sort((a, b) => b[1].size - a[1].size)
    .slice(0, 5)
    .map(([seq, s]) => `  commands sessions=${s.size}: ${seq}`);
}

// ---------- process gaps ----------

function uncheckedLines(sessions) {
  const unchecked = [...sessions.values()].filter((eps) => {
    const edited = eps.some((ep) => ep.files_touched?.length);
    // `checks` is keyed by kind and outlives the capped command list.
    const checked = eps.some((ep) => [...(ep.commands || []).map((c) => c.kind), ...Object.keys(ep.checks || {})]
      .some((kind) => CHECK_KINDS.has(kind)));
    return edited && !checked;
  }).length;
  return unchecked ? [`  edited files without any test/lint/typecheck run: ${unchecked} of ${sessions.size} sessions`] : [];
}

function retryLines(sigs) {
  const retries = sigs.filter(({ s }) => s.type === 'retry' && isMistake(s));
  return [...groupBy(retries, ({ s }) => oneLine(s.tool) + (s.cmd ? ` "${oneLine(s.cmd)}"` : ''))]
    .map(([what, occ]) => ({ what, times: occ.reduce((n, { s }) => n + (s.count || 1), 0), sessions: distinct(occ.map((o) => o.session)) }))
    .sort((a, b) => b.times - a.times)
    .slice(0, 5)
    .map((r) => `  retries: ${r.what} x${r.times} in ${r.sessions} sessions`);
}

function subagentLines(sigs) {
  const errors = sigs.filter(({ s }) => s.type === 'tool_error' && isMistake(s));
  const byAgent = groupBy(errors, ({ s }) => agentOf(s));
  const main = byAgent.get('main')?.length || 0;
  byAgent.delete('main');
  const subs = [...byAgent].sort((a, b) => b[1].length - a[1].length).map(([agent, list]) => `${agent} ${list.length}`);
  return subs.length ? [`  subagent errors: ${subs.join(', ')} (main ${main})`] : [];
}

// Line format: date | project | type | start tier | final tier | outcome
function routingLines(p, since) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(p.claudeHome, 'task-splitter', 'routing-log.md'), 'utf8');
  } catch {
    return [];
  }
  const from = new Date(since).toISOString().slice(0, 10);
  const rows = text.split('\n')
    .map((line) => line.split('|').map((x) => x.trim()))
    .filter((f) => f.length >= 6 && f[1] === path.basename(p.root) && f[0] >= from);
  return [...groupBy(rows, (f) => f[2])]
    .map(([type, list]) => ({ type, total: list.length, bad: list.filter((f) => f[5] !== 'first-pass').length }))
    .filter((t) => t.bad)
    .sort((a, b) => b.bad - a.bad)
    .map((t) => `  routing: ${t.type} ${t.bad} of ${t.total} reworked/escalated/failed`);
}

// ---------- earlier fixes ----------

// Occurrences per session before and after the fix.
function fixEffect(fix, sessions) {
  // Repeated tasks are not signals, so there is nothing to count.
  if (String(fix.key).startsWith('task|')) return `recorded ${String(fix.created).slice(0, 10)}`;
  const before = [];
  const after = [];
  for (const eps of sessions.values()) {
    const later = Date.parse(eps[0].started) > Date.parse(fix.created);
    (later ? after : before).push(signalsOf(eps).filter(({ s }) => isMistake(s) && signalKey(s) === fix.key).length);
  }
  if (after.length < 5) return `not enough data (${after.length} of 5 later sessions)`;
  const rate = (list) => `${(list.reduce((a, b) => a + b, 0) / (list.length || 1)).toFixed(2)}/session (${list.length})`;
  return `before ${rate(before)} → after ${rate(after)}`;
}

const fixLine = (fix, sessions) =>
  `  ${fix.id} ${fix.type} ${oneLine(fix.path || fix.lesson)} key=${oneLine(fix.key)}  ${fixEffect(fix, sessions)}`;

// ---------- report ----------

export function audit({ cwd, days, now } = {}) {
  const p = paths(cwd || process.cwd());
  if (!isTrusted(p.root)) return `self-improve is not set up for ${p.root} → run /self-improve init`;
  const window = Number(days) > 0 ? Number(days) : 30;
  const since = new Date(now ?? Date.now()).getTime() - window * DAY;
  const all = listEpisodes(p.memDir).filter((ep) => !isNoise(ep));
  const eps = all.filter((ep) => Date.parse(ep.updated) >= since);
  const sessions = groupBy(eps, sessionOf);
  const sigs = signalsOf(eps);
  const prompts = eps.flatMap((ep) => (ep.prompts || []).map((x) => ({ ...x, session: sessionOf(ep), date: String(ep.started).slice(0, 10) })));
  const rules = readJsonl(path.join(p.memDir, 'lessons.jsonl')).filter((l) => l.status === 'rule');
  const findings = findFindings(sigs);

  const head = [`PROJECT ${p.root}  window=${window}d sessions=${sessions.size}`];
  if (sessions.size) {
    const recurring = findings.filter((f) => f.sessions >= 2).reduce((n, f) => n + f.occ.length, 0);
    head.push(`BASELINE recurring mistakes per 10 sessions: ${((recurring / sessions.size) * 10).toFixed(1)}`);
  }

  const section = (title, lines) => ({ title, lines });
  const found = section(`FINDINGS (recurring mistakes, worst first, max 7 of ${findings.length})`,
    findings.slice(0, 7).flatMap((f, n) => findingLines(f, n + 1, rules)));
  const corrections = section('USER CORRECTIONS (the user\'s words, newest first, max 10)', correctionLines(sigs));
  const repeated = section('REPEATED TASKS', [...promptLines(prompts), ...sequenceLines(sessions)]);
  const recent = section('RECENT PROMPTS (compare meaning across languages; max 25)', [...prompts]
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
    .slice(0, 25)
    .map((x) => `  ${x.date} "${cap(oneLine(x.text), 100)}"`));
  const gaps = section('PROCESS GAPS',
    [...uncheckedLines(sessions), ...retryLines(sigs), ...subagentLines(sigs), ...routingLines(p, since)]);
  // Fixes are judged on the whole history, not only the window.
  const history = groupBy(all, sessionOf);
  const fixes = section('EARLIER FIXES', readJsonl(path.join(p.memDir, 'fixes.jsonl')).map((f) => fixLine(f, history)));

  const sections = [found, corrections, repeated, recent, gaps, fixes];
  const foot = found.lines.length || corrections.lines.length
    ? ['VALID EVIDENCE REFS: any "<episode id>#<n>" printed above']
    : [];
  const render = () => [...head, ...sections.filter((s) => s.lines.length).flatMap((s) => [s.title, ...s.lines]), ...foot].join('\n');
  // Over budget: prompts go first, then corrections, then whatever is last.
  for (const s of [recent, corrections, ...[...sections].reverse()]) {
    while (s.lines.length && Buffer.byteLength(render()) > MAX_BYTES) s.lines.pop();
  }
  return render();
}

if (isMain(import.meta.url)) {
  const { flags } = parseArgs(process.argv.slice(2), ['cwd', 'days']);
  try {
    console.log(audit({ cwd: flags.cwd, days: flags.days }));
  } catch (e) {
    console.log(`audit failed: ${e.message}`);
    process.exit(2);
  }
}
