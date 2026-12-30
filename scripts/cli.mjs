// project-memory CLI: init, status, recall, forget, import, rebuild. Contract: references/schema.md §10, §13.7.
import fs from 'node:fs';
import path from 'node:path';
import {
  isMain, paths, safeDir, atomicWrite, lock, readJson, writeJson, readJsonl, writeJsonl, sha256File,
  loadTrust, saveTrust, isTrusted, tokens, parseArgs, nowIso, cap, listEpisodes,
  checkDir, sanitizeId, isUnder, isMistake, isNoise,
} from './lib.mjs';
import { buildEpisode } from './capture.mjs';
import { render, score, stripWhen, trustState, storeHash } from './render.mjs';
import { INJECTION_PATTERNS, GUARDRAIL_PATTERNS } from './apply.mjs';

const EMPTY_STATE = { v: 1, notes: { goal: '', leftOff: '', nextSteps: [], decisions: [], blockers: [], updated: null } };
// state.json holds personal session notes that are injected at session start: never shared.
const SHARE_IGNORE = ['episodes/', 'state.json', '.cursor', '.lock/', '*.tmp-*', 'fixes.jsonl', 'backups/'];

const isLink = (p) => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const isFile = (p) => {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
};
const lessonText = (l) => `When ${stripWhen(l.trigger)} → ${l.rule}`;
const count = (lessons, status) => lessons.filter((l) => l.status === status).length;

// ---------- init ----------

function hooksRegistered(p) {
  // installed as a skill, its hooks are not listed in settings.json
  const asSkill = ['self-improve', 'project-memory']
    .some((n) => fs.existsSync(path.join(p.claudeHome, 'skills', n, 'hooks', 'hooks.json')));
  if (asSkill) return true;
  try {
    return fs.readFileSync(path.join(p.claudeHome, 'settings.json'), 'utf8').includes('project-memory');
  } catch {
    return false;
  }
}

export function init({ cwd, share } = {}) {
  const p = paths(cwd || process.cwd());
  if (isLink(path.join(p.root, '.claude')) || isLink(p.memDir)) {
    return { code: 1, text: 'refused: .claude or .claude/memory is a symlink' };
  }
  const trust = loadTrust();
  const lessonsFile = path.join(p.memDir, 'lessons.jsonl');
  const known = trust.projects[p.root];
  const foreign = known
    ? known.lessons_sha256 === null
    : fs.existsSync(lessonsFile) && readJsonl(lessonsFile).length > 0;
  safeDir(p.root, '.claude/memory');
  safeDir(p.root, '.claude/memory/episodes');
  const out = [];

  if (foreign) {
    if (!known) {
      trust.projects[p.root] = { name: path.basename(p.root), initialized: nowIso(), lessons_sha256: null, updated: nowIso() };
      saveTrust(trust);
    }
    out.push(`found ${readJsonl(lessonsFile).length} lessons not created here; run import`);
  } else {
    lock(p.memDir, () => {
      if (!fs.existsSync(lessonsFile)) atomicWrite(lessonsFile, '');
      const stateFile = path.join(p.memDir, 'state.json');
      if (!fs.existsSync(stateFile)) writeJson(stateFile, EMPTY_STATE);
      atomicWrite(path.join(p.memDir, '.gitignore'), (share ? SHARE_IGNORE.join('\n') : '*') + '\n');
      // An existing entry keeps its stored hash: re-running init must not bless outside changes.
      if (!known) {
        trust.projects[p.root] = { name: path.basename(p.root), initialized: nowIso(), lessons_sha256: sha256File(lessonsFile), updated: nowIso() };
        saveTrust(trust);
      }
    });
    out.push(`self-improve ready for ${p.root}`);
    out.push(`memory: ${p.memDir} (${share ? 'shared via git, episodes ignored' : 'private, git-ignored'})`);
  }
  if (!foreign) out.push(render({ cwd: p.root }).line);
  out.push(hooksRegistered(p)
    ? 'hooks: registered'
    : 'hooks: NOT found in settings.json; install the plugin or add the project-memory hooks, otherwise nothing is captured');
  return { code: 0, text: out.join('\n') };
}

// ---------- status ----------

function nearPromotion(l) {
  if (l.status !== 'candidate' || l.harmful) return false;
  return (l.confidence === 'observed' && l.helpful === 1) || (l.confidence === 'inferred' && l.helpful === 2);
}

function projectLine(root, entry) {
  const lessons = readJsonl(path.join(root, '.claude', 'memory', 'lessons.jsonl'));
  return `${entry.name || path.basename(root)}  rules=${count(lessons, 'rule')}  updated=${String(entry.updated || '?').slice(0, 10)}  ${root}`;
}

