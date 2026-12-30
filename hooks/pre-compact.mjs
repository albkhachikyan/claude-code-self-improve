// PreCompact (no args) and SessionEnd (--end) share this entry point.
import { readHookInput, guard } from './_io.mjs';
import { capture } from '../scripts/capture.mjs';

await guard(async () => {
  const input = await readHookInput();
  await capture(input, process.argv.includes('--end') ? { end: true } : {});
});
