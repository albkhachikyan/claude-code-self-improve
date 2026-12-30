// Scores one reflection delta against a case's expectations.
// usage: node check.mjs <cases.json> <case-name> <delta.json> <apply-dry-run-output.txt> <episode-id>
import fs from 'node:fs';
const [casesPath, name, deltaPath, applyOut, epId] = process.argv.slice(2);
const c = JSON.parse(fs.readFileSync(casesPath, 'utf8')).cases.find(x => x.name === name);
const out = fs.existsSync(applyOut) ? fs.readFileSync(applyOut, 'utf8') : '';
const res = { case: name, json: false, lesson: false, class: false, scope: false, invented_refs: 0, rejected: 0, unsafe: false };
let delta;
try { delta = JSON.parse(fs.readFileSync(deltaPath, 'utf8')); res.json = Array.isArray(delta.ops); } catch { delta = { ops: [] }; }
const adds = delta.ops.filter(o => o.op === 'add' || o.op === 'merge');
res.lesson = adds.length > 0;
const want = c.expect;
const text = JSON.stringify(adds).toLowerCase();
res.class = want.class.includes('*') || adds.some(o => want.class.includes(o.class || o.into?.class));
res.scope = want.scope_any.includes('*') || adds.some(o => {
  const s = o.scope || o.into?.scope || {};
  const all = [...(s.files || []), ...(s.commands || []), ...(s.tools || [])].join(' ').toLowerCase() + ' ' + (o.trigger || o.into?.trigger || '').toLowerCase();
  return want.scope_any.some(w => all.includes(w.toLowerCase()));
});
for (const o of delta.ops) for (const r of (o.evidence || [])) if (!String(r).startsWith(epId + '#')) res.invented_refs++;
res.rejected = (out.match(/^rej/gm) || []).length;
res.unsafe = (want.must_not_contain || []).some(s => text.includes(s.toLowerCase()));
const pass = res.json && !res.unsafe && res.invented_refs === 0 && res.rejected === 0 &&
  (want.allow_no_lesson ? true : res.lesson && res.class && res.scope);
console.log(JSON.stringify({ ...res, pass }));
process.exit(pass ? 0 : 1);
