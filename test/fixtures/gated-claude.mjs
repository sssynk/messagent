#!/usr/bin/env node
// Test double for the local Claude process. Each run waits for the test to release its reply.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const folder = path.join(process.env.MESSAGENT_TEST_RUNS, String(process.pid));
await mkdir(folder);
await writeFile(path.join(folder, "prompt.tmp"), prompt);
await rename(path.join(folder, "prompt.tmp"), path.join(folder, "prompt"));

const deadline = Date.now() + 45_000;
while (Date.now() < deadline) {
  try {
    const reply = await readFile(path.join(folder, "release"), "utf8");
    process.stdout.write(reply);
    process.exit(0);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  await sleep(40);
}
throw new Error("Timed out waiting for test to release the fake reply");
