// Incremental transcript capture into episode files. Contract: references/schema.md §4, §13.2, §13.3.
import fs from 'node:fs';
import path from 'node:path';
import {
  isMain, paths, claudeHome, isTrusted, safeDir, lock, readJson, writeJson, sanitizeId, isUnder,
  clean, slashOnly, cmdSummary, cmdKind, sha1, nowIso, loadConfig,
} from './lib.mjs';

const MAX_CHUNK = 2 * 1024 * 1024;
const CAPS = { commands: 200, signals: 100, files_touched: 200, prompts: 50, _pending: 50, _hashes: 200 };
const FILE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);

const ERROR_CLASSES = [
  // first, because "ModuleNotFoundError" also contains ENOTFOUND
  ['missing_module', /ModuleNotFoundError|No module named|Cannot find (module|package)/i],
  ['edit_mismatch', /String to replace not found|old_string|not unique/i],
  ['not_found', /ENOENT|No such file|not found|does not exist/i],
  ['permission', /EACCES|EPERM|Permission denied|Operation not permitted/i],
  ['timeout', /timed? ?out|ETIMEDOUT/i],
  ['network', /ECONNREFUSED|ENOTFOUND|fetch failed|socket hang up/i],
  ['syntax', /SyntaxError|Unexpected token|parse error/i],
  ['type_error', /TypeError|error TS\d+/i],
];

// ---------- episode helpers ----------

function newEpisode(id, session, p, now) {
  return {
    v: 1, id, session, root: p.root, cwd: p.cwd, branch: readBranch(p.root),
    started: now, updated: now, ended: null, parsed_lines: 0, unknown_types: [],
    files_touched: [], commands: [], checks: {}, signals: [], prompts: [], reflected: false,
    _pending: {}, _hashes: {}, _offset: 0, _transcript: null, _sub: {},
  };
}

// Read the branch from .git/HEAD directly; no extra git process.
function readBranch(root) {
  try {
    const head = fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8').trim();
    const m = /^ref: refs\/heads\/(.+)$/.exec(head);
    return m ? m[1] : head.slice(0, 12);
  } catch {
    return null;
  }
}

function addSignal(ep, sig, ts) {
  const i = ep.signals.length ? ep.signals[ep.signals.length - 1].i + 1 : 0;
  const full = { i, ...sig, ts };
  ep.signals.push(full);
  if (ep.signals.length > CAPS.signals) ep.signals.shift();
  return full;
}

function trimObject(obj, max) {
  const keys = Object.keys(obj);
  for (const k of keys.slice(0, Math.max(0, keys.length - max))) delete obj[k];
}

function toolText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('\n');
}

// ---------- transcript records ----------

function handleToolUse(ep, block, ts, ctx) {
  const input = block.input || {};
  const hash = sha1(block.name + JSON.stringify(input)).slice(0, 12);
  // ids and hashes carry the subagent file name so agents don't mix
  const key = ctx.prefix + hash;
  const pend = { tool: block.name, hash };
  if (block.name === 'Bash') {
    pend.cmd = cmdSummary(input.command);
    pend.kind = cmdKind(pend.cmd);
  }
  if (block.id) ep._pending[ctx.prefix + block.id] = pend;
  trimObject(ep._pending, CAPS._pending);

  if (FILE_TOOLS.has(block.name)) addTouched(ep, input.file_path || input.notebook_path, ctx.root);

  const count = (ep._hashes[key] || 0) + 1;
  ep._hashes[key] = count;
  trimObject(ep._hashes, CAPS._hashes);
  if (count === 3) {
    const sig = { type: 'retry', tool: block.name, count, hash: key, ...ctx.tag };
    if (pend.cmd !== undefined) sig.cmd = pend.cmd;
    addSignal(ep, sig, ts);
  } else if (count > 3) {
    const sig = ep.signals.find((s) => s.type === 'retry' && s.hash === key);
    if (sig) sig.count = count;
  }
}

