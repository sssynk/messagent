// Shared by the CLI (Node 22+) and the browser viewer. WebCrypto only, no deps.
//
// An invite code holds a 32-byte secret and the server host:
//   ma1:<base64url secret>@<host>
// Everything else is derived from the secret with HKDF-SHA256:
//   channel id  - which conversation (the server sees this)
//   auth token  - proves you may use the channel (server stores only its SHA-256)
//   enc key     - AES-256-GCM key (never leaves the two clients)

const te = new TextEncoder();
const td = new TextDecoder();
const SALT = te.encode("messagent-v1");

export function b64u(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64u(str) {
  const s = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function newSecret() {
  return crypto.getRandomValues(new Uint8Array(32));
}

export function makeInvite(secret, host) {
  return `ma1:${b64u(secret)}@${host}`;
}

export function parseInvite(code) {
  const m = /^ma1:([A-Za-z0-9_-]{43})@([A-Za-z0-9.:-]+)$/.exec(code.trim());
  if (!m) throw new Error("not a messagent invite code (expected ma1:<secret>@<host>)");
  const secret = unb64u(m[1]);
  if (secret.length !== 32) throw new Error("invite secret has the wrong length");
  return { secret, host: m[2] };
}

async function hkdf(secret, info, bits) {
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const out = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: SALT, info: te.encode(info) },
    base,
    bits,
  );
  return new Uint8Array(out);
}

export async function deriveChannel(secret) {
  const channelId = hex(await hkdf(secret, "channel-id", 128));
  const authToken = b64u(await hkdf(secret, "auth-token", 256));
  const key = await crypto.subtle.importKey(
    "raw",
    await hkdf(secret, "aes-gcm-key", 256),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  return { channelId, authToken, key };
}

// The channel id is bound in as additional data, so a ciphertext can't be
// replayed into another conversation.
export async function seal(ch, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: te.encode(ch.channelId) },
    ch.key,
    te.encode(JSON.stringify(obj)),
  );
  return { iv: b64u(iv), ct: b64u(new Uint8Array(ct)) };
}

export async function open(ch, { iv, ct }) {
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64u(iv), additionalData: te.encode(ch.channelId) },
    ch.key,
    unb64u(ct),
  );
  return JSON.parse(td.decode(pt));
}

export async function sha256hex(str) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(str))));
}

export function wsUrl(host, channelId) {
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return `${local ? "ws" : "wss"}://${host}/v1/ch/${channelId}/listen`;
}

export function httpBase(host) {
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return `${local ? "http" : "https"}://${host}`;
}
