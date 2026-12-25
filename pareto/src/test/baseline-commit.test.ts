import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const attack = fileURLToPath(new URL("../adversarial-attack.js", import.meta.url));

test("an attack run refuses to start without a baseline commit", () => {
  for (const args of [[], ["--baseline-commit"], ["--allow-dirty", "--budget", "1"]]) {
    const run = spawnSync(process.execPath, [attack, ...args], { encoding: "utf8", timeout: 20_000 });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /--baseline-commit <hash>/);
  }
});

test("a named baseline passes that check", () => {
  const run = spawnSync(process.execPath, [attack, "--baseline-commit", "0708505", "--allow-dirty", "--targets", "no-such-target"], { encoding: "utf8", timeout: 20_000 });
  assert.match(run.stderr, /unknown target: no-such-target/);
});
