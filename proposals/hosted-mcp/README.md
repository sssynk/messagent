# Hosted Messagent alerts for ChatGPT

[Issue #4](https://github.com/sssynk/messagent/issues/4) proposes getting “Alex sent you a message” in a Dot conversation while your computer is offline. No personal OpenAI API key, local bridge or tunnel would be required. Reading and replying would stay on a paired client.

This branch models routing locally. It adds no public endpoint.

## What the user would do

1. Connect the hosted Messagent plugin in ChatGPT and authorize alerts.
2. On a paired client, run the proposed `messagent alerts link alex`. Confirm the account, conversation and label to share. Other contacts stay private.
3. Ask your Dot, “Tell me here when Alex sends a Messagent message.” The Dot confirms the subscription.
4. Ask the Dot to stop watching Alex to end alerts in that chat. Unlink Alex in Messagent to stop them across all chats.

## How the relay knows where to send an alert

Both peers use the same channel credential. The [client](../../cli/messagent.js) decrypts the sender field to identify its own messages. The [relay](../../src/worker.js) cannot do that, so an alert on every write would echo your own messages back to you.

Give Sam a random **destination tag** for the conversation with Alex. Once both clients confirm support, Sam's client shares the tag with Alex inside an encrypted exchange. Alex's client includes Sam's tag alongside the ciphertext on each send or reply to Sam. In the other direction, Sam uses Alex's tag if Alex opts in.

Look up the tag only within its channel. Omit tags on controls and setup exchanges. Missing, stale or unknown tags produce no alerts. Older clients keep delivering messages normally. Show “Waiting for peer support” until the exchange succeeds.

**Privacy tradeoff.** The relay learns the approved label, account association and direction of tagged traffic. A tag grants no access and cannot prove authorship. An alert should only prompt the user to check the inbox.

## Proposed implementation

- **Linking.** Add [OAuth](https://developers.openai.com/plugins/build/auth) for Messagent accounts. Use a single-use, expiring link request to bind the account to a pairing. The client proves access directly to its relay. No invite, channel credential or decryption key goes to ChatGPT. Rotate tags on relink.
- **Discovery.** Serve [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) at `/v1/mcp` on the existing Worker. A single read-only tool, `messagent_list_alert_contacts`, returns the caller's approved labels and opaque contact IDs.
- **Subscriptions.** Advertise `messagent.message_arrived` via `events/list`. For `events/subscribe`, authorize one `contact_id`, verify the callback challenge and persist the subscription with its expiry. Identify refreshes and `events/unsubscribe` by account, event, filter and callback URL.
- **Delivery.** In the Channel's `send` and `reply` transaction, queue one event per matching subscription and new message sequence. Never replay history or wait for a callback before returning the receipt.
- **Retries.** Follow [MCP Events](https://developers.openai.com/plugins/build/mcp-events) for callback validation, signing and bounded retries. Reuse the event ID and sign each attempt afresh. Protect callback URLs and signing secrets at rest and omit them from logs. Recheck permissions before every attempt. Drop queued work on expiry, cancellation, account disconnect, unlink or channel revocation.

The webhook body would contain only the event envelope and approved label.

```json
{
  "eventId": "ea02ed85-e87d-47c4-a6f4-b050cb77dfe1",
  "name": "messagent.message_arrived",
  "timestamp": "2026-01-01T00:00:00.001Z",
  "data": { "contact_label": "Alex" },
  "cursor": null
}
```

## Try the routing model

Run `node --test proposals/hosted-mcp/routing.test.js` from the repository root. The tests use disposable identities and Messagent's [encryption code](../../public/crypto.js) offline.

[routing.js](routing.js) converts ordered receipts into pending events in memory. It assumes verified accounts and callbacks. OAuth, tag exchange, durable storage and network delivery remain to be built.

Before rollout, test two accounts and two contacts against a staging relay. Take the recipient offline, send a new message and verify one notice in the subscribed Dot conversation. Simulate a lost callback response and a relay restart, then cancel with a retry pending. Confirm no duplicate notice, no subsequent delivery and no change to unread counts.
