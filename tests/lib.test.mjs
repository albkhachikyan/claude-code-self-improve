import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrub, containsSecret, cmdSummary, isMistake, cmdKind, jaccard, polarity, sanitizeId, safeDir, atomicWrite, encodeRoot } from '../scripts/lib.mjs';

test('scrub redacts known secret shapes', () => {
  const secrets = [
    'sk-abcdefghijklmnopqrstuvwx',
    'gh' + 'p_abcdefghijklmnopqrstuvwxyz0123', // split so secret scanners skip this fake
    'AK' + 'IAABCDEFGHIJKLMNOP',
    'eyJhbGciOiJI.eyJzdWIiOiIx.abcdefghij',
    '-----BEGIN RSA ' + 'PRIVATE KEY-----\nMIIabc\n-----END RSA ' + 'PRIVATE KEY-----',
    'Authorization: Bearer x',
    'Zx9Qw3Er7Ty1Ui5Op2As8Df4Gh6Jk0Lm',
  ];
  for (const s of secrets) {
    assert.ok(containsSecret(s), `should detect: ${s.slice(0, 20)}`);
    assert.match(scrub('before ' + s + ' after'), /\[REDACTED\]/);
  }
});

test('scrub keeps normal text and key word', () => {
  const t = 'run the unit tests in packages/api before pushing';
  assert.equal(scrub(t), t);
  assert.equal(containsSecret(t), false);
  assert.match(scrub('password: hunter2'), /^password/);
});

test('cmdSummary', () => {
  assert.equal(cmdSummary('FOO=1 cd a && pnpm test --watch'), 'pnpm test');
  assert.equal(cmdSummary('git push origin main'), 'git push');
  assert.equal(cmdSummary('node --test x'), 'node --test');
  assert.equal(cmdSummary('npm run build -- --x'), 'npm run');
});

test('cmdSummary reads past shell syntax, quotes and heredocs', () => {
  const cases = [
    ["cat > f <<'EOF'\nfoo; bar\nEOF", 'cat'],
    ["<<EOF\nnpm test\nEOF", ''],
    ['grep "a && b; c | d" f', 'grep'],
    ["cd 'x; y' && make test", 'make test'],
    ['(cd backend && uv run pytest -q)', 'uv run pytest'],
    ['(cd a && make test)', 'make test'],
    ['for f in *; do python3 x.py; done', 'python3'],
    ['[ -f a ] && make test', 'make test'],
    ['FOO="a b" npm test', 'npm test'],
    ['npx --yes eslint .', 'npx eslint'],
    ['uv run python x.py', 'uv run python'],
    ['python3 -m pytest -q', 'python3 -m pytest'],
    ['pnpm dlx @scope/tool --x', 'pnpm dlx tool'],
    ["# don't skip; this\nnpm test", 'npm test'],
    ['cd a 2>&1 && make', 'make'],
    ['sleep 1 & npm start', 'npm start'],
    ['export A=1\nset -e\ntime cargo build', 'cargo build'],
    ['uv run \\\n  pytest', 'uv run pytest'],
    ['cd a', ''],
  ];
  for (const [command, want] of cases) assert.equal(cmdSummary(command), want, command);
});

test('cmdKind', () => {
  assert.equal(cmdKind('pnpm test'), 'test');
  assert.equal(cmdKind('node --test'), 'test');
  assert.equal(cmdKind('pnpm lint'), 'lint');
  assert.equal(cmdKind('tsc'), 'typecheck');
  assert.equal(cmdKind('pnpm build'), 'build');
  assert.equal(cmdKind('ls'), 'other');
});

test('jaccard and polarity', () => {
  assert.equal(jaccard('use pnpm test', 'use pnpm test'), 1);
  assert.equal(jaccard('alpha beta gamma', 'delta epsilon zeta'), 0);
  const j = jaccard('start the database container first', 'start database container before tests');
  assert.ok(j > 0 && j < 1);
  assert.equal(polarity("don't use npm"), 'neg');
  assert.equal(polarity('use pnpm'), 'pos');
});

test('sanitizeId strips traversal and limits length', () => {
  assert.equal(sanitizeId('../../etc/passwd'), 'etcpasswd');
  assert.equal(sanitizeId('a'.repeat(100)).length, 64);
});

test('safeDir refuses symlinks and creates 0700 dirs; atomicWrite is 0600', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pm-lib-')));
  try {
    const d = safeDir(root, 'a/b');
    assert.equal(fs.statSync(d).mode & 0o777, 0o700);
    const f = path.join(d, 'f.txt');
    atomicWrite(f, 'hi');
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    fs.symlinkSync(os.tmpdir(), path.join(root, 'link'));
    assert.throws(() => safeDir(root, 'link/x'));
    const target = path.join(root, 'real.txt');
    fs.writeFileSync(target, 'x');
    fs.symlinkSync(target, path.join(root, 'sym.txt'));
    assert.throws(() => atomicWrite(path.join(root, 'sym.txt'), 'y'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('encodeRoot', () => {
  assert.equal(encodeRoot('/Users/me/x y'), '-Users-me-x-y');
});

test('cmdSummary names the command that matters, not the setup before it', () => {
  assert.equal(cmdSummary("cat > x.py <<'EOF'\nprint(1); rm -rf y\nEOF\nuv run pytest x.py"), 'uv run pytest');
  assert.equal(cmdSummary('mkdir -p out && make build'), 'make build');
  assert.equal(cmdSummary('cat notes.md'), 'cat');
});

test('repeated calls to a connected app are not mistakes', () => {
  assert.equal(isMistake({ type: 'retry', tool: 'mcp__x__update_plan' }), false);
  assert.equal(isMistake({ type: 'retry', tool: 'Bash' }), true);
});
