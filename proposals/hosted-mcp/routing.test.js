import assert from "node:assert/strict";
import test from "node:test";
import { deriveChannel, newSecret, open, seal } from "../../public/crypto.js";
import { ChannelAlerts } from "./routing.js";

const start = Date.parse("2026-01-01T00:00:00Z");
const receipt = (seq) => ({ seq, ts: start + seq });

function setup() {
  const channel = new ChannelAlerts();
  const { contactId, tag } = channel.grant("sam", "Alex");
  const subscription = { owner: "sam", contactId, id: "chat-a", expiresAt: start + 1000 };
  channel.subscribe(subscription, start);
  return { channel, subscription, tag };
}

test("an incoming sealed message yields only the approved label and arrival time", async () => {
  const { channel, tag } = setup();
  const pair = await deriveChannel(newSecret());
  const body = { from: "peer-id", name: "Untrusted display name", text: "Private message" };
  const packet = { ...await seal(pair, body), notify: tag };
  const jobs = channel.append(receipt(1), packet);
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.deepEqual(channel.delivery(job, start + 2), {
    eventId: job.eventId,
    name: "messagent.message_arrived",
    timestamp: "2026-01-01T00:00:00.001Z",
    data: { contact_label: "Alex" },
    cursor: null,
  });
  assert.deepEqual(await open(pair, packet), body);
});

test("each side uses its peer's tag, and legacy or unrelated traffic stays quiet", () => {
  const { channel, tag } = setup();
  const peer = channel.grant("alex", "Sam");
  assert.deepEqual(channel.append(receipt(1), { notify: peer.tag }), []); // Sam sends
  assert.deepEqual(channel.append(receipt(2), {}), []); // legacy send or control
  assert.deepEqual(channel.append(receipt(3), { notify: setup().tag }), []); // other channel
  channel.subscribe({ owner: "alex", contactId: peer.contactId, id: "chat-b", expiresAt: start + 1000 }, start + 4);
  assert.deepEqual(channel.append(receipt(5), { notify: peer.tag }).map(j => j.id), ["chat-b"]);
  assert.deepEqual(channel.append(receipt(6), { notify: tag }).map(j => j.id), ["chat-a"]);
});

test("other accounts cannot subscribe, replace a subscription, unlink or cancel it", () => {
  const { channel, subscription, tag } = setup();
  const other = channel.grant("other", "Alex");
  assert.throws(() => channel.subscribe({ ...subscription, owner: "other" }, start), /Contact unavailable/);
  assert.throws(() => channel.subscribe({ ...subscription, owner: "other", contactId: other.contactId }, start),
    /Subscription unavailable/);
  channel.unlink("other", subscription.contactId);
  channel.unsubscribe("other", subscription.id);
  assert.equal(channel.append(receipt(1), { notify: tag }).length, 1);
});

test("refresh and retries preserve the event ID, and completion ends delivery", () => {
  const { channel, subscription, tag } = setup();
  const [job] = channel.append(receipt(1), { notify: tag });
  const first = channel.delivery(job, start + 2);
  channel.subscribe({ ...subscription, expiresAt: start + 2000 }, start + 3);
  assert.deepEqual(channel.append(receipt(1), { notify: tag }), []);
  assert.equal(channel.delivery(job, start + 1100).eventId, first.eventId);
  channel.complete(job);
  assert.equal(channel.delivery(job, start + 1200), undefined);
  const [next] = channel.append(receipt(1300), { notify: tag });
  assert.notEqual(next.eventId, first.eventId);
});

test("cancelling one chat drops its retries without changing another chat", () => {
  const { channel, subscription, tag } = setup();
  channel.subscribe({ ...subscription, id: "chat-b" }, start);
  const [a, b] = channel.append(receipt(1), { notify: tag });
  channel.unsubscribe("sam", a.id);
  channel.unsubscribe("sam", a.id);
  channel.subscribe(subscription, start + 2);
  assert.equal(channel.delivery(a, start + 3), undefined);
  assert.ok(channel.delivery(b, start + 3));
  assert.deepEqual(channel.append(receipt(1), { notify: tag }), []);
});

test("expiration and re-subscription never replay old messages", () => {
  const { channel, subscription, tag } = setup();
  const [job] = channel.append(receipt(1), { notify: tag });
  assert.equal(channel.delivery(job, subscription.expiresAt), undefined);
  assert.deepEqual(channel.append(receipt(1001), { notify: tag }), []);
  channel.subscribe({ ...subscription, expiresAt: start + 3000 }, start + 1100);
  assert.equal(channel.delivery(job, start + 1200), undefined);
  assert.deepEqual(channel.append(receipt(1001), { notify: tag }), []);
  assert.equal(channel.append(receipt(1201), { notify: tag }).length, 1);
});

for (const action of ["unlink", "revoke"]) {
  test(`${action} stops queued and future alerts`, () => {
    const { channel, subscription, tag } = setup();
    const [job] = channel.append(receipt(1), { notify: tag });
    if (action === "unlink") channel.unlink("sam", subscription.contactId);
    else channel.revoke();
    assert.equal(channel.delivery(job, start + 2), undefined);
    assert.deepEqual(channel.append(receipt(3), { notify: tag }), []);
    assert.throws(() => channel.subscribe(subscription, start + 4), /Contact unavailable/);
  });
}