export function status({ cwd, all } = {}) {
  if (all) {
    const projects = Object.entries(loadTrust().projects);
    return projects.length ? projects.map(([root, e]) => projectLine(root, e)).join('\n') : 'no trusted projects';
  }
  const p = paths(cwd || process.cwd());
  const out = [`PROJECT ${p.root}`];
  const absCwd = fs.realpathSync(cwd || process.cwd());
  if (absCwd !== p.root) out.push(`warning: cwd ${absCwd} is not the project root`);
  if (!isTrusted(p.root)) {
    out.push(fs.existsSync(p.memDir)
      ? 'not trusted on this machine; run /self-improve import (or init)'
      : 'not initialized; run /self-improve init');
    return out.join('\n');
  }
  const gate = trustState(p);
  out.push(gate.ok ? 'trust: ok' : `trust: ${gate.reason}`);

  const lessons = readJsonl(path.join(p.memDir, 'lessons.jsonl'));
  out.push(`lessons: ${count(lessons, 'rule')} rules, ${count(lessons, 'candidate')} candidates, ${count(lessons, 'retired')} retired`);
  const top = lessons.filter((l) => l.status === 'rule').sort((a, b) => score(b) - score(a)).slice(0, 5);
  if (top.length) out.push('top rules:', ...top.map((l) => `  ${l.id} ${cap(lessonText(l), 140)}`));
  const near = lessons.filter(nearPromotion);
  if (near.length) out.push('one step from promotion:', ...near.map((l) => `  ${l.id} ${cap(lessonText(l), 140)}`));
  const flagged = lessons.filter((l) => l.status !== 'retired' && (l.flags || []).some((f) => f === 'stale?' || f.startsWith('conflict:')));
  if (flagged.length) out.push('stale or conflicting:', ...flagged.map((l) => `  ${l.id} [${l.flags.join(', ')}]`));

  const every = listEpisodes(p.memDir);
  const eps = every.filter((e) => !isNoise(e));
  const mistakes = (e) => (e.signals || []).filter(isMistake).length;
  const unreflected = eps.filter((e) => !e.reflected && mistakes(e));
  out.push(`episodes: ${eps.length}, unreflected with mistakes: ${unreflected.length}${unreflected.length ? ' → /self-improve reflect' : ''}`);
  out.push(`noise: ${every.length - eps.length} episodes`);
  // a stub that parsed nothing counts as noise, so health looks at everything not marked as such
  const recent = every.filter((e) => e.noise !== true).slice(-3);
  if (recent.length === 3 && recent.every((e) => !e.parsed_lines)) out.push('capture unhealthy: last 3 episodes parsed 0 lines');
  const sessions = new Map();
  for (const e of eps) sessions.set(e.session, (sessions.get(e.session) || 0) + mistakes(e));
  out.push(`KPI mistakes/session: ${[...sessions.values()].slice(-10).join(' ') || '-'}`);
  if (isFile(path.join(p.root, '.git'))) out.push('warning: linked worktree; other worktrees have their own memory');
  return out.join('\n');
}

// ---------- recall ----------

export function recall({ cwd, query } = {}) {
  const p = paths(cwd || process.cwd());
  const q = new Set(tokens(query));
  const lessons = readJsonl(path.join(p.memDir, 'lessons.jsonl')).filter((l) => l.status !== 'retired');
  const scored = lessons.map((l) => {
    const text = [l.trigger, l.rule, ...(l.tags || []), ...(l.scope?.files || []), ...(l.scope?.commands || []), ...(l.scope?.tools || [])].join(' ');
    const overlap = tokens(text).filter((t, i, a) => q.has(t) && a.indexOf(t) === i).length;
    return { l, overlap };
  }).filter((x) => x.overlap > 0).sort((a, b) => b.overlap - a.overlap || score(b.l) - score(a.l)).slice(0, 5);
  if (!scored.length) return 'no matching lessons';
  return scored.map(({ l }) => `${l.id} ${l.status} ${l.confidence} [${l.class}] ${cap(lessonText(l), 200)}`).join('\n');
}

// ---------- forget ----------

export function forget({ cwd, id } = {}) {
  const p = paths(cwd || process.cwd());
  const gate = trustState(p);
  if (!gate.ok) return { code: 1, text: `cannot forget: ${gate.reason}` };
  if (!/^L-\d{4,}$/.test(id || '')) return { code: 1, text: 'usage: forget <L-id>, e.g. L-0001' };
  const file = path.join(p.memDir, 'lessons.jsonl');
  const found = lock(p.memDir, () => {
    const lessons = readJsonl(file);
    const l = lessons.find((x) => x.id === id && x.status !== 'retired');
    if (!l) return false;
    l.status = 'retired';
    l.retired_reason = 'forgotten by user';
    writeJsonl(file, lessons);
    storeHash(p);
    return true;
  });
  if (!found) return { code: 1, text: `no active lesson ${id}` };
  return { code: 0, text: `forgot ${id}\n${render({ cwd: p.root }).line}` };
}