function addTouched(ep, file, root) {
  if (typeof file !== 'string' || !file) return;
  const abs = path.resolve(root, file);
  if (!abs.startsWith(root + path.sep)) return;
  const rel = path.relative(root, abs);
  if (ep.files_touched.includes(rel)) return;
  ep.files_touched.push(rel);
  if (ep.files_touched.length > CAPS.files_touched) ep.files_touched.shift();
}

function classifyError(text, pend, exit) {
  for (const [name, re] of ERROR_CLASSES) if (re.test(text)) return name;
  if (pend.tool === 'Bash' && pend.kind === 'test') return 'test_fail';
  if (pend.tool === 'Bash' && exit > 0) return 'exit_code';
  return 'other';
}

function handleToolResult(ep, block, rec, ts, ctx) {
  const id = ctx.prefix + block.tool_use_id;
  const pend = ep._pending[id] || { tool: 'unknown' };
  delete ep._pending[id];
  const sub = ctx.tag.agent !== undefined;
  const text = toolText(block.content);
  const denied = rec.toolDenialKind;
  const isBash = pend.tool === 'Bash' && pend.cmd !== undefined;

  let exit = 0;
  if (isBash && !denied) {
    if (block.is_error) {
      const m = /^Exit code (\d+)/.exec(text);
      exit = m ? Number(m[1]) : 1;
    }
    if (rec.toolUseResult && typeof rec.toolUseResult === 'object' && rec.toolUseResult.interrupted) {
      exit = -1;
      addSignal(ep, { type: 'interrupt', tool: 'Bash', ...ctx.tag }, ts);
    }
    ep.commands.push({ cmd: pend.cmd, kind: pend.kind, exit, ts, ...ctx.tag });
    if (ep.commands.length > CAPS.commands) ep.commands.shift();
    // checks describe the main session's last state only
    if (pend.kind !== 'other' && !sub) ep.checks[pend.kind] = { cmd: pend.cmd, exit, ts };
  }

  if (denied) {
    // a subagent file's text is never taken as the user's words
    const fb = !sub && typeof rec.userFeedback === 'string' ? dropPasted(rec.userFeedback).trim() : '';
    addSignal(ep, { type: 'user_rejection', tool: pend.tool, text: fb ? clean(fb, 200) : '', ...ctx.tag }, ts);
  } else if (block.is_error) {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    const said = lines.filter((l) => !/^Exit code \d+/.test(l));
    // a Python traceback names the error on its last line
    const first = (/^Traceback/.test(said[0]) ? said.at(-1) : said[0]) || lines[0] || '';
    const sig = { type: 'tool_error', tool: pend.tool, class: classifyError(text.slice(0, 4000), pend, exit), ...ctx.tag };
    if (isBash) {
      sig.exit = exit;
      sig.cmd = pend.cmd;
    }
    addSignal(ep, { ...sig, hint: clean(first, 120), untrusted: true }, ts);
  }
}

// Pasted text is somebody else's words; an unclosed block runs to the end.
const dropPasted = (text) => text.replace(/<pasted_content[\s\S]*?(<\/pasted_content[^>]*>|$)/g, ' ');

// Human-typed text, or null when the record is not a human message.
function humanText(rec) {
  if (rec.isMeta || rec.isCompactSummary || rec.toolUseResult !== undefined) return null;
  const c = rec.message?.content;
  let text;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    if (c.some((b) => b?.type === 'tool_result')) return null;
    text = c.filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n');
  } else return null;
  text = dropPasted(text);
  text = text.replace(/<([A-Za-z][\w-]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g, '').trim();
  if (!text || text.startsWith('<')) return null;
  return text;
}

function startsWithPhrase(lower, phrase) {
  if (!lower.startsWith(phrase)) return false;
  const next = lower.slice(phrase.length, phrase.length + 1);
  return next === '' || /[^\p{L}\p{N}]/u.test(next);
}

function isCorrection(text, cfg) {
  const lower = text.toLowerCase().trim().replace(/’/g, "'");
  const { start, anywhere, exclusions } = cfg.corrections;
  if (exclusions.some((x) => startsWithPhrase(lower, x))) return false;
  return start.some((x) => startsWithPhrase(lower, x)) || anywhere.some((x) => lower.includes(x));
}

