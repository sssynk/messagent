import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { autoReplies } from "../cli/auto-replies.js";
import { deriveChannel, newSecret, open } from "../public/crypto.js";

test("reconnect interrupts a blocked draft when history contains a missed hold", async (t) => {
  const history = [{ seq: 1, text: "When?", from: "peer", mine: false }];
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let drafts = 0;
  let sends = 0;
  const processor = autoReplies({
    ch: await deriveChannel(newSecret()),
    file: path.join(os.tmpdir(), crypto.randomUUID()),
    config: () => ({ id: "self", autoreply: true }), permitted: () => true,
    readCursor: () => 0, markRead: () => {}, save: () => {},
    fetchSince: async after => history.filter(m => m.seq > after),
    draft: (_request, _history, _cfg, signal) => {
      drafts++;
      started.resolve(signal);
      return release.promise;
    },
    leak: () => null, log: () => {},
    submit: async () => { sends++; return { seq: 3, ts: 1 }; },
  });
  t.after(() => processor.stop());
  const drafting = processor.wake();
  const signal = await started.promise;
  history.push({ seq: 2, from: "peer", mine: false, text: "On hold", control: { action: "hold", target: 1 } });

  await processor.connected(2);
  assert.equal(signal.aborted, true);
  release.resolve("obsolete answer");
  await drafting;
  await processor.wake();
  assert.equal(drafts, 1);
  assert.equal(sends, 0);
});

for (const disconnect of ["before", "after"]) {
  test(`recovery in a running daemon after a disconnect ${disconnect} the relay writes`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "messagent-reply-retry-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "state.json");
    const state = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const ch = await deriveChannel(newSecret());
    const history = [{ seq: 1, text: "When?", from: "peer", mine: false }];
    const submissions = [];
    let read = 0;
    let drafts = 0;
    const processor = autoReplies({
      ch, file,
      config: () => ({ id: "self", name: "Test", autoreply: true, scan: false }),
      permitted: () => true,
      readCursor: () => read,
      markRead: (seq) => { read = seq; },
      save: (value) => fs.writeFileSync(file, JSON.stringify(value)),
      fetchSince: async (after) => history.filter((m) => m.seq > after),
      draft: async () => { drafts++; return "Thursday"; },
      leak: () => null,
      log: () => {},
      submit: async (packet) => {
        submissions.push(packet);
        if (submissions.length === 1 && disconnect === "before") throw new Error("connection lost");
        assert.equal(packet.after, history.at(-1).seq);
        const message = await open(ch, packet);
        const entry = { ...message, mine: true, seq: history.length + 1 };
        history.push(entry);
        if (submissions.length === 1 && disconnect === "after") throw new Error("response lost");
        return { seq: entry.seq, ts: 1 };
      },
    });
    t.after(() => processor.stop());

    await processor.wake();
    assert.equal(drafts, 1);
    assert.equal(read, 0);
    assert.equal(state().outbox.deliveryId, submissions[0].deliveryId);
    assert.equal(history.length, disconnect === "before" ? 1 : 2);

    // A reconnect or retry timer wakes the same processor.
    await processor.wake();
    assert.equal(drafts, 1);
    assert.ok(read >= 1);
    assert.equal(state().outbox, null);
    assert.deepEqual(history.slice(1).map((m) => [m.replyTo, m.revision, m.text]), [[1, 1, "Thursday"]]);
    if (disconnect === "before") assert.deepEqual(submissions, [submissions[0], submissions[0]]);
    else assert.equal(submissions.length, 1);
  });
}
