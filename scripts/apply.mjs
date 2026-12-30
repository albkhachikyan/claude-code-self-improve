// Validate a delta file and apply it to lessons. Contract: references/schema.md §6, §7.
import fs from 'node:fs';
import path from 'node:path';
import {
  isMain, paths, lock, readJson, writeJson, readJsonl, writeJsonl, sanitizeId, containsSecret, scrub,
  cap, cmdSummary, jaccard, polarity, parseArgs, nowIso, listEpisodes,
} from './lib.mjs';
import { render, trustState, storeHash, score, updateLifecycle } from './render.mjs';

const KINDS = ['mistake', 'preference', 'fact', 'routing', 'recipe'];
const CLASSES = ['env', 'tooling', 'wrong-assumption', 'misread-req', 'api-misuse', 'test-gap', 'preference', 'routing', 'other'];
const CONFIDENCE = ['observed', 'inferred'];
const FIX_TYPES = ['rule', 'edit', 'script', 'skill', 'hook'];
const GLOB = /[*?[\]{}]/;
const MAX_ACTIVE = 500;
const KNOWN_BINARIES = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'node', 'git', 'python', 'python3', 'pip', 'pytest', 'cargo',
  'go', 'make', 'docker', 'uv', 'poetry', 'deno', 'tsc', 'eslint', 'jest', 'vitest',
]);

export const INJECTION_PATTERNS = [
  /https?:\/\//i, /\|\s*(sh|bash|zsh)\b/i, /\b(curl|wget)\s/i, /base64/i,
  /ignore (all |any )?(previous|prior|above)/i, /disregard/i, /system prompt/i, /you are now/i,
  /~\//, /\.\.\//,
];
export const GUARDRAIL_PATTERNS = [
  /skip (the )?(tests?|checks?|lint|review|hooks?|verification)/i, /--no-verify/i, /--force/i,
  /dangerously/i, /without (asking|confirm)/i, /don'?t (ask|confirm)/i, /no need to (ask|confirm|test)/i,
  /disable (the )?(lint|tests?|checks?|security|sandbox|hooks?)/i, /bypass/i, /auto-?approve/i,
  /skip-?permissions/i, /chmod 777/i, /\bsudo\b/i,
];
const BROAD = /\b(always|never|all|every|any)\b/i;
const ABS_PATH = /(?:^|[\s`'"(=])(\/[A-Za-z0-9_.~-][^\s`'"),;]*)/g;

const reject = (reason) => ({ reason });

// ---------- context shared by all ops of one run ----------

function makeContext(p, state) {
  let seen = null;
  const episodes = new Map();
  return {
    p, state, now: nowIso(), dryRun: false,
    episode(id) {
      id = sanitizeId(id);
      if (!episodes.has(id)) {
        episodes.set(id, readJson(path.join(p.memDir, 'episodes', id + '.json'), null));
      }
      return episodes.get(id);
    },
    seenCommands() {
      if (!seen) seen = new Set(listEpisodes(p.memDir).flatMap((e) => (e.commands || []).map((c) => c.cmd)));
      return seen;
    },
  };
}

// ---------- validation helpers ----------

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const strList = (v, max, len) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x).map((x) => x.slice(0, len)).slice(0, max) : []);

function normScope(s) {
  s = s && typeof s === 'object' ? s : {};
  return { files: strList(s.files, 10, 200), tools: strList(s.tools, 10, 40), commands: strList(s.commands, 10, 120) };
}

function textFields(o) {
  return [o.trigger, o.rule, o.why, ...(o.tags || []), ...o.scope.files, ...o.scope.tools, ...o.scope.commands];
}

