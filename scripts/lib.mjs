// Shared primitives for project-memory. Contract: references/schema.md §2, §3.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ---------- small helpers ----------

// True when the module is the script being run. install.sh links the skill folder, and Node gives the
// real path in import.meta.url but the linked one in argv, so compare real paths.
export function isMain(url) {
  return Boolean(process.argv[1]) && realOr(process.argv[1]) === realOr(fileURLToPath(url));
}

export const nowIso = () => new Date().toISOString();

export function sha1(str) {
  return crypto.createHash('sha1').update(str).digest('hex');
}

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sha256File(file) {
  try {
    return sha256(fs.readFileSync(file));
  } catch {
    return null;
  }
}

// Minimal argv parser: { _: [positionals], flags: { name: value|true } }
export function parseArgs(argv, valueFlags = []) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      if (valueFlags.includes(name)) out.flags[name] = argv[++i];
      else out.flags[name] = true;
    } else out._.push(a);
  }
  return out;
}

// ---------- paths ----------

export function pmHome() {
  return process.env.PM_HOME || path.join(os.homedir(), '.claude', 'project-memory');
}

export function claudeHome() {
  return process.env.PM_CLAUDE_HOME || path.join(os.homedir(), '.claude');
}

function realOr(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function projectRoot(cwd) {
  cwd = realOr(cwd || process.cwd());
  try {
    const out = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      timeout: 500,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) return realOr(out);
  } catch {
    // not a git repo or git missing
  }
  return cwd;
}

export function encodeRoot(root) {
  return root.replace(/[^A-Za-z0-9]/g, '-');
}

export function paths(cwd) {
  const root = projectRoot(cwd);
  const encoded = encodeRoot(root);
  const ch = claudeHome();
  return {
    root,
    memDir: path.join(root, '.claude', 'memory'),
    pmHome: pmHome(),
    claudeHome: ch,
    encoded,
    nativeDir: path.join(ch, 'projects', encoded, 'memory'),
  };
}

// ---------- filesystem safety ----------

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// Walk root -> root/rel, refusing symlinks; create missing dirs (0700) when create is true.
function walkSafe(root, rel, create) {
  let cur = root;
  for (const part of rel.split(/[\\/]+/).filter(Boolean)) {
    if (part === '..') throw new Error('unsafe path: ' + rel);
    cur = path.join(cur, part);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch {
      // missing
    }
    if (st) {
      if (st.isSymbolicLink()) throw new Error('symlink refused: ' + cur);
      if (!st.isDirectory()) throw new Error('not a directory: ' + cur);
    } else if (create) {
      fs.mkdirSync(cur, { mode: 0o700 });
    } else {
      return cur; // missing, nothing deeper to check
    }
  }
  if (create || fs.existsSync(cur)) {
    const real = fs.realpathSync(cur);
    const realRoot = fs.realpathSync(root);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new Error('path escapes root: ' + cur);
    }
  }
  return cur;
}

export function safeDir(root, rel) {
  return walkSafe(root, rel, true);
}

export function checkDir(root, rel) {
  return walkSafe(root, rel, false);
}

export function atomicWrite(file, data) {
  if (isSymlink(file)) throw new Error('symlink refused: ' + file);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // already gone
    }
    throw e;
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function lock(memDir, fn) {
  const dir = path.join(memDir, '.lock');
  const deadline = Date.now() + 1000;
  for (;;) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(dir).mtimeMs > 5000) {
          fs.rmdirSync(dir);
          continue;
        }
      } catch {
        continue; // vanished, retry
      }
      if (Date.now() >= deadline) throw new Error('LOCKED');
      sleepMs(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(dir);
    } catch {
      // ignore
    }
  }
}

