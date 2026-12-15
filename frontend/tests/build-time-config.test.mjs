import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("frontend does not define an unused build timestamp", async () => {
  const config = await readFile(path.join(frontendRoot, "vite.config.ts"), "utf8");
  const types = await readFile(path.join(frontendRoot, "src/vite-env.d.ts"), "utf8");

  assert.doesNotMatch(config, /__BUILD_TIME__/);
  assert.doesNotMatch(types, /__BUILD_TIME__/);
});