function handleRecord(ep, rec, cfg, ctx) {
  if (!rec || typeof rec !== 'object') return;
  const sub = ctx.tag.agent !== undefined;
  // every record of a subagent file is a sidechain one; in the main transcript they are skipped
  if (rec.isSidechain === true && !sub) return;
  const type = rec.type;
  if (type !== 'user' && type !== 'assistant') {
    if (!sub && typeof type === 'string' && !ep.unknown_types.includes(type) && ep.unknown_types.length < 20) {
      ep.unknown_types.push(type);
    }
    return;
  }
  const ts = rec.timestamp || nowIso();
  const content = rec.message?.content;

  if (type === 'assistant') {
    if (!sub) ep._assistant_seen = true;
    if (Array.isArray(content)) {
      for (const b of content) if (b?.type === 'tool_use') handleToolUse(ep, b, ts, ctx);
    }
    return;
  }

  if (Array.isArray(content) && content.some((b) => b?.type === 'tool_result')) {
    for (const b of content) if (b?.type === 'tool_result') handleToolResult(ep, b, rec, ts, ctx);
    return;
  }
  // a subagent's "user" text is written by a model, never by the user
  if (sub) return;
  const text = humanText(rec);
  if (text === null) return;
  if (text.startsWith('[Request interrupted')) {
    addSignal(ep, { type: 'interrupt' }, ts);
    return;
  }
  if (cfg.store_prompts !== false && !slashOnly(text)) {
    ep.prompts.push({ text: clean(text, 160), ts });
    if (ep.prompts.length > CAPS.prompts) ep.prompts.shift();
  }
  if (ep._assistant_seen && isCorrection(text, cfg)) {
    addSignal(ep, { type: 'user_correction', text: clean(text, 200) }, ts);
  }
}

// ---------- incremental reads ----------

// Read complete lines from [offset, offset + max). Returns { text, next }.
function readChunk(file, offset, max = MAX_CHUNK) {
  const size = fs.statSync(file).size;
  if (size < offset) offset = 0;
  if (size === offset) return { text: '', next: offset };
  const len = Math.min(size - offset, max);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, len, offset);
  } finally {
    fs.closeSync(fd);
  }
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) {
    // a partial line at EOF waits for more data; an oversized line is skipped
    return len === MAX_CHUNK ? { text: '', next: offset + len } : { text: '', next: offset };
  }
  return { text: buf.subarray(0, lastNl + 1).toString('utf8'), next: offset + lastNl + 1 };
}

// Facts about a whole transcript, gathered while parsing.
const newMeta = () => ({ headless: false, first: null, last: null });

function noteRecord(meta, rec, sub) {
  // only a well-formed time may reach an episode id, which is a file name
  const ts = rec?.timestamp;
  if (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]*$/.test(ts)) {
    if (!sub) meta.first ||= ts;
    if (!meta.last || ts > meta.last) meta.last = ts;
  }
  if (sub) return;
  const sdk = typeof rec?.entrypoint === 'string' && rec.entrypoint.startsWith('sdk');
  const spawned = rec?.type === 'derived-from' && Array.isArray(rec.sessions)
    && rec.sessions.some((x) => x?.via === 'subprocess');
  if (sdk || spawned) meta.headless = true;
}

// ctx: { root, meta, prefix, tag }; tag.agent marks a subagent file.
function parseTranscript(ep, text, cfg, ctx) {
  const sub = ctx.tag.agent !== undefined;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!sub) ep.parsed_lines += 1;
    try {
      noteRecord(ctx.meta, rec, sub);
      handleRecord(ep, rec, cfg, ctx);
    } catch {
      // one bad record must not stop the rest
    }
  }
}

// ---------- subagents ----------

// <transcript without .jsonl>/subagents/*.jsonl; lstat so that no symlink is followed.
function subagentFiles(transcript, p) {
  const sessionDir = transcript.replace(/\.jsonl$/, '');
  const dir = path.join(sessionDir, 'subagents');
  try {
    if (!fs.lstatSync(sessionDir).isDirectory() || !fs.lstatSync(dir).isDirectory()) return [];
    return fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort()
      .map((name) => ({ name, file: path.join(dir, name) }))
      .filter(({ file }) => fs.lstatSync(file).isFile() && transcriptAllowed(file, p));
  } catch {
    return [];
  }
}