// ---------- import ----------

function hits(l) {
  const text = [l.trigger, l.rule, l.why].join(' ');
  const out = [];
  if (INJECTION_PATTERNS.some((re) => re.test(text))) out.push('injection');
  if (GUARDRAIL_PATTERNS.some((re) => re.test(text))) out.push('guardrail');
  return out;
}

export function importLessons({ cwd, accept } = {}) {
  const p = paths(cwd || process.cwd());
  if (!isTrusted(p.root)) return { code: 1, text: 'not initialized here; run init first' };
  const file = path.join(p.memDir, 'lessons.jsonl');
  const lessons = readJsonl(file).filter((l) => l.status !== 'retired');
  const lines = lessons.map((l) => {
    const h = hits(l);
    return `${h.length ? '!! ' : '   '}${l.id} ${l.status} ${l.source} ${cap(lessonText(l), 200)}${h.length ? ` [${h.join(', ')}]` : ''}`;
  });
  if (!accept) {
    return { code: 0, text: [`${lessons.length} lessons to review (!! = suspicious pattern):`, ...lines, 'accept with: import --accept'].join('\n') };
  }
  lock(p.memDir, () => {
    const all = readJsonl(file);
    for (const l of all) l.origin = 'local';
    writeJsonl(file, all);
    storeHash(p);
  });
  return { code: 0, text: `accepted ${lessons.length} lessons\n${render({ cwd: p.root }).line}` };
}

// ---------- rebuild ----------

// A deleted folder cannot be resolved, so it is judged by its name.
const cwdUnder = (dir, root) => (fs.existsSync(dir) ? isUnder(dir, root) : (path.resolve(dir) + path.sep).startsWith(root + path.sep));

