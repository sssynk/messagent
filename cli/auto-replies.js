// One serial reply processor per contact. WebSocket updates can interrupt the child
// while the processor awaits it. SQLite on the relay orders the final send against edits.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { ReplyInbox } from "./reply-inbox.js";
import { open, seal } from "../public/crypto.js";

export function autoReplies({
  ch, file, config, permitted, readCursor, markRead, save, fetchSince,
  scan, draft, recordDraft, leak, submit, review, log,
}) {
  let inbox, state, active, timer;
  let running = false;
  let again = false;
  let stopped = false;
  let retryMs = 1000;
  let starts = [];
  let announced = 0;

  function later(ms) {
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(wake, ms);
  }

  function initialize() {
    if (inbox) return;
    if (fs.existsSync(file)) {
      state = JSON.parse(fs.readFileSync(file, "utf8"));
    } else {
      state = { baseline: readCursor(), decisions: {}, outbox: null };
      save(state);
    }
    inbox = new ReplyInbox(state);
  }

  async function sync(cfg) {
    inbox.apply(await fetchSince(inbox.last, cfg));
    markRead(inbox.readThrough(readCursor()));
  }

  function finish(request, status) {
    state.decisions[request.seq] = { revision: request.revision, status };
    state.outbox = null;
    save(state);
    request.status = status;
    markRead(inbox.readThrough(readCursor()));
    again = true;
  }

  async function step() {
    const cfg = config();
    if (stopped || !cfg.autoreply || cfg.onMessage) return;
    initialize();
    if (!permitted(cfg)) return;
    await sync(cfg);
    if (announced > inbox.last) {
      again = true;
      return;
    }
    const request = inbox.next();
    if (state.outbox && (state.outbox.target !== request?.seq || state.outbox.revision !== request?.revision)) {
      state.outbox = null;
      save(state);
    }
    if (!request) return;
    const { seq, revision } = request;
    const controller = new AbortController();
    active = { seq, revision, from: request.from, controller };
    const current = () => !stopped && !controller.signal.aborted && permitted(config()) &&
      request.revision === revision && request.status === "pending";

    if (!state.outbox) {
      starts = starts.filter(t => Date.now() - t < 3600000);
      if (starts.length >= (cfg.autoreplyMaxPerHour || 10)) {
        later(starts[0] + 3600001 - Date.now());
        return;
      }
      const score = cfg.scan ? await scan(request.text, request.textSeq) : null;
      if (!current()) return;
      if (score !== null && score >= 0.5) {
        finish(request, "review");
        review(`Request #${seq} needs review (flagged by the scanner).`);
        return;
      }
      starts.push(Date.now());
      const history = inbox.context(30);
      const reply = await draft(request, history, cfg, controller.signal);
      if (!current()) return;
      // Reconcile missed notifications too, before treating NO_REPLY or a held draft as final.
      await sync(cfg);
      if (!current()) {
        again = true;
        return;
      }
      if (!reply) throw new Error("responder returned no text");
      recordDraft?.(request, reply);
      if (/^NO_REPLY\b/.test(reply)) return finish(request, "done");
      const blocked = leak(reply);
      if (blocked) {
        finish(request, "review");
        review(`Reply to #${seq} held for review (${blocked}).`);
        return;
      }
      const deliveryId = createHash("sha256").update(JSON.stringify([cfg.id, ch.channelId, seq, revision])).digest("hex").slice(0, 32);
      const envelope = await seal(ch, { v: 1, id: deliveryId, from: cfg.id, name: cfg.name, replyTo: seq, revision, text: reply });
      if (!current()) return;
      state.outbox = { target: seq, revision, deliveryId, ...envelope };
      save(state);
    }
    if (!current()) return;
    const { deliveryId, iv, ct } = state.outbox;
    const accepted = await submit({ after: inbox.last, deliveryId, iv, ct });
    // A pause or contact removal can overlap a write already accepted by the relay.
    // The encrypted receipt will close the request on the next sync.
    if (stopped || !permitted(config())) return;
    finish(request, "done");
    log(`auto-replied to #${seq} (#${accepted.seq})`);
  }

  async function wake() {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    clearTimeout(timer);
    running = true;
    again = false;
    try {
      await step();
      retryMs = 1000;
    } catch (e) {
      if (e.status === 409 || active?.controller.signal.aborted) {
        again = true;
      } else {
        log(`automatic reply pending: ${e.message}`);
        later(retryMs);
        retryMs = Math.min(60000, retryMs * 2);
        again = false;
      }
    } finally {
      active = null;
      running = false;
      if (again && !stopped) later(0);
    }
  }

  function interrupt(previous, msg) {
    if (previous !== active) return;
    const edited = msg.from === previous.from && msg.control?.target === previous.seq &&
      ["amend", "hold", "withdraw"].includes(msg.control.action);
    const answered = msg.from === config().id && msg.replyTo === previous.seq && msg.revision === previous.revision;
    if (edited || answered) previous.controller.abort();
  }

  async function changed(frame) {
    announced = Math.max(announced, frame.seq);
    const previous = active;
    if (previous && frame.seq > previous.revision) {
      try {
        interrupt(previous, await open(ch, frame));
      } catch { /* The ordered history fetch is authoritative. */ }
    }
    wake();
  }

  async function connected(lastSeq) {
    announced = Math.max(announced, lastSeq);
    const previous = active;
    if (previous && lastSeq > inbox.last) {
      // Controls can arrive while the socket is offline and a draft is still running.
      try {
        for (const m of await fetchSince(inbox.last, config())) interrupt(previous, m);
      } catch {
        if (active === previous) previous.controller.abort();
      }
    }
    wake();
  }

  function settingsChanged() {
    if (!permitted(config())) active?.controller.abort();
    wake();
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    active?.controller.abort();
  }

  return { wake, changed, connected, settingsChanged, stop };
}
