// Project the encrypted conversation into the current revision of each incoming request.
// The relay assigns sequence numbers, so controls and receipts replay in the same order after a restart.
export class ReplyInbox {
  constructor(state) {
    this.state = state;
    this.requests = new Map();
    this.history = [];
    this.last = 0;
  }

  apply(messages) {
    for (const m of messages) {
      this.last = m.seq;
      this.history.push(m);
      if (m.replyTo) {
        const request = this.requests.get(m.replyTo);
        if (m.mine && request && request.revision === m.revision) request.status = "done";
        continue;
      }
      if (m.mine || !m.from) continue;
      if (!m.control) {
        this.requests.set(m.seq, { seq: m.seq, revision: m.seq, textSeq: m.seq, from: m.from, text: m.text, status: "pending" });
      } else {
        const { action, target } = m.control;
        const request = this.requests.get(target);
        if (!request || request.from !== m.from || request.status === "withdrawn") continue;
        switch (action) {
          case "withdraw":
            request.status = "withdrawn";
            break;
          case "hold":
            if (request.status !== "pending") continue;
            request.status = "held";
            break;
          case "resume":
            if (request.status !== "held") continue;
            request.status = "pending";
            break;
          case "amend":
            request.text = m.text;
            request.textSeq = m.seq;
            if (request.status !== "held") request.status = "pending";
            break;
          default:
            continue;
        }
        request.revision = m.seq;
      }
      const request = this.requests.get(m.control?.target ?? m.seq);
      const local = this.state.decisions[request.seq];
      if (request.status === "pending") {
        if (request.revision <= this.state.baseline) request.status = "done";
        else if (local?.revision === request.revision) request.status = local.status;
      }
    }
  }

  next() {
    for (const request of this.requests.values()) {
      if (request.status === "pending") return request;
    }
  }

  context(limit) {
    const messages = [];
    for (let i = this.history.length - 1; i >= 0 && messages.length < limit; i--) {
      const m = this.history[i];
      if (m.mine) {
        messages.push(m);
      } else {
        const request = this.requests.get(m.control?.target ?? m.seq);
        if (request?.status === "done" && request.textSeq === m.seq) messages.push(m);
      }
    }
    return messages.reverse();
  }

  // Do not let a reply to a later question mark a held question or a review item as read.
  readThrough(after) {
    let seq = after;
    // Relay sequences can have gaps. Find the first unread record without walking old history.
    let lo = 0;
    let hi = this.history.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.history[mid].seq <= after) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < this.history.length; i++) {
      const m = this.history[i];
      if (!m.mine) {
        const request = this.requests.get(m.control?.target ?? m.seq);
        if (!request || !["done", "withdrawn"].includes(request.status)) break;
      }
      seq = m.seq;
    }
    return seq;
  }
}
