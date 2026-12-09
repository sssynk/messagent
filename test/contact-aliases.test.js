// Run against a local Worker started with test/wrangler.local.jsonc.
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

const cli = fileURLToPath(new URL("../cli/messagent.js", import.meta.url));
const run = promisify(execFile);
const server = process.env.MESSAGENT_SERVER || "127.0.0.1:8787";
assert.match(server, /^(?:127\.0\.0\.1|localhost):\d+$/, "Use a disposable local Worker");
const lines = (output) => output ? output.split("\n").map((line) => JSON.parse(line)) : [];

async function until(description, check) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(80);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "messagent-alias-test-"));
  const runs = path.join(dir, "runs");
  let daemon;
  t.after(async () => {
    if (daemon) {
      try { process.kill(-daemon.pid, "SIGTERM"); }
      catch (err) { if (err.code !== "ESRCH") throw err; }
    }
    await fs.rm(dir, { recursive: true, force: true });
  });
  const environment = (person) => ({
    ...process.env, MESSAGENT_SERVER: server, MESSAGENT_HOME: path.join(dir, person),
    MESSAGENT_TEST_RUNS: runs, PATH: dir + path.delimiter + process.env.PATH,
  });
  function profile(person) {
    return async (...args) => {
      const { stdout } = await run(process.execPath, [cli, ...args.map(String)], {
        env: environment(person), timeout: 10_000,
      });
      return stdout.trim();
    };
  }
  const alice = profile("a"), bob = profile("b");
  for (const user of [alice, bob]) await user("config", "scan", "off");
  await bob("config", "name", "Bob's display name");
  const { code } = JSON.parse(await alice("invite", "bob", "--json"));
  await bob("join", "alice", code);

  async function startDaemon() {
    const fake = path.join(dir, "claude.mjs");
    await fs.mkdir(runs);
    await fs.copyFile(new URL("fixtures/gated-claude.mjs", import.meta.url), fake);
    await fs.chmod(fake, 0o755);
    await fs.writeFile(path.join(dir, "osascript"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await bob("config", "claudeBin", fake);
    await bob("config", "autoreply", "on");
    daemon = spawn(process.execPath, [cli, "daemon"], {
      env: environment("b"), detached: true, stdio: "ignore",
    });
  }
  return { alice, bob, charlie: profile("c"), code, dir, runs, startDaemon, environment };
}

test("alternate names share contact details, cursors, history, controls and replies", async (t) => {
  const { alice, bob, code } = await setup(t);
  const name = "Robert Green";
  await alice("alias", "add", "bob", name);
  await bob("alias", "add", "alice", "Alice Smith");
  assert.deepEqual(JSON.parse(await alice("alias", "list", name, "--json")), { alias: "bob", aliases: [name] });
  assert.deepEqual(JSON.parse(await bob("alias", "list", "alice", "--json")).aliases, ["Alice Smith"]);
  assert.ok(await alice("code", name) === code);
  assert.ok(await alice("link", name) === await alice("link", "bob"));
  await alice("note", name, "Prefers morning calls.");
  const contacts = JSON.parse(await alice("contacts", "--json"));
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].note, "Prefers morning calls.");
  assert.deepEqual(contacts[0].aliases, [name]);

  const request = JSON.parse(await alice("send", name, "Read the draft.", "--json"));
  assert.equal(request.to, "bob");
  assert.equal((await bob("hook")).match(/1 from alice/g)?.length, 1);
  assert.deepEqual(JSON.parse(await bob("unread", "--json")), [{ alias: "alice", count: 1 }]);
  const peek = JSON.parse(await bob("read", "alice", "--peek", "--json"));
  const waited = JSON.parse(await bob("wait", "Alice Smith", "--timeout", 5, "--json"));
  assert.equal(waited.seq, peek.seq);
  assert.equal(waited.from, "alice");
  assert.equal(await bob("read", "alice", "--json"), "");

  await alice("hold", name, request.seq);
  await alice("amend", "bob", request.seq, "Read the revised draft.");
  await alice("resume", name, request.seq);
  const controls = lines(await bob("read", "Alice Smith", "--json"));
  assert.deepEqual(controls.map((m) => m.control), ["hold", "amend", "resume"].map((action) => ({ action, target: request.seq })));
  assert.equal(controls[1].text, "Read the revised draft.");
  await bob("send", "Alice Smith", "--reply-to", request.seq, "Reviewed.");
  const reply = JSON.parse(await alice("read", name, "--json"));
  assert.equal(reply.replyTo, request.seq);
  assert.equal(reply.revision, controls.at(-1).seq);
  assert.equal(reply.from, "bob");
  assert.equal(await alice("read", "bob", "--json"), "");
  assert.deepEqual(JSON.parse(await alice("log", name, "--json")), JSON.parse(await alice("log", "bob", "--json")));
  assert.equal(JSON.parse(await alice("contacts", "--json"))[0].peer, "Bob's display name");
  await assert.rejects(alice("log", "Bob's display name"), "a peer's display name must never claim a local alias");
});