// The first recorded cwd, looked for in the first MiB.
function firstCwd(file) {
  try {
    const buf = Buffer.alloc(1024 * 1024);
    const fd = fs.openSync(file, 'r');
    let n;
    try {
      n = fs.readSync(fd, buf, 0, buf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    for (const line of buf.toString('utf8', 0, n).split('\n')) {
      try {
        const cwd = JSON.parse(line)?.cwd;
        if (typeof cwd === 'string' && cwd) return cwd;
      } catch {
        // not a whole JSON line
      }
    }
  } catch {
    // unreadable: buildEpisode will report it
  }
  return '';
}

const entries = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

// This project's transcripts, symlinks left out: session -> newest { file, mtime, cwd }.
function findTranscripts(p) {
  const base = path.join(p.claudeHome, 'projects');
  const out = new Map();
  for (const d of entries(base)) {
    const own = d.name === p.encoded;
    if (!d.isDirectory() || (!own && !d.name.startsWith(p.encoded + '-'))) continue;
    for (const f of entries(path.join(base, d.name))) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const session = sanitizeId(f.name.slice(0, -'.jsonl'.length));
      const file = path.join(base, d.name, f.name);
      const cwd = firstCwd(file);
      // a sibling folder may belong to another project with a longer name
      if (!session || (!own && !(cwd && cwdUnder(cwd, p.root)))) continue;
      const mtime = fs.statSync(file).mtimeMs;
      if (!(out.get(session)?.mtime > mtime)) out.set(session, { file, mtime, cwd: cwd || p.root });
    }
  }
  return out;
}

function buildAll(p, found, since) {
  const built = new Map();
  for (const [session, t] of found) {
    if (t.mtime < since) continue;
    try {
      built.set(session, buildEpisode({ transcript: t.file, session, root: p.root, cwd: t.cwd }));
    } catch {
      // one bad transcript must not stop the rest; its episodes stay as they are
    }
  }
  return built;
}

// Decides what to write, from what is on disk now. Writes nothing.
function plan(p, found, built) {
  // ids become file names, so an odd one is never written
  const eps = listEpisodes(p.memDir).filter((e) => sanitizeId(e.id) === e.id);
  const cited = new Set(['lessons.jsonl', 'fixes.jsonl']
    .flatMap((f) => readJsonl(path.join(p.memDir, f)))
    .flatMap((r) => r.evidence || [])
    .map((e) => String(e?.ref).split('#')[0]));
  // reviewed or cited evidence keeps its whole session untouched
  const frozen = new Set(eps.filter((e) => e.reflected || cited.has(e.id)).map((e) => e.session));
  const writes = new Map();
  const markNoise = (e) => {
    if (e.noise !== true) writes.set(e.id, { ...e, noise: true });
  };
  let rebuilt = 0;
  for (const [session, { headless, ep }] of built) {
    if (frozen.has(session)) continue;
    const old = eps.filter((e) => e.session === session); // oldest first
    if (headless) old.forEach(markNoise);
    else if (isNoise(ep)) old.filter(isNoise).forEach(markNoise);
    else {
      const id = old[0]?.id ?? ep.id;
      // never overwrite another session that happens to share the id
      if (!old.length && (writes.has(id) || eps.some((e) => e.id === id))) continue;
      writes.set(id, { ...ep, id, branch: old[0] ? old[0].branch : ep.branch });
      old.slice(1).forEach(markNoise);
      rebuilt++;
    }
  }
  // Transcript gone: nothing to re-read, so only drop noise and older partial copies of one session.
  const fullest = new Map();
  for (const e of eps) {
    if (found.has(e.session) || frozen.has(e.session) || e.noise === true) continue;
    const best = fullest.get(e.session);
    if (!best || (e.parsed_lines || 0) > (best.parsed_lines || 0)) fullest.set(e.session, e);
  }
  for (const e of eps) {
    if (found.has(e.session) || frozen.has(e.session)) continue;
    if (isNoise(e) || fullest.get(e.session) !== e) markNoise(e);
  }
  const noise = [...writes.values()].filter((e) => e.noise === true).length;
  const kept = eps.filter((e) => !writes.has(e.id)).length;
  return { writes, rebuilt, noise, kept };
}

function backupEpisodes(p) {
  const stamp = nowIso().replace(/[:.]/g, '-');
  const to = safeDir(p.root, `.claude/memory/backups/${stamp}/episodes`);
  const from = path.join(p.memDir, 'episodes');
  for (const f of entries(from)) {
    if (f.isFile()) fs.copyFileSync(path.join(from, f.name), path.join(to, f.name), fs.constants.COPYFILE_EXCL);
  }
  return path.dirname(to);
}

// A memory shared before backups existed must not start committing them.
function ignoreBackups(memDir) {
  const file = path.join(memDir, '.gitignore');
  if (!isFile(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  if (!lines.includes('*') && !lines.includes('backups/')) atomicWrite(file, `${text.replace(/\n?$/, '\n')}backups/\n`);
}

export function rebuild({ cwd, days, yes } = {}) {
  const p = paths(cwd || process.cwd());
  if (!isTrusted(p.root)) return { code: 1, text: 'rebuild refused: not initialized on this machine; run init first' };
  checkDir(p.root, '.claude/memory/episodes');
  const window = Number(days) > 0 ? Number(days) : 30;
  // parsing is slow and the lock goes stale after 5 s, so build first and lock only to write
  const found = findTranscripts(p);
  const built = buildAll(p, found, Date.now() - window * 86400000);
  const counts = (r) => `${r.rebuilt}, noise ${r.noise}, kept ${r.kept}`;
  if (!yes) return { code: 0, text: `dry run, nothing written (add --yes)\nwould rebuild ${counts(plan(p, found, built))}` };

  const dir = safeDir(p.root, '.claude/memory/episodes');
  return lock(p.memDir, () => {
    const r = plan(p, found, built);
    ignoreBackups(p.memDir);
    const backup = backupEpisodes(p);
    for (const [id, ep] of r.writes) writeJson(path.join(dir, id + '.json'), ep);
    return { code: 0, text: `rebuilt ${counts(r)}, backup ${backup}` };
  });
}

// ---------- entry ----------

function main(argv) {
  const { _: pos, flags } = parseArgs(argv, ['cwd', 'days']);
  const cmd = pos[0];
  const cwd = flags.cwd;
  const show = (r) => {
    console.log(r.text);
    process.exit(r.code);
  };
  switch (cmd) {
    case 'init': return show(init({ cwd, share: !!flags.share }));
    case 'status': console.log(status({ cwd, all: !!flags.all })); return process.exit(0);
    case 'recall': console.log(recall({ cwd, query: pos.slice(1).join(' ') })); return process.exit(0);
    case 'forget': return show(forget({ cwd, id: pos[1] }));
    case 'import': return show(importLessons({ cwd, accept: !!flags.accept }));
    case 'rebuild': return show(rebuild({ cwd, days: flags.days, yes: !!flags.yes }));
    default:
      console.log('usage: cli.mjs init [--share] | status [--all] | recall <query> | forget <L-id> | import [--accept] | rebuild [--days 30] [--yes]  (all accept --cwd <dir>)');
      return process.exit(cmd ? 1 : 0);
  }
}

if (isMain(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.log(`fatal: ${e.message}`);
    process.exit(2);
  }
}
