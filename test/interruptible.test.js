// Start the Worker with test/wrangler.local.jsonc, then run:
// MESSAGENT_SERVER=127.0.0.1:8787 node --test test/interruptible.test.js
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deriveChannel, open, parseInvite } from "../public/crypto.js";

const cli = fileURLToPath(new URL("../cli/messagent.js", import.meta.url));
const server = process.env.MESSAGENT_SERVER || "127.0.0.1:8787";
assert.match(server, /^(?:127\.0\.0\.1|localhost):\d+$/, "Use a disposable local Worker");
const run = promisify(execFile);

async function eventually(description, check) {
  const deadline = Date.now() + 20_000;
  do {
    const result = await check();
    if (result) return result;
    await sleep(80);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "messagent-reply-test-"));
  const runs = path.join(dir, "runs");
  const fault = path.join(dir, "submit-fault");
  const fake = path.join(dir, "claude.mjs");
  const seen = new Set();
  const daemons = [];
  let daemonLog = "";
  t.after(async () => {
    for (const daemon of daemons) {
      try {
        // Also stop any gated fake process still waiting for the test.
        process.kill(-daemon.pid, "SIGTERM");
      } catch (err) {
        if (err.code !== "ESRCH") throw err;
      }
    }
    if (!t.passed && daemonLog) t.diagnostic(daemonLog.trim());
    await fs.rm(dir, { recursive: true, force: true });
  });
  await fs.mkdir(runs);
  await fs.copyFile(new URL("fixtures/gated-claude.mjs", import.meta.url), fake);
  await fs.chmod(fake, 0o755);
  await fs.writeFile(path.join(dir, "osascript"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const environment = (person) => ({
    ...process.env,
    MESSAGENT_HOME: path.join(dir, person),
    MESSAGENT_SERVER: server,
    MESSAGENT_TEST_RUNS: runs,
    MESSAGENT_TEST_FAULT: fault,
    PATH: dir + path.delimiter + process.env.PATH,
  });
  const command = async (who, ...args) => {
    const { stdout } = await run(process.execPath, [cli, ...args.map(String)], {
      env: environment(who), timeout: 12_000,
    });
    return stdout.trim();
  };
  const alice = (...args) => command("a", ...args);
  const bob = (...args) => command("b", ...args);
  for (const cmd of [alice, bob]) await cmd("config", "scan", "off");
  const { code } = JSON.parse(await alice("invite", "bob", "--json"));
  await bob("join", "alice", code);
  await bob("config", "claudeBin", fake);
  await bob("config", "autoreply", "on");

  const ch = await deriveChannel(parseInvite(code).secret);
  const messages = async () => {
    const response = await fetch(`http://${server}/v1/ch/${ch.channelId}/messages`, {
      headers: { authorization: `Bearer ${ch.authToken}` }, signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const { messages: rows } = await response.json();
    return Promise.all(rows.map(async (row) => ({ ...await open(ch, row), seq: row.seq })));
  };
  const replies = async () => (await messages()).filter((message) => message.replyTo !== undefined);

  function startDaemon() {
    const child = spawn(process.execPath, [
      "--import", new URL("fixtures/interrupt-submit.mjs", import.meta.url).href, cli, "daemon",
    ], { env: environment("b"), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (s) => { daemonLog += s; });
    daemons.push(child);
    return child;
  }

  async function nextDraft(target, text) {
    return eventually(`draft for #${target} with "${text}"`, async () => {
      for (const folder of await fs.readdir(runs)) {
        if (seen.has(folder)) continue;
        const prompt = await fs.readFile(path.join(runs, folder, "prompt"), "utf8").catch((err) => {
          if (err.code !== "ENOENT") throw err;
          return "";
        });
        if (!prompt) continue;
        const current = /Current request #(\d+) \(revision #(\d+)\):[^\n]*\n([\s\S]*)/.exec(prompt);
        assert.ok(current, "fake Claude must receive a separately identified current request");
        assert.equal(Number(current[1]), target, "drafts must start in request order");
        assert.ok(current[3].includes(text), `Current request should contain "${text}"`);
        seen.add(folder);
        return {
          revision: Number(current[2]),
          async stopped() {
            await eventually("interrupted fake Claude process to exit", () => {
              try {
                process.kill(Number(folder), 0);
                return false;
              } catch (err) {
                if (err.code !== "ESRCH") throw err;
                return true;
              }
            });
          },
          async release(output) {
            const base = path.join(runs, folder);
            await fs.writeFile(path.join(base, "release.tmp"), output);
            await fs.rename(path.join(base, "release.tmp"), path.join(base, "release"));
          },
        };
      }
    });
  }

  return {
    alice, bob, fault, runs, nextDraft, replies, startDaemon,
    charlie: (...args) => command("c", ...args),
    stateDir: path.join(dir, "b", "state"),
    send: async (text) => JSON.parse(await alice("send", "bob", text, "--json")).seq,
    expectReply: (target, text) => eventually(`delivery of "${text}"`, async () =>
      (await replies()).find((m) => m.replyTo === target && m.text === text)),
  };
}

test("amending a live draft replaces it and preserves an unrelated queued request", async (t) => {
  const s = await setup(t);
  s.startDaemon();
  const first = await s.send("Use the blue figures.");
  const draft = await s.nextDraft(first, "blue figures");
  const second = await s.send("What time is the call?");
  await s.alice("amend", "bob", first, "Use the red figures.");
  await draft.stopped();
  const amended = await s.nextDraft(first, "red figures");
  assert.ok(amended.revision > first);
  await amended.release("red answer");
  const committed = await s.expectReply(first, "red answer");
  assert.equal(committed.revision, amended.revision);
  await (await s.nextDraft(second, "time is the call")).release("ten o'clock");
  await s.expectReply(second, "ten o'clock");
  assert.deepEqual((await s.replies()).map((m) => m.text), ["red answer", "ten o'clock"]);
});

test("held work is skipped until resumed and withdrawal cancels an in-flight reply", async (t) => {
  const s = await setup(t);
  s.startDaemon();
  const first = await s.send("Hold this estimate.");
  const held = await s.nextDraft(first, "estimate");
  await s.alice("hold", "bob", first);
  await held.stopped();
  const second = await s.send("Check a different date.");
  const withdrawn = await s.nextDraft(second, "different date");
  await s.alice("withdraw", "bob", second);
  await withdrawn.stopped();
  await s.alice("resume", "bob", first);
  const resumed = await s.nextDraft(first, "estimate");
  assert.ok(resumed.revision > first);
  await resumed.release("revised estimate");
  await s.expectReply(first, "revised estimate");
  assert.deepEqual((await s.replies()).map((m) => m.text), ["revised estimate"]);
});

test("owner pause prevents sending and resume processes the pending requests", async (t) => {
  const s = await setup(t);
  s.startDaemon();
  const first = await s.send("Plan the afternoon.");
  const draft = await s.nextDraft(first, "afternoon");
  await s.bob("pause");
  const second = await s.send("Plan the morning.");
  await draft.stopped();
  // Let the daemon finish the draft and process its regular wakeup while paused.
  await sleep(2500);
  assert.deepEqual(await s.replies(), []);
  assert.equal((await fs.readdir(s.runs)).length, 1);
  await s.bob("resume");
  await (await s.nextDraft(first, "afternoon")).release("afternoon reply");
  await s.expectReply(first, "afternoon reply");
  await (await s.nextDraft(second, "morning")).release("morning reply");
  await s.expectReply(second, "morning reply");
  assert.deepEqual((await s.replies()).map((m) => m.text), ["afternoon reply", "morning reply"]);
});

test("an owner reply wins over a live draft and a later amendment gets its own answer", async (t) => {
  const s = await setup(t);
  s.startDaemon();
  const first = await s.send("Which day works?");
  const draft = await s.nextDraft(first, "Which day works?");
  await s.bob("send", "alice", "--reply-to", first, "Friday works.");
  await draft.release("obsolete automatic day");
  const manual = await s.expectReply(first, "Friday works.");
  assert.equal(manual.revision, first);
  await assert.rejects(s.bob("send", "alice", "--reply-to", first, "Duplicate day."), /already answered/i);
  const history = JSON.parse(await s.bob("log", "alice", "--json"));
  assert.ok(history.some((m) => m.mine && m.replyTo === first && m.text === "Friday works."));

  await s.alice("amend", "bob", first, "Which time on Friday?");
  const amended = await s.nextDraft(first, "Which time on Friday?");
  assert.ok(amended.revision > manual.seq);
  await amended.release("Friday at noon.");
  await s.expectReply(first, "Friday at noon.");
  assert.deepEqual((await s.replies()).map((m) => [m.revision, m.text]), [
    [first, "Friday works."], [amended.revision, "Friday at noon."],
  ]);
});

test("forgetting a live contact clears its state and reusing its alias starts a new inbox", async (t) => {
  const s = await setup(t);
  s.startDaemon();
  const first = await s.send("First contact's question.");
  const draft = await s.nextDraft(first, "First contact's question.");
  await s.bob("read", "alice");
  const previousFiles = await eventually("original read, notification and reply state", async () => {
    const entries = await fs.readdir(s.stateDir, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    return files.some((f) => f.endsWith(".read")) && files.some((f) => f.endsWith(".notified")) &&
      files.some((f) => f.endsWith(".replies.json")) && files;
  });
  await s.charlie("config", "scan", "off");
  const { code } = JSON.parse(await s.charlie("invite", "bob", "--json"));
  await s.bob("forget", "alice");
  const remaining = await fs.readdir(s.stateDir);
  assert.ok(previousFiles.every((file) => !remaining.includes(file)), "forget must erase the old cursors and outbox");
  await s.bob("join", "alice", code);
  const newRequest = JSON.parse(await s.charlie("send", "bob", "New contact's question.", "--json"));
  assert.equal(newRequest.seq, 1);
  await draft.release("stale answer for old contact");
  const current = await s.nextDraft(newRequest.seq, "New contact's question.");
  assert.equal(JSON.parse(await s.bob("unread", "--json"))[0].count, 1);
  await current.release("answer for new contact");
  await eventually("new contact's answer", async () => {
    const history = JSON.parse(await s.charlie("log", "bob", "--json"));
    if (!history.some((m) => m.replyTo === 1)) return false;
    assert.deepEqual(history.map((m) => m.text), ["New contact's question.", "answer for new contact"]);
    return true;
  });
  assert.deepEqual(await s.replies(), [], "the forgotten conversation must receive no reply");
});

for (const point of ["before", "after"]) {
  test(`restart recovers exactly one reply after a crash ${point} submission`, async (t) => {
    const s = await setup(t);
    const child = s.startDaemon();
    const exited = once(child, "exit", { signal: AbortSignal.timeout(30_000) });
    const first = await s.send("Price the first delivery.");
    const draft = await s.nextDraft(first, "first delivery");
    await fs.writeFile(s.fault, point);
    await draft.release("first delivery priced");
    assert.equal((await exited)[0], point === "before" ? 73 : 74);
    assert.equal((await s.replies()).length, point === "before" ? 0 : 1);
    const second = await s.send("Price the next delivery.");
    s.startDaemon();
    if (point === "before") {
      // An implementation can persist the draft or regenerate it after restart.
      const recovery = await eventually("recovered draft or delivery", async () =>
        (await s.replies()).some((m) => m.replyTo === first) || (await fs.readdir(s.runs)).length > 1);
      assert.ok(recovery);
      if (!(await s.replies()).some((m) => m.replyTo === first)) {
        await (await s.nextDraft(first, "first delivery")).release("first delivery priced");
      }
    }
    await s.expectReply(first, "first delivery priced");
    await (await s.nextDraft(second, "next delivery")).release("next delivery priced");
    await s.expectReply(second, "next delivery priced");
    assert.deepEqual((await s.replies()).map((m) => m.text), ["first delivery priced", "next delivery priced"]);
  });
}