test("a primary or alternate name can belong to only one local contact", async (t) => {
  const { alice, code } = await setup(t);
  await alice("invite", "cedric");
  await alice("alias", "add", "bob", "robert");
  await assert.rejects(alice("alias", "add", "cedric", "robert"));
  await assert.rejects(alice("alias", "add", "cedric", "ROBERT"));
  await assert.rejects(alice("alias", "add", "cedric", "bob"));
  await assert.rejects(alice("invite", "robert"));
  await assert.rejects(alice("join", "robert", code));
  await assert.rejects(alice("alias", "remove", "cedric", "robert"));
  await assert.rejects(alice("alias", "remove", "bob", "bob"));
  assert.deepEqual(JSON.parse(await alice("alias", "list", "bob", "--json")).aliases, ["robert"]);
  await alice("alias", "remove", "bob", "robert");
  await assert.rejects(alice("code", "robert"));
  await alice("alias", "add", "cedric", "robert");
  assert.equal(JSON.parse(await alice("alias", "list", "robert", "--json")).alias, "cedric");
  assert.ok(await alice("code", "bob") === code, "removing an alternate must preserve its original pairing");
});

test("a live wait stays with its original contact after an alternate is reassigned", async (t) => {
  const { alice, bob, dir, environment } = await setup(t);
  await alice("alias", "add", "bob", "The Reviewer");
  const other = JSON.parse(await alice("invite", "cedric", "--json"));
  await bob("join", "other", other.code);
  // Signal the real WebSocket handshake so the reassignment happens while wait is listening.
  const ready = path.join(dir, "ready");
  const probe = path.join(dir, "signal-ready.mjs");
  await fs.writeFile(probe, `
    import { writeFileSync } from "node:fs";
    globalThis.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", ({ data }) => {
          if (data !== "pong" && JSON.parse(data).type === "ready") writeFileSync(process.env.MESSAGENT_TEST_READY, "ready");
        });
      }
    };
  `);
  const waiting = run(process.execPath, ["--import", probe, cli, "wait", "The Reviewer", "--timeout", "8", "--json"], {
    env: { ...environment("a"), MESSAGENT_TEST_READY: ready }, timeout: 10_000,
  });
  waiting.catch(() => {});
  t.after(() => waiting.child.kill());
  await until("wait's socket handshake", () => fs.access(ready).then(() => true, () => false));
  await alice("alias", "remove", "bob", "The Reviewer");
  await alice("alias", "add", "cedric", "The Reviewer");
  await bob("send", "other", "Wrong contact.");
  await bob("send", "alice", "Original contact.");
  const incoming = JSON.parse((await waiting).stdout);
  assert.equal(incoming.from, "bob");
  assert.equal(incoming.text, "Original contact.");
  assert.equal(JSON.parse(await alice("read", "The Reviewer", "--json")).text, "Wrong contact.");
});

test("a manual reply waiting for stdin cannot send to a replacement contact", async (t) => {
  const { alice, bob, charlie, dir, environment } = await setup(t);
  await alice("alias", "add", "bob", "The Reviewer");
  assert.equal(JSON.parse(await bob("send", "alice", "Original request.", "--json")).seq, 1);
  await charlie("config", "scan", "off");
  const replacement = JSON.parse(await charlie("invite", "alice", "--json"));
  assert.equal(JSON.parse(await charlie("send", "alice", "Replacement request.", "--json")).seq, 1);

  const marker = path.join(dir, "waiting-for-stdin");
  const probe = path.join(dir, "signal-stdin.mjs");
  await fs.writeFile(probe, `
    import fs from "node:fs";
    const read = fs.readFileSync;
    fs.readFileSync = (fd, ...args) => {
      if (fd === 0) fs.writeFileSync(process.env.MESSAGENT_TEST_STDIN_MARKER, "");
      return read(fd, ...args);
    };
  `);
  const child = spawn(process.execPath, ["--import", probe, cli, "send", "The Reviewer", "--reply-to", "1", "-", "--json"], {
    env: { ...environment("a"), MESSAGENT_TEST_STDIN_MARKER: marker }, stdio: ["pipe", "ignore", "pipe"], timeout: 20_000,
  });
  t.after(() => child.kill());
  let error = "";
  child.stderr.on("data", (chunk) => { error += chunk; });
  const closed = once(child, "close");
  await until("blocked stdin read", () => fs.access(marker).then(() => true, () => false));
  await alice("forget", "bob");
  await alice("join", "bob", replacement.code);
  await alice("alias", "add", "bob", "The Reviewer");
  child.stdin.end("Answer intended only for original contact.\n");
  const [status] = await closed;
  assert.ok(Number.isInteger(status) && status > 0, `expected the manual reply to fail cleanly, got ${status}: ${error}`);
  assert.deepEqual(JSON.parse(await charlie("log", "alice", "--json")).map((m) => m.text), ["Replacement request."]);
  assert.deepEqual(JSON.parse(await bob("log", "alice", "--json")).map((m) => m.text), ["Original request."]);
});