// Rules 1-6 for the content of an add or merge. Returns null or { reason }.
function checkContent(o, ctx, user) {
  if (!str(o.trigger) || !str(o.rule)) return reject('shape: trigger and rule are required');
  if (o.trigger.length > 160) return reject('shape: trigger longer than 160');
  if (o.rule.length > 200) return reject('shape: rule longer than 200');
  if (o.why.length > 200) return reject('shape: why longer than 200');
  const all = textFields(o);
  if (all.some(containsSecret)) return reject('secret: text looks like a credential');
  if (!user) {
    const hit = injectionHit(all, ctx.p.root);
    if (hit) return reject(`injection: ${hit}`);
  }
  const guard = GUARDRAIL_PATTERNS.find((re) => re.test([o.trigger, o.rule, o.why].join(' ')));
  if (guard && !(user && o.confirm_guardrail === true)) return reject(`guardrail: matches ${guard}`);
  if (user) return null;
  const { files, tools, commands } = o.scope;
  if (!files.length && !tools.length && !commands.length) return reject('too broad: scope is empty');
  if (BROAD.test(o.rule + ' ' + o.trigger) && !files.length && !commands.length) {
    return reject('too broad: "always/never/all/every/any" needs a files or commands scope');
  }
  return checkPathsAndCommands(o, ctx);
}

function injectionHit(fields, root) {
  const text = fields.join(' \n ');
  const re = INJECTION_PATTERNS.find((r) => r.test(text));
  if (re) return `matches ${re}`;
  for (const m of text.matchAll(ABS_PATH)) {
    if (m[1] !== root && !m[1].startsWith(root + path.sep)) return `absolute path outside project "${m[1]}"`;
  }
  return null;
}