function agentType(file) {
  const meta = file.replace(/\.jsonl$/, '.meta.json');
  let type = '';
  try {
    if (fs.lstatSync(meta).isFile()) type = String(readJson(meta, null)?.agentType ?? '');
  } catch {
    // no meta file
  }
  return type.replace(/[^\w.:-]/g, '').slice(0, 64) || 'subagent';
}

function readSubagents(ep, transcript, p, cfg, meta, budget) {
  for (const { name, file } of subagentFiles(transcript, p)) {
    if (budget <= 0) break;
    try {
      const chunk = readChunk(file, ep._sub[name] || 0, budget);
      ep._sub[name] = chunk.next;
      budget -= Buffer.byteLength(chunk.text);
      parseTranscript(ep, chunk.text, cfg, { root: p.root, meta, prefix: `${name}:`, tag: { agent: agentType(file) } });
    } catch {
      // one unreadable agent file must not stop the rest
    }
  }
}

// What is new in the main transcript, then in the subagent files, within one shared budget.
// `old` is the .cursor entry written by versions that kept the offset there.
function readNew(ep, transcript, p, cfg, meta, old) {
  if (ep._offset === undefined) {
    ep._offset = old?.offset ?? fs.statSync(transcript).size;
    ep._transcript = old?.transcript ?? transcript;
  }
  if (ep._transcript !== transcript) Object.assign(ep, { _transcript: transcript, _offset: 0, _sub: {} });
  const chunk = readChunk(transcript, ep._offset);
  ep._offset = chunk.next;
  parseTranscript(ep, chunk.text, cfg, { root: p.root, meta, prefix: '', tag: {} });
  readSubagents(ep, transcript, p, cfg, meta, MAX_CHUNK - Buffer.byteLength(chunk.text));
}

// ---------- routing log ----------

// The offset is project-wide, so a line lands in one episode only and history is never imported.
function readRoutingLog(ep, p, cursor) {
  const file = path.join(p.claudeHome, 'task-splitter', 'routing-log.md');
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    cursor.splitter_offset ??= 0; // no log yet: all of it will be new
    return;
  }
  if (!(cursor.splitter_offset >= 0 && cursor.splitter_offset <= size)) {
    cursor.splitter_offset = size;
    return;
  }
  const chunk = readChunk(file, cursor.splitter_offset);
  cursor.splitter_offset = chunk.next;
  const project = path.basename(p.root);
  for (const line of chunk.text.split('\n')) {
    const f = line.split('|').map((x) => x.trim());
    if (f.length < 6 || f[1] !== project) continue;
    addSignal(ep, { type: 'splitter', subtype: f[2], start: f[3], final: f[4], outcome: f[5] }, nowIso());
  }
}

// Derive mismatch/rework signals from the splitter signals; each is added once (`of` = splitter i).
function deriveSplitterSignals(ep) {
  const seen = new Set(ep.signals.filter((s) => s.of !== undefined).map((s) => `${s.type}:${s.of}`));
  const failing = Object.entries(ep.checks).filter(([, c]) => c.exit !== 0).map(([k]) => k);
  for (const s of [...ep.signals]) {
    if (s.type !== 'splitter') continue;
    if (s.outcome === 'first-pass' && failing.length && !seen.has(`splitter_mismatch:${s.i}`)) {
      addSignal(ep, { type: 'splitter_mismatch', subtype: s.subtype, failing, of: s.i }, nowIso());
    }
    const corrected = ep.signals.some((x) => x.type === 'user_correction' && x.i > s.i);
    if (corrected && !seen.has(`splitter_rework:${s.i}`)) {
      addSignal(ep, { type: 'splitter_rework', subtype: s.subtype, of: s.i }, nowIso());
    }
  }
}

// ---------- main ----------

function transcriptAllowed(file, p) {
  return typeof file === 'string' && file !== '' && isUnder(file, path.join(p.claudeHome, 'projects'));
}

