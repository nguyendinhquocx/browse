import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import path from "node:path"

// The Side Panel's direct-recording flow runs against the real worker (index.ts), which needs a fake WebSocket and
// installs globals — so it runs in its own bun test process, exactly like the other isolated files.
const file = path.join(import.meta.dir, "isolated", "macro-recording-ui.ts")
test("isolated/macro-recording-ui.ts", () => {
  const result = spawnSync(process.execPath, ["test", file], { encoding: "utf8", timeout: 90_000 })
  expect(result.stdout + "\n" + result.stderr).toMatch(/ 0 fail/)
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
}, 100_000)