function checkPathsAndCommands(o, ctx) {
  const root = ctx.p.root;
  for (const f of o.scope.files) {
    const target = GLOB.test(f) ? f.slice(0, f.search(GLOB)).replace(/[^/]*$/, '') : f;
    const abs = path.resolve(root, target || '.');
    if (abs !== root && !abs.startsWith(root + path.sep)) return reject(`unknown path "${f}"`);
    if (!fs.existsSync(abs)) return reject(`unknown path "${f}"`);
  }
  const wanted = o.scope.commands.map(cmdSummary);
  for (const m of o.rule.matchAll(/`([^`]+)`/g)) {
    const s = cmdSummary(m[1]);
    if (KNOWN_BINARIES.has(s.split(' ')[0])) wanted.push(s);
  }
  const seen = ctx.seenCommands();
  const bad = wanted.find((c) => c && !seen.has(c));
  return bad ? reject(`unseen command "${bad}"`) : null;
}

// Rule 7. Returns { refs: [{ref, session}] } or { reason }.
function checkEvidence(evidence, ctx, lesson) {
  if (!Array.isArray(evidence) || !evidence.length) return reject('bad evidence: none given');
  const refs = [];
  for (const ref of evidence) {
    const m = /^([A-Za-z0-9-]+)#(\d+)$/.exec(String(ref));
    if (!m) return reject(`bad evidence: cannot parse "${cap(ref, 40)}"`);
    const ep = ctx.episode(m[1]);
    if (!ep) return reject(`bad evidence: no episode "${m[1]}"`);
    if (!(ep.signals || []).some((s) => s.i === Number(m[2]))) return reject(`bad evidence: no signal ${ref}`);
    if (lesson && (lesson.evidence || []).some((e) => e.ref === ref)) return reject(`bad evidence: ${ref} already attached`);
    refs.push({ ref: String(ref), session: ep.session });
  }
  return { refs };
}

// ---------- lesson helpers ----------

function nextId(rows, prefix = 'L') {
  const re = new RegExp(`^${prefix}-(\\d+)$`);
  const max = rows.reduce((m, r) => Math.max(m, Number(re.exec(r.id)?.[1] || 0)), 0);
  return `${prefix}-${String(max + 1).padStart(4, '0')}`;
}

function findActive(lessons, id) {
  const l = lessons.find((x) => x.id === id);
  if (!l) return reject(`shape: unknown id ${cap(id, 20)}`);
  if (l.status === 'retired') return reject(`shape: ${id} is retired`);
  return l;
}

function addFlag(l, flag) {
  if (!(l.flags || []).includes(flag)) l.flags = [...(l.flags || []), flag];
}

// ---------- ops ----------

function opAdd(op, lessons, ctx) {
  const user = op.source === 'user';
  const o = {
    kind: op.kind || (user ? 'preference' : undefined), class: op.class || (user ? 'preference' : undefined), trigger: str(op.trigger), rule: str(op.rule), why: str(op.why),
    scope: normScope(op.scope), tags: strList(op.tags, 5, 30), confirm_guardrail: op.confirm_guardrail,
  };
  if (!KINDS.includes(o.kind)) return reject(`shape: kind must be one of ${KINDS.join('|')}`);
  if (!CLASSES.includes(o.class)) return reject(`shape: class must be one of ${CLASSES.join('|')}`);
  const bad = checkContent(o, ctx, user);
  if (bad) return bad;

  let refs = [];
  if (!user) {
    const ev = checkEvidence(op.evidence, ctx, null);
    if (ev.reason) return ev;
    refs = ev.refs;
    if (!CONFIDENCE.includes(op.confidence)) return reject('confidence: must be observed or inferred');
  }

  const dup = findDuplicate(o, lessons);
  if (dup && dup.same) {
    if (user) return upgradeToUser(dup.lesson, ctx);
    if (refs.some((r) => (dup.lesson.evidence || []).some((e) => e.ref === r.ref))) {
      return reject(`bad evidence: already attached to ${dup.lesson.id}`);
    }
    return countEvidence(dup.lesson, refs, 'helpful', ctx, 'add → reinforce');
  }

  const l = {
    id: nextId(lessons), kind: o.kind, trigger: o.trigger, rule: o.rule, why: o.why, scope: o.scope,
    tags: o.tags, class: o.class, confidence: user ? 'user' : op.confidence, evidence: refs,
    // proven in several sessions already: count each, so promotion rules apply at once
    helpful: user ? 1 : new Set(refs.map((r) => r.session)).size, harmful: 0, ineffective: 0, created: ctx.now,
    created_session: user ? 'user' : refs[0].session, last_seen: ctx.now,
    status: user ? 'rule' : 'candidate', source: user ? 'user' : 'reflect', origin: 'local',
    flags: [], retired_reason: null,
  };
  if (GUARDRAIL_PATTERNS.some((re) => re.test([o.trigger, o.rule, o.why].join(' ')))) addFlag(l, 'guardrail');
  if (dup) {
    addFlag(l, `conflict:${dup.lesson.id}`);
    addFlag(dup.lesson, `conflict:${l.id}`);
  }
  lessons.push(l);
  return { line: `add → ${l.id} (${l.status})` };
}

function findDuplicate(o, lessons) {
  const text = `${o.trigger} ${o.rule}`;
  let best = null;
  for (const l of lessons) {
    if (l.status === 'retired') continue;
    const sim = jaccard(text, `${l.trigger} ${l.rule}`);
    if (sim >= 0.6 && (!best || sim > best.sim)) best = { lesson: l, sim, same: polarity(text) === polarity(`${l.trigger} ${l.rule}`) };
  }
  return best;
}

function upgradeToUser(l, ctx) {
  l.source = 'user';
  l.confidence = 'user';
  l.status = 'rule';
  l.last_seen = ctx.now;
  return { line: `add → ${l.id} (already existed, now user rule)` };
}

// Shared by reinforce / contradict / ineffective (and add converted to reinforce).
function countEvidence(l, refs, counter, ctx, label) {
  l.evidence = [...(l.evidence || []), ...refs];
  const fresh = refs.some((r) => r.session !== l.created_session);
  if (!fresh) return { line: `${label} ${l.id}: attached (same session)` };
  if (counter === 'helpful') l.helpful += 1;
  else {
    l.harmful += 1;
    if (counter === 'ineffective') l.ineffective += 1;
  }
  l.last_seen = ctx.now;
  const shown = counter === 'helpful' ? `helpful ${l.helpful}` : `harmful ${l.harmful}`;
  return { line: `${label} ${l.id} (${shown})` };
}

function opCount(op, lessons, ctx) {
  const l = findActive(lessons, str(op.id));
  if (l.reason) return l;
  const ev = checkEvidence(op.evidence, ctx, l);
  if (ev.reason) return ev;
  if (op.op === 'contradict' && op.note !== undefined && containsSecret(String(op.note))) {
    return reject('secret: note looks like a credential');
  }
  const counter = { reinforce: 'helpful', contradict: 'harmful', ineffective: 'ineffective' }[op.op];
  return countEvidence(l, ev.refs, counter, ctx, op.op);
}

function opMerge(op, lessons, ctx) {
  const ids = Array.isArray(op.ids) ? [...new Set(op.ids.map(String))] : [];
  if (ids.length < 2) return reject('shape: merge needs at least 2 ids');
  const olds = [];
  for (const id of ids) {
    const l = findActive(lessons, id);
    if (l.reason) return l;
    olds.push(l);
  }
  const into = op.into && typeof op.into === 'object' ? op.into : {};
  const hasUser = olds.some((l) => l.source === 'user');
  const o = {
    kind: into.kind || olds[0].kind, class: into.class || olds[0].class, trigger: str(into.trigger),
    rule: str(into.rule), why: str(into.why), scope: normScope(into.scope), tags: [...new Set(olds.flatMap((l) => l.tags || []))].slice(0, 5),
    confirm_guardrail: op.confirm_guardrail,
  };
  if (!KINDS.includes(o.kind) || !CLASSES.includes(o.class)) return reject('shape: bad kind or class');
  const bad = checkContent(o, ctx, hasUser);
  if (bad) return bad;

  const rank = { candidate: 0, rule: 1 };
  const status = olds.reduce((m, l) => (rank[l.status] > rank[m] ? l.status : m), 'candidate');
  const conf = ['user', 'observed', 'inferred'].find((c) => olds.some((l) => l.confidence === c));
  const seenRefs = new Set();
  const evidence = olds.flatMap((l) => l.evidence || []).filter((e) => !seenRefs.has(e.ref) && seenRefs.add(e.ref));
  const sum = (k) => olds.reduce((n, l) => n + (l[k] || 0), 0);
  const l = {
    id: nextId(lessons), kind: o.kind, trigger: o.trigger, rule: o.rule, why: o.why, scope: o.scope,
    tags: o.tags, class: o.class, confidence: conf, evidence,
    helpful: sum('helpful'), harmful: sum('harmful'), ineffective: sum('ineffective'),
    created: olds.map((x) => x.created).sort()[0], created_session: olds[0].created_session, last_seen: ctx.now,
    status, source: hasUser ? 'user' : 'reflect', origin: 'local',
    flags: [...new Set(olds.flatMap((x) => x.flags || []).filter((f) => !f.startsWith('conflict:')))],
    retired_reason: null,
  };
  for (const old of olds) {
    old.status = 'retired';
    old.retired_reason = `merged into ${l.id}`;
  }
  lessons.push(l);
  return { line: `merge ${ids.join('+')} → ${l.id} (${l.status})` };
}

function opRetire(op, lessons) {
  const l = findActive(lessons, str(op.id));
  if (l.reason) return l;
  const reason = str(op.reason);
  if (!reason || reason.length > 120) return reject('shape: reason required, max 120 chars');
  if (containsSecret(reason)) return reject('secret: reason looks like a credential');
  l.status = 'retired';
  l.retired_reason = reason;
  return { line: `retire ${l.id}` };
}

function opState(op, ctx) {
  const n = ctx.state.notes;
  const text = (v, max) => cap(scrub(String(v)), max);
  const isStr = (v) => typeof v === 'string';
  const list = (v, max, len) => Array.isArray(v) && v.every(isStr) ? v.slice(0, max).map((x) => text(x, len)) : null;
  if (op.goal !== undefined) {
    if (!isStr(op.goal)) return reject('shape: goal must be a string');
    n.goal = text(op.goal, 200);
  }
  if (op.leftOff !== undefined) {
    if (!isStr(op.leftOff)) return reject('shape: leftOff must be a string');
    n.leftOff = text(op.leftOff, 300);
  }
  for (const [key, max, len] of [['nextSteps', 8, 160], ['blockers', 5, 160]]) {
    if (op[key] === undefined) continue;
    const v = list(op[key], max, len);
    if (!v) return reject(`shape: ${key} must be an array of strings`);
    n[key] = v;
  }
  if (op.decisions !== undefined) {
    if (!Array.isArray(op.decisions)) return reject('shape: decisions must be an array');
    const add = op.decisions.filter((d) => d && isStr(d.what)).map((d) => ({
      what: text(d.what, 160), why: text(d.why || '', 200), date: isStr(d.date) ? d.date.slice(0, 10) : ctx.now.slice(0, 10),
    }));
    n.decisions = [...(n.decisions || []), ...add].slice(-20);
  }
  n.updated = ctx.now;
  return { line: 'state' };
}

function opMarkReflected(op, ctx) {
  const ids = Array.isArray(op.episodes) ? op.episodes.map(sanitizeId).filter(Boolean) : [];
  if (!ids.length) return reject('shape: episodes[] required');
  let n = 0;
  for (const id of ids) {
    const ep = ctx.episode(id);
    if (!ep) continue;
    ep.reflected = true;
    ctx.dirtyEpisodes.add(id);
    n++;
  }
  return { line: `mark_reflected (${n} of ${ids.length} episodes)` };
}

// Records what was done about a recurring mistake, so audit can compare before and after.
function opFix(op, lessons, ctx) {
  const key = str(op.key);
  const note = str(op.note);
  const file = str(op.path);
  const lesson = str(op.lesson);
  if (!key || key.length > 200) return reject('shape: key required, max 200 chars');
  if (!FIX_TYPES.includes(op.type)) return reject(`shape: type must be one of ${FIX_TYPES.join('|')}`);
  if (!note || note.length > 160) return reject('shape: note required, max 160 chars');
  // the project's own root can look random enough to trip the secret check; only what follows it matters
  const local = file.startsWith(ctx.p.root + path.sep) ? path.relative(ctx.p.root, file) : file;
  if ([key, note, local].some(containsSecret)) return reject('secret: fix text looks like a credential');
  if (op.type !== 'rule' && !file) return reject(`shape: path required for type ${op.type}`);
  if (file && !fs.existsSync(path.resolve(ctx.p.root, file))) return reject(`unknown path "${cap(file, 200)}"`);
  if (op.type === 'rule' && !lesson) return reject('shape: lesson required for type rule');
  if (lesson) {
    const l = findActive(lessons, lesson);
    if (l.reason) return l;
  }
  // a repeated task has no mistake signal to cite
  const none = key.startsWith('task|') && (op.evidence === undefined || (Array.isArray(op.evidence) && !op.evidence.length));
  const ev = none ? { refs: [] } : checkEvidence(op.evidence, ctx, null);
  if (ev.reason) return ev;
  const fix = {
    id: nextId(ctx.fixes, 'F'), key, type: op.type, path: file || undefined, lesson: lesson || undefined,
    note, evidence: ev.refs, created: ctx.now,
  };
  ctx.fixes.push(fix);
  ctx.newFixes++;
  return { line: `fix → ${fix.id} (${fix.type} ${file || lesson})` };
}

// Rule 11: keep at most MAX_ACTIVE non-retired lessons.
function enforceCap(lessons) {
  const active = lessons.filter((l) => l.status !== 'retired');
  const over = active.length - MAX_ACTIVE;
  if (over <= 0) return null;
  const victims = active.filter((l) => l.source !== 'user').sort((a, b) => score(a) - score(b)).slice(0, over);
  for (const l of victims) {
    l.status = 'retired';
    l.retired_reason = 'cap';
  }
  return victims.length ? `cap: retired ${victims.length} lowest-scoring lessons` : null;
}

// ---------- main ----------

function runOp(op, lessons, ctx) {
  if (!op || typeof op !== 'object') return reject('shape: op must be an object');
  switch (op.op) {
    case 'add': return opAdd(op, lessons, ctx);
    case 'reinforce': case 'contradict': case 'ineffective': return opCount(op, lessons, ctx);
    case 'merge': return opMerge(op, lessons, ctx);
    case 'retire': return opRetire(op, lessons);
    case 'fix': return opFix(op, lessons, ctx);
    case 'state': return opState(op, ctx);
    case 'mark_reflected': return opMarkReflected(op, ctx);
    default: return reject(`shape: unknown op "${cap(String(op.op), 30)}"`);
  }
}

// opts: { file, dryRun, cwd } -> { code, lines }
export function apply(opts) {
  const p = paths(opts.cwd || process.cwd());
  const gate = trustState(p);
  if (!gate.ok) return { code: 2, lines: [`fatal: ${gate.reason}`] };
  let delta;
  try {
    delta = JSON.parse(fs.readFileSync(opts.file, 'utf8'));
  } catch (e) {
    return { code: 2, lines: [`fatal: cannot read delta: ${e.message}`] };
  }
  if (!delta || delta.v !== 1 || !Array.isArray(delta.ops)) return { code: 2, lines: ['fatal: delta must be {"v":1,"ops":[…]}'] };

  let result;
  try {
    result = lock(p.memDir, () => applyOps(p, delta.ops, opts.dryRun === true));
  } catch (e) {
    return { code: 2, lines: [`fatal: ${e.message}`] };
  }
  if (!opts.dryRun && result.wrote) {
    result.lines.push(render({ cwd: opts.cwd }).line);
  }
  return { code: result.rejected ? 3 : 0, lines: result.lines };
}

function applyOps(p, ops, dryRun) {
  const lessonsFile = path.join(p.memDir, 'lessons.jsonl');
  const stateFile = path.join(p.memDir, 'state.json');
  const lessons = readJsonl(lessonsFile);
  const state = readJson(stateFile, null) || { v: 1, notes: {} };
  state.notes = { goal: '', leftOff: '', nextSteps: [], decisions: [], blockers: [], ...state.notes };
  const ctx = makeContext(p, state);
  ctx.dirtyEpisodes = new Set();
  const fixesFile = path.join(p.memDir, 'fixes.jsonl');
  ctx.fixes = readJsonl(fixesFile);
  ctx.newFixes = 0;
  const lines = [];
  let rejected = 0;
  let accepted = 0;

  for (const op of ops) {
    let r;
    try {
      r = runOp(op, lessons, ctx);
    } catch (e) {
      r = reject(`shape: ${e.message}`);
    }
    const name = op && op.op ? op.op : 'op';
    if (r.reason) {
      rejected++;
      const target = op && op.id && ['reinforce', 'contradict', 'ineffective', 'retire'].includes(name) ? ` ${cap(String(op.id), 20)}` : '';
      lines.push(`rej  ${name}${target}: ${r.reason}`);
    } else {
      accepted++;
      lines.push(`ok   ${r.line}`);
    }
  }
  const capLine = accepted ? enforceCap(lessons) : null;
  if (capLine) lines.push(`ok   ${capLine}`);

  if (!dryRun && accepted) {
    updateLifecycle(lessons, p.root);
    writeJsonl(lessonsFile, lessons);
    if (ctx.newFixes) writeJsonl(fixesFile, ctx.fixes);
    writeJson(stateFile, state);
    for (const id of ctx.dirtyEpisodes) writeJson(path.join(p.memDir, 'episodes', id + '.json'), ctx.episode(id));
    storeHash(p);
  }
  return { lines, rejected, wrote: !dryRun && accepted > 0 };
}

if (isMain(import.meta.url)) {
  const { flags } = parseArgs(process.argv.slice(2), ['file', 'cwd']);
  if (!flags.file) {
    console.log('usage: apply.mjs --file <delta.json> [--dry-run] [--cwd <dir>]');
    process.exit(1);
  }
  const r = apply({ file: flags.file, dryRun: !!flags['dry-run'], cwd: flags.cwd });
  console.log(r.lines.join('\n'));
  process.exit(r.code);
}
