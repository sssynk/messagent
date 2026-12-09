import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { deriveChannel, newSecret, seal, wsUrl } from "../public/crypto.js";

// Start the local Worker and set MESSAGENT_SERVER just as for e2e.sh.
const host = process.env.MESSAGENT_SERVER;
test("conditional replies append and notify exactly once", {
  skip: !host && "set MESSAGENT_SERVER to a local test Worker",
  timeout: 15000,
}, async (t) => {
  assert.match(host, /^(127\.0\.0\.1|localhost)(:\d+)?$/, "use a loopback Worker");
  const ch = await deriveChannel(newSecret());
  const url = `http://${host}/v1/ch/${ch.channelId}`;
  const headers = { authorization: `Bearer ${ch.authToken}`, "content-type": "application/json" };
  const post = (action, body) => fetch(`${url}/${action}`, { method: "POST", headers, body: JSON.stringify(body) });
  const packet = await seal(ch, { text: "test" });
  const reply = { ...packet, after: 1, deliveryId: "ab".repeat(16) };

  assert.equal((await fetch(`${url}/check`, { headers })).status, 200);
  const ws = new WebSocket(wsUrl(host, ch.channelId));
  t.after(() => ws.close());
  await once(ws, "open");
  const ready = once(ws, "message");
  ws.send(JSON.stringify({ type: "auth", token: ch.authToken }));
  assert.deepEqual(JSON.parse((await ready)[0].data), { type: "ready", last_seq: 0 });
  const received = [];
  const lastFrame = Promise.withResolvers();
  ws.addEventListener("message", ({ data }) => {
    const frame = JSON.parse(data);
    received.push(frame.seq);
    if (frame.seq === 5) lastFrame.resolve();
  });

  assert.equal((await post("send", packet)).status, 200);
  assert.equal((await post("reply", { ...reply, after: -1 })).status, 400);
  assert.equal((await post("reply", { ...reply, deliveryId: "invalid" })).status, 400);
  assert.equal((await post("reply", { ...reply, after: 0 })).status, 409);

  const duplicates = await Promise.all([post("reply", reply), post("reply", reply)]);
  assert.deepEqual(duplicates.map((res) => res.status), [200, 200]);
  const [accepted, retry] = await Promise.all(duplicates.map((res) => res.json()));
  assert.equal(accepted.seq, 2);
  assert.ok(Number.isSafeInteger(accepted.ts));
  assert.deepEqual(retry, accepted);

  assert.equal((await post("send", packet)).status, 200);
  const replay = await post("reply", reply);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), accepted);
  const race = await Promise.all(["01", "02"].map((id) => post("reply", { ...reply, after: 3, deliveryId: id.repeat(16) })));
  assert.deepEqual(race.map((res) => res.status).sort(), [200, 409]);

  assert.equal((await post("send", packet)).status, 200);
  await lastFrame.promise;
  const expected = [1, 2, 3, 4, 5];
  assert.deepEqual(received, expected);
  const history = await (await fetch(`${url}/messages`, { headers })).json();
  assert.deepEqual(history.messages.map((m) => m.seq), expected);
  assert.equal((await post("revoke", {})).status, 200);
  assert.equal((await post("reply", reply)).status, 410);
});
