import assert from "node:assert/strict";
import test from "node:test";
import { ReplyInbox } from "../cli/reply-inbox.js";

const incoming = (seq, text) => ({ seq, from: "peer", mine: false, text });
const control = (seq, target, action, text = "") => ({ ...incoming(seq, text), control: { target, action } });
const reply = (seq, replyTo, revision) => ({ seq, from: "self", mine: true, replyTo, revision, text: "answer" });
const inbox = (baseline = 0, decisions = {}) => new ReplyInbox({ baseline, decisions });

test("legacy read messages stay closed until a new amendment, and unread messages stay queued", () => {
  const queue = inbox(7);
  queue.apply([incoming(2, "already read"), incoming(7, "at the cursor"), incoming(8, "still unread")]);
  assert.equal(queue.next().seq, 8);
  assert.equal(queue.readThrough(0), 7);
  queue.apply([control(9, 2, "amend", "a new revision")]);
  assert.deepEqual(queue.next(), { seq: 2, revision: 9, textSeq: 9, from: "peer", text: "a new revision", status: "pending" });
});

test("only the originating sender can control the target, and plain text remains separate", () => {
  const queue = inbox();
  queue.apply([
    incoming(1, "first"),
    { ...control(2, 1, "withdraw"), from: "another participant" },
    { ...control(3, 1, "hold"), from: "self", mine: true },
    control(4, 99, "amend", "unknown request"),
    incoming(5, "hold on"),
  ]);
  assert.deepEqual([...queue.requests.keys()], [1, 5]);
  assert.equal(queue.next().revision, 1);
  assert.equal(queue.requests.get(5).status, "pending");
});

test("hold lets other requests run, preserves amendments, and resume picks up the latest text", () => {
  const queue = inbox();
  queue.apply([incoming(1, "Monday"), incoming(2, "another task"), control(3, 1, "hold")]);
  assert.equal(queue.next().seq, 2);
  queue.apply([control(4, 1, "amend", "Thursday"), reply(5, 2, 2)]);
  assert.equal(queue.next(), undefined);
  assert.equal(queue.readThrough(0), 0);
  queue.apply([control(6, 1, "resume")]);
  assert.deepEqual(queue.next(), { seq: 1, revision: 6, textSeq: 4, from: "peer", text: "Thursday", status: "pending" });
});

test("an amendment after an answer reopens only its target and stale or foreign replies cannot complete it", () => {
  const queue = inbox();
  queue.apply([incoming(1, "original"), reply(2, 1, 1)]);
  assert.equal(queue.next(), undefined);
  queue.apply([control(3, 1, "amend", "updated"), reply(4, 1, 1), { ...reply(5, 1, 3), from: "peer", mine: false }]);
  assert.equal(queue.next().revision, 3);
  queue.apply([reply(6, 1, 3)]);
  assert.equal(queue.next(), undefined);
});

test("withdrawal sticks across resume and amendment while unrelated requests remain queued", () => {
  const queue = inbox();
  queue.apply([incoming(1, "first"), control(2, 1, "withdraw"), control(3, 1, "resume"),
    control(4, 1, "amend", "late edit"), incoming(5, "second")]);
  assert.equal(queue.requests.get(1).status, "withdrawn");
  assert.equal(queue.next().seq, 5);
  assert.equal(queue.readThrough(0), 4);
});

test("read-through crosses sequence gaps and stops at an item held for review after restart", () => {
  const queue = inbox(0, { 10: { revision: 10, status: "review" } });
  queue.apply([incoming(2, "answered"), reply(5, 2, 2), incoming(10, "needs review"), incoming(18, "answered too"), reply(20, 18, 18)]);
  assert.equal(queue.next(), undefined);
  assert.equal(queue.readThrough(0), 5);
  assert.equal(queue.readThrough(5), 5);
  assert.equal(queue.readThrough(10), 20);
  queue.apply([control(22, 10, "amend", "replacement")]);
  assert.equal(queue.next().revision, 22);
});

test("an unrecognized old reply cannot interrupt replay or create work", () => {
  const queue = inbox();
  queue.apply([reply(1, 99, undefined), incoming(2, "new work")]);
  assert.equal(queue.next().seq, 2);
});

test("context keeps effective request text and excludes superseded and held work", () => {
  const queue = inbox();
  queue.apply([
    incoming(1, "Monday"), incoming(2, "still queued"), control(3, 1, "amend", "Thursday"),
    control(4, 1, "hold"), control(5, 1, "resume"), reply(6, 1, 5),
  ]);
  assert.deepEqual(queue.context(30).map((m) => m.seq), [3, 6]);
  assert.deepEqual(queue.context(1).map((m) => m.seq), [6]);
});
