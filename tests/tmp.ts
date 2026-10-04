/**
 * Test temp directories that clean up after themselves.
 *
 * `tempDir("henry-foo-")` creates a directory under os.tmpdir() and removes it when the test
 * process exits. Only directories this process created are ever removed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const created = new Set<string>();
let hooked = false;

function cleanup(): void {
  for (const dir of created) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort: a leftover temp dir must never fail a test run
    }
  }
  created.clear();
}

export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.add(dir);
  if (!hooked) {
    hooked = true;
    process.on("exit", cleanup);
  }
  return dir;
}