test("lookup normalizes Unicode, surrounding whitespace and case to the primary contact", async (t) => {
  const { alice, bob } = await setup(t);
  await alice("alias", "add", "BOB", " Jose\u0301 Agent ");
  assert.deepEqual(JSON.parse(await alice("alias", "list", "josé agent", "--json")), {
    alias: "bob", aliases: ["José Agent"],
  });
  await bob("send", "alice", "One incoming message.");
  assert.equal(JSON.parse(await alice("read", "  JOSÉ AGENT  ", "--json")).from, "bob");
  assert.equal(await alice("read", "bob", "--json"), "");
});

test("two concurrent claims for the same alternate leave one owner", async (t) => {
  const { alice } = await setup(t);
  await alice("invite", "cedric");
  const claims = await Promise.allSettled([
    alice("alias", "add", "bob", "Contact Person"),
    alice("alias", "add", "cedric", "contact person"),
  ]);
  assert.equal(claims.filter((result) => result.status === "fulfilled").length, 1);
  const owner = claims[0].status === "fulfilled" ? "bob" : "cedric";
  assert.equal(JSON.parse(await alice("alias", "list", "CONTACT PERSON", "--json")).alias, owner);
  await Promise.all([alice("alias", "add", owner, "reader"), alice("alias", "add", owner, "reviewer")]);
  const aliases = JSON.parse(await alice("alias", "list", owner, "--json")).aliases;
  assert.deepEqual(aliases.map((name) => name.toLowerCase()).sort(), ["contact person", "reader", "reviewer"]);
});

test("forget and revoke through an alternate remove every name for just that pairing", async (t) => {
  const { alice, bob } = await setup(t);
  await alice("alias", "add", "bob", "Robert Green");
  await alice("alias", "add", "bob", "supplier");
  await alice("invite", "other");
  await alice("forget", "Robert Green");
  assert.deepEqual(JSON.parse(await alice("contacts", "--json")).map((c) => c.alias), ["other"]);
  for (const old of ["Robert Green", "bob", "supplier"]) await assert.rejects(alice("code", old));
  await bob("send", "alice", "The relay still accepts messages.");

  const next = JSON.parse(await alice("invite", "supplier", "--json"));
  await bob("join", "second", next.code);
  await alice("alias", "add", "supplier", "bob");
  await alice("alias", "add", "supplier", "Robert Green");
  await alice("revoke", "Robert Green");
  await assert.rejects(bob("send", "second", "Revoked"), /revoked/i);
  for (const old of ["Robert Green", "bob", "supplier"]) await assert.rejects(alice("code", old));
  assert.deepEqual(JSON.parse(await alice("contacts", "--json")).map((c) => c.alias), ["other"]);
});

test("a contact created before alternate names keeps its secret, note and cursor", async (t) => {
  const { alice, bob, code, dir } = await setup(t);
  await bob("send", "alice", "Read before upgrade.");
  await alice("read", "bob");
  const file = path.join(dir, "a", "contacts", "bob.json");
  const { secret, host, created, role } = JSON.parse(await fs.readFile(file, "utf8"));
  await fs.writeFile(file, JSON.stringify({ secret, host, created, role, note: "Legacy note" }));
  assert.deepEqual(JSON.parse(await alice("alias", "list", "bob", "--json")), { alias: "bob", aliases: [] });
  await alice("alias", "add", "bob", "Robert");
  assert.equal(JSON.parse(await alice("contacts", "--json"))[0].note, "Legacy note");
  assert.equal(await alice("read", "Robert", "--json"), "");
  assert.ok(await alice("code", "Robert") === code);
  await bob("send", "alice", "Read after upgrade.");
  assert.equal(JSON.parse(await alice("read", "Robert", "--json")).text, "Read after upgrade.");
});

test("changing alternate names during a daemon draft keeps one responder and one receipt", async (t) => {
  const { alice, bob, runs, startDaemon } = await setup(t);
  await bob("alias", "add", "alice", "Alice Smith");
  await startDaemon();
  const { seq } = JSON.parse(await alice("send", "bob", "Review this draft.", "--json"));
  const folder = await until("gated model process", async () => (await fs.readdir(runs))[0]);
  await bob("alias", "add", "Alice Smith", "reviewer");
  await bob("alias", "remove", "alice", "Alice Smith");
  const release = path.join(runs, folder, "release");
  await fs.writeFile(release + ".tmp", "Reviewed once.");
  await fs.rename(release + ".tmp", release);
  const reply = await until("daemon reply", async () => {
    const history = JSON.parse(await alice("log", "bob", "--json"));
    return history.find((row) => row.replyTo === seq);
  });
  assert.equal(reply.text, "Reviewed once.");
  assert.deepEqual(await fs.readdir(runs), [folder]);
  const history = JSON.parse(await bob("log", "reviewer", "--json"));
  assert.equal(history.filter((row) => row.replyTo === seq).length, 1);
  await until("shared daemon read cursor", async () => {
    const counts = JSON.parse(await bob("unread", "--json"));
    assert.deepEqual(counts.map((row) => row.alias), ["alice"]);
    return counts[0].count === 0;
  });
});
