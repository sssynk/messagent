// Executable design for #4. One instance per conversation. Only the encrypted
// message and its optional destination tag come from the sending client.
// The relay supplies the ordered receipt, verified grants and subscription IDs.
export class ChannelAlerts {
  #grants = new Map();
  #subscriptions = new Map();
  #lastSeq = 0;
  #revoked = false;

  // Called after the local pairing and the signed-in owner approve the link.
  grant(owner, label) {
    if (this.#revoked || !owner || !label) throw new Error("Cannot grant alerts");
    const contactId = crypto.randomUUID();
    const tag = crypto.randomUUID();
    this.#grants.set(contactId, { owner, label, tag });
    return { contactId, tag }; // Only the tag is shared with the peer.
  }

  // The MCP adapter verifies the callback and derives id from the owner,
  // event, contact filter and callback URL before entering this model.
  subscribe({ owner, contactId, id, expiresAt }, now) {
    const grant = this.#grants.get(contactId);
    if (!grant || grant.owner !== owner) throw new Error("Contact unavailable");
    if (!id || !Number.isFinite(expiresAt) || expiresAt <= now) throw new Error("Invalid subscription");
    const current = this.#subscriptions.get(id);
    if (current && current.grant !== grant) throw new Error("Subscription unavailable");
    const pending = current && current.expiresAt > now ? current.pending : new Map();
    this.#subscriptions.set(id, { grant, expiresAt, pending });
  }

  // Runs in receipt order at append time, never when a client reads history.
  // A queued job has two opaque IDs. Only the event goes in the webhook body.
  append({ seq, ts }, { notify }) {
    if (this.#revoked || seq <= this.#lastSeq) return [];
    this.#lastSeq = seq;
    const jobs = [];
    for (const [id, { grant, expiresAt, pending }] of this.#subscriptions) {
      if (notify !== grant.tag || ts >= expiresAt) continue;
      const eventId = crypto.randomUUID();
      pending.set(eventId, {
        eventId,
        name: "messagent.message_arrived",
        timestamp: new Date(ts).toISOString(),
        data: { contact_label: grant.label },
        cursor: null,
      });
      jobs.push({ id, eventId });
    }
    return jobs;
  }

  // Recheck at every attempt, including retries after a lost response.
  delivery({ id, eventId }, now) {
    const sub = this.#subscriptions.get(id);
    if (!sub || now >= sub.expiresAt) return;
    return sub.pending.get(eventId);
  }

  complete({ id, eventId }) {
    this.#subscriptions.get(id)?.pending.delete(eventId);
  }

  unsubscribe(owner, id) {
    const sub = this.#subscriptions.get(id);
    if (sub && sub.grant.owner === owner) this.#subscriptions.delete(id);
  }

  unlink(owner, contactId) {
    const grant = this.#grants.get(contactId);
    if (!grant || grant.owner !== owner) return;
    this.#grants.delete(contactId);
    for (const [id, sub] of this.#subscriptions) {
      if (sub.grant === grant) this.#subscriptions.delete(id);
    }
  }

  revoke() {
    this.#revoked = true;
    this.#subscriptions.clear();
    this.#grants.clear();
  }
}
