// Shared helpers for hook entry points. Hooks must never fail loudly or hang.

const MAX_BYTES = 1024 * 1024;
const IDLE_MS = 300;

// Read stdin (max 1 MiB) and parse it as JSON. Returns {} on any problem.
export function readHookInput() {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.pause();
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        resolve({});
      }
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(finish, IDLE_MS);
    };
    try {
      if (process.stdin.isTTY) return resolve({});
      process.stdin.on('data', (c) => {
        total += c.length;
        if (total > MAX_BYTES) return finish();
        chunks.push(c);
        arm();
      });
      process.stdin.on('end', finish);
      process.stdin.on('error', finish);
      arm();
    } catch {
      resolve({});
    }
  });
}

// Run fn with a 900 ms watchdog; swallow every error; always exit 0.
export async function guard(fn) {
  setTimeout(() => process.exit(0), 900).unref();
  try {
    await fn();
  } catch {
    // silent by contract
  }
  process.exit(0);
}
