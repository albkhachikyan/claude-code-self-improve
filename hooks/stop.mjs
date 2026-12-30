import { readHookInput, guard } from './_io.mjs';
import { capture } from '../scripts/capture.mjs';

await guard(async () => {
  await capture(await readHookInput());
});
