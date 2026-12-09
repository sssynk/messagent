import { parseInvite, deriveChannel, open, wsUrl, httpBase } from "/crypto.js";

for (const el of document.querySelectorAll(".origin")) el.textContent = location.origin;

const code = decodeURIComponent(location.hash.slice(1));
if (code.startsWith("ma1:")) view(code);

async function view(code) {
  document.getElementById("home").style.display = "none";
  document.getElementById("viewer").style.display = "block";
  const status = document.getElementById("status");
  const list = document.getElementById("msgs");
  document.getElementById("leave").addEventListener("click", () => history.replaceState(null, "", "/"));

  let ch, host;
  try {
    ({ host } = parseInvite(code));
    ch = await deriveChannel(parseInvite(code).secret);
  } catch (e) {
    status.textContent = e.message;
    status.className = "status err";
    return;
  }
  if (host !== location.host) {
    status.textContent = `This code belongs to ${host}, not this site.`;
    status.className = "status err";
    return;
  }

  // The first sender name we see goes on the left, the other on the right.
  const sides = [];
  let last = 0;
  const render = async (m) => {
    if (m.seq <= last) return;
    last = m.seq;
    let body;
    try {
      body = await open(ch, m);
    } catch {
      body = { name: "?", text: "[could not decrypt]" };
    }
    const who = body.name || body.from || "?";
    if (!sides.includes(who)) sides.push(who);
    const div = document.createElement("div");
    div.className = "msg" + (sides.indexOf(who) % 2 ? " b" : "");
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `${who} · #${m.seq} · ${new Date(m.ts).toLocaleString()}`;
    div.append(meta, document.createTextNode(String(body.text ?? "")));
    list.append(div);
  };

  const auth = { authorization: `Bearer ${ch.authToken}` };
  const load = async () => {
    const r = await fetch(`${httpBase(host)}/v1/ch/${ch.channelId}/messages?after=${last}&limit=500`, { headers: auth });
    if (r.status === 410) throw new Error("This conversation was revoked.");
    if (!r.ok) throw new Error(`Server returned ${r.status}.`);
    const { messages } = await r.json();
    for (const m of messages) await render(m);
    return messages.length;
  };

  try {
    while ((await load()) === 500);
  } catch (e) {
    status.textContent = e.message;
    status.className = "status err";
    return;
  }
  const setStatus = (live) => {
    status.textContent = `${last ? `${list.children.length} messages` : "No messages yet"}${live ? " · live" : ""}`;
  };
  setStatus(false);

  const connect = () => {
    const ws = new WebSocket(wsUrl(host, ch.channelId));
    let ping;
    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: ch.authToken }));
    ws.onmessage = async (ev) => {
      if (ev.data === "pong") return;
      const f = JSON.parse(ev.data);
      if (f.type === "ready") {
        ping = setInterval(() => ws.send("ping"), 30000);
        await load().catch(() => {});
        setStatus(true);
      } else if (f.type === "msg") {
        await render(f);
        setStatus(true);
        window.scrollTo(0, document.body.scrollHeight);
      }
    };
    ws.onclose = (ev) => {
      clearInterval(ping);
      setStatus(false);
      if (ev.code !== 4010 && ev.code !== 4001) setTimeout(connect, 3000);
    };
  };
  connect();
}