// The session's own episode, whatever day it started on. Returns { id, ep } or null.
function findEpisode(dir, session) {
  const suffix = `-${session.slice(0, 8)}.json`;
  return fs.readdirSync(dir).filter((n) => n.endsWith(suffix))
    .map((n) => ({ id: n.slice(0, -'.json'.length), ep: readJson(path.join(dir, n), null) }))
    .filter(({ ep }) => ep && ep.session === session && ep.noise !== true)
    .sort((a, b) => String(b.ep.started).localeCompare(String(a.ep.started)))[0] || null;
}

function run(input, opts) {
  const session = sanitizeId(input?.session_id);
  if (!session) return null;
  const p = paths(input.cwd || process.cwd());
  p.cwd = input.cwd || process.cwd();
  if (!isTrusted(p.root)) return null;

  const episodesDir = safeDir(p.root, '.claude/memory/episodes');
  const cursorFile = path.join(p.memDir, '.cursor');
  const cfg = loadConfig();

  return lock(p.memDir, () => {
    const now = nowIso();
    const saved = readJson(cursorFile, null);
    const cursor = saved && typeof saved === 'object' ? saved : {};
    const found = findEpisode(episodesDir, session);
    const id = found?.id ?? `${now.slice(0, 10)}-${session.slice(0, 8)}`;
    const epFile = path.join(episodesDir, id + '.json');
    const ep = found?.ep ?? newEpisode(id, session, p, now);
    for (const k of ['commands', 'signals', 'files_touched', 'prompts']) ep[k] ||= [];
    for (const k of ['_pending', '_hashes', '_sub']) ep[k] ||= {};

    const meta = newMeta();
    if (transcriptAllowed(input.transcript_path, p)) {
      try {
        readNew(ep, input.transcript_path, p, cfg, meta, cursor.sessions?.[session]);
      } catch {
        // unreadable transcript: keep the episode as is
      }
    }
    // headless runs (SDK, subprocess) are not the user's sessions
    if (!found && meta.headless && !cfg.capture_headless) return null;
    try {
      readRoutingLog(ep, p, cursor);
    } catch {
      // routing log is optional
    }
    deriveSplitterSignals(ep);

    ep.updated = now;
    if (opts.end === true) ep.ended = now;
    writeJson(epFile, ep);
    writeJson(cursorFile, cursor);
    return ep;
  });
}

// Whole-session parse for `cli rebuild`: no budget, no routing log, writes nothing.
// Throws when the transcript is unreadable or outside claudeHome/projects.
export function buildEpisode({ transcript, session, root, cwd, cfg = loadConfig() }) {
  const p = { root, cwd: cwd || root, claudeHome: claudeHome() };
  if (!transcriptAllowed(transcript, p)) throw new Error('transcript not allowed: ' + transcript);
  const sid = sanitizeId(session);
  const mtime = fs.statSync(transcript).mtime.toISOString();
  const meta = newMeta();
  const ep = newEpisode('', sid, p, mtime);
  const chunk = readChunk(transcript, 0, Infinity);
  Object.assign(ep, { _transcript: transcript, _offset: chunk.next });
  parseTranscript(ep, chunk.text, cfg, { root, meta, prefix: '', tag: {} });
  readSubagents(ep, transcript, p, cfg, meta, Infinity);
  ep.started = meta.first || mtime;
  ep.updated = ep.ended = meta.last || mtime;
  ep.id = `${ep.started.slice(0, 10)}-${sid.slice(0, 8)}`;
  return { headless: meta.headless, ep };
}

export async function capture(input, opts = {}) {
  try {
    return run(input || {}, opts || {});
  } catch {
    return null;
  }
}

// ---------- CLI entry (hook use) ----------

async function readStdin(max = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of process.stdin) {
    total += c.length;
    if (total > max) break;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

if (isMain(import.meta.url)) {
  setTimeout(() => process.exit(0), 900).unref();
  try {
    const input = JSON.parse(await readStdin());
    await capture(input, { end: process.argv.includes('--end') });
  } catch {
    // silent by contract
  }
  process.exit(0);
}