export function sanitizeId(s) {
  return String(s ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
}

export function isUnder(child, parent) {
  try {
    const c = fs.realpathSync(child);
    const p = fs.realpathSync(parent);
    return c === p || c.startsWith(p + path.sep);
  } catch {
    return false;
  }
}

// ---------- scrubbing ----------

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /sk-ant-[A-Za-z0-9_-]{16,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
  /eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/g,
];
const KEY_VALUE = /\b(bearer|token|password|passwd|pwd|secret|api[_-]?key|auth)\b(\s*[:=]\s*|\s+)\S+/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const LONG_TOKEN = /[A-Za-z0-9+/_=-]{20,}/g;

function entropy(s) {
  const freq = new Map();
  for (const ch of s) freq.set(ch, (freq.get(ch) || 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function looksLikeSecretToken(t) {
  return /[A-Za-z]/.test(t) && /\d/.test(t) && entropy(t) >= 3.5;
}

export function scrub(str) {
  let s = String(str ?? '');
  for (const re of SECRET_PATTERNS) s = s.replace(re, '[REDACTED]');
  s = s.replace(KEY_VALUE, (_m, key, sep) => `${key}${sep}[REDACTED]`);
  s = s.replace(EMAIL, '[EMAIL]');
  s = s.replace(LONG_TOKEN, (t) => (looksLikeSecretToken(t) ? '[REDACTED]' : t));
  return s;
}

export function containsSecret(str) {
  const s = String(str ?? '');
  return scrub(s) !== s;
}

export function cap(str, n) {
  const s = String(str ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// Tax IDs, phone and account numbers. Kept out of containsSecret so rules may hold long numbers.
export const maskNumbers = (str) => String(str ?? '').replace(/\d{6,}/g, '[NUM]');

// Every stored piece of session text goes through this.
export const clean = (str, n) => cap(maskNumbers(scrub(str)), n);

// ---------- signals ----------

export const slashOnly = (text) => !String(text ?? '').replace(/(^|\s)\/[A-Za-z][\w:-]*/g, ' ').trim();

// Exit 1 from these means "nothing found", not a mistake.
const EXPECTED_EXIT_1 = new Set(['grep', 'rg', 'ls', 'test', 'diff', 'find', 'cat', 'which', 'pgrep']);

export function isMistake(s) {
  switch (s?.type) {
    case 'user_correction': case 'user_rejection': return !slashOnly(s.text);
    case 'splitter_mismatch': case 'splitter_rework': return true;
    // repeating a call to a connected app (progress updates, polling) is normal
    case 'retry': return !String(s.tool).startsWith('mcp__');
    case 'splitter': return s.outcome !== 'first-pass';
    case 'tool_error':
      return !(s.class === 'exit_code' && s.exit === 1 && EXPECTED_EXIT_1.has(String(s.cmd || '').split(' ')[0]));
    default: return false;
  }
}

export function isNoise(ep) {
  if (ep.noise === true) return true;
  return !ep.commands?.length && !ep.files_touched?.length && !ep.prompts?.length
    && (ep.signals || []).every((s) => String(s.type).startsWith('splitter'));
}

export const signalKey = (s) => [s.type, s.tool, s.cmd, s.class].map((x) => x || '').join('|');

// ---------- commands ----------

const SKIP_WORDS = new Set(['cd', 'for', 'while', 'until', 'if', 'case', 'done', 'fi', 'esac', 'set', 'export', 'source', '[', '[[']);
const RUNNERS = new Set(['uv run', 'poetry run', 'pnpm exec', 'pnpm dlx', 'yarn dlx', 'python -m', 'python3 -m']);
const LEADING_SYNTAX = /^(?:[\s({!]+|(?:do|then|else|time)(?=\s|$))+/;
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=(?:"(?:\\.|[^"\\])*"|'[^']*'|`[^`]*`|\$\([^)]*\)|\\.|[^\s"'`\\])*\s*/;

// Index of the newline that ends the heredoc's closing line, or the end of the text.
function heredocEnd(s, nl, word) {
  for (let from = nl + 1; from < s.length;) {
    let to = s.indexOf('\n', from);
    if (to < 0) to = s.length;
    if (s.slice(from, to).trim() === word) return to;
    from = to + 1;
  }
  return s.length;
}

// Cut at shell separators outside quotes; comments and heredoc bodies are data, not commands.
function segments(command) {
  const s = command.replace(/\\\r?\n/g, ' ');
  const out = [];
  let cur = '';
  let quote = '';
  let ends = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && quote !== "'") {
      cur += c + (s[++i] ?? '');
    } else if (quote) {
      if (c === quote) quote = '';
      cur += c;
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
      cur += c;
    } else if (c === '#' && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++;
    } else if (s.startsWith('<<<', i)) {
      cur += '<<<';
      i += 2;
    } else if (c === ';' || c === '|' || c === '\n'
      // the & in 2>&1 and &> is a redirect, not a separator
      || (c === '&' && s[i - 1] !== '>' && s[i - 1] !== '<' && s[i + 1] !== '>')) {
      out.push(cur);
      cur = '';
      if (c === '\n') while (ends.length) i = heredocEnd(s, i, ends.shift());
    } else {
      const end = /^<<-?\s*(['"]?)([\w-]+)\1/.exec(s.slice(i, i + 80));
      if (end) ends.push(end[2]);
      cur += end ? end[0] : c;
      if (end) i += end[0].length - 1;
    }
  }
  out.push(cur);
  return out;
}

// These set up or show things; the command that matters usually comes after them.
const MINOR = new Set(['cat', 'echo', 'printf', 'head', 'tail', 'sleep', 'mkdir', 'ls', 'pwd', 'wc', 'date']);

export function cmdSummary(command) {
  const all = segments(String(command ?? '')).map(segmentSummary).filter(Boolean);
  return all.find((c) => !MINOR.has(c.split(' ')[0])) || all[0] || '';
}

function segmentSummary(seg) {
  let rest = seg.replace(LEADING_SYNTAX, '');
  while (ASSIGNMENT.test(rest)) rest = rest.replace(ASSIGNMENT, '');
  const toks = rest.replace(/[\s)]+$/, '').split(/\s+/).filter(Boolean);
  if (!toks.length || SKIP_WORDS.has(toks[0])) return '';
  const binary = path.basename(toks[0]);
  if (!/^[A-Za-z0-9_][\w.+-]*$/.test(binary)) return '';
  const second = toks[1];
  if (binary === 'node' && second === '--test') return 'node --test';
  // Runners say little alone, so keep the tool they run.
  const runner = binary === 'npx' || binary === 'bunx' ? [binary]
    : RUNNERS.has(`${binary} ${second}`) ? [binary, second] : null;
  if (runner) {
    const target = path.basename(toks.slice(runner.length).find((t) => !t.startsWith('-')) || '');
    return (/^[\w.@-]+$/.test(target) ? [...runner, target] : runner).join(' ');
  }
  if (second && /^[a-z][a-z0-9:_-]*$/.test(second)) return `${binary} ${second}`;
  return binary;
}

export function cmdKind(summary) {
  const s = String(summary ?? '');
  if (/\b(test|jest|vitest|pytest|mocha|--test|rspec|phpunit)\b/.test(s)) return 'test';
  if (/\b(lint|eslint|ruff|flake8|clippy|biome)\b/.test(s)) return 'lint';
  if (/\b(tsc|typecheck|mypy|pyright)\b/.test(s)) return 'typecheck';
  if (/\b(build|compile|make)\b/.test(s)) return 'build';
  return 'other';
}

// ---------- text similarity ----------

const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'when', 'this', 'that', 'from', 'into', 'use', 'are', 'was', 'you']);

export function tokens(str) {
  return String(str ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t));
}

export function jaccard(a, b) {
  const A = new Set(tokens(a));
  const B = new Set(tokens(b));
  if (!A.size && !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

const NEG = /(^|[^\p{L}\p{N}'])(not|no|never|don't|dont|avoid|without|instead|stop|нет|не|չ|մի)(?![\p{L}\p{N}])/u;

export function polarity(str) {
  return NEG.test(String(str ?? '').toLowerCase().replace(/’/g, "'")) ? 'neg' : 'pos';
}

// ---------- JSON files ----------

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, obj) {
  atomicWrite(file, JSON.stringify(obj, null, 2) + '\n');
}

export function readJsonl(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // skip bad line
    }
  }
  return rows;
}

export function writeJsonl(file, rows) {
  atomicWrite(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}

// ---------- trust ----------

const trustFile = () => path.join(pmHome(), 'trust.json');

export function loadTrust() {
  const t = readJson(trustFile(), null);
  if (!t || typeof t !== 'object' || typeof t.projects !== 'object' || !t.projects) {
    return { v: 1, projects: {} };
  }
  return t;
}

export function saveTrust(t) {
  const dir = pmHome();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(trustFile(), t);
}

export function isTrusted(root) {
  if (!loadTrust().projects[root]) return false;
  try {
    checkDir(root, '.claude/memory');
    return true;
  } catch {
    return false;
  }
}

// ---------- config ----------

export const DEFAULT_CONFIG = {
  max_rules: 30,
  mirror: true,
  capture_headless: false,
  store_prompts: true,
  corrections: {
    start: [
      'no', 'nope', 'wrong', "don't", 'do not', 'stop', 'not that', 'instead', 'undo', 'revert',
      'why did you', "that's not", 'incorrect', 'actually',
      'нет', 'не так', 'неправильно', 'не надо', 'стоп', 'отмени', 'верни', 'почему ты', 'зачем ты',
      'ոչ', 'չէ', 'սխալ', 'մի արա', 'կանգնիր', 'ինչու ես', 'հետ բեր',
    ],
    anywhere: [
      "doesn't work", "didn't work", 'not working', 'still broken', 'still failing', 'you broke',
      'не работает', 'сломал', 'չի աշխատում',
    ],
    exclusions: ['no problem', 'no worries', 'no thanks', "nope, that's fine", 'actually, great'],
  },
};

export function loadConfig() {
  const user = readJson(path.join(pmHome(), 'config.json'), {}) || {};
  const cfg = { ...DEFAULT_CONFIG, ...user };
  cfg.corrections = { ...DEFAULT_CONFIG.corrections, ...(user.corrections || {}) };
  if (!Number.isFinite(cfg.max_rules) || cfg.max_rules < 1) cfg.max_rules = DEFAULT_CONFIG.max_rules;
  return cfg;
}

// ---------- episodes ----------

// All episode files of a project, oldest first (by `started`).
export function listEpisodes(memDir) {
  const dir = path.join(memDir, 'episodes');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const eps = [];
  for (const n of names) {
    const ep = readJson(path.join(dir, n), null);
    if (ep && typeof ep === 'object' && ep.id) eps.push(ep);
  }
  return eps.sort((a, b) => String(a.started).localeCompare(String(b.started)) || a.id.localeCompare(b.id));
}
