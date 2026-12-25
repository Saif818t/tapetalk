// TapeTalk — random anonymous stranger chat server for TapeOut (same style as Two Strangers)
// Cloudflare Worker + one Durable Object ("global") that does matchmaking.
// Protocol (JSON over WebSocket), matches the TapeCode website prompt:
//   client -> server: {type:"find",region:"worldwide",gender:"male"|"female"}
//                     {type:"message",id,text,replyTo?} {type:"typing"}
//                     {type:"react",id,emoji|null} {type:"delete",id}
// v3: one worldwide pool only. Legacy region values (e.g. "bangladesh"
// from the old page) are folded into worldwide so old clients still match.
// Gender is self-declared by the client, never verified. Matching is
// opposite gender only (male<->female); there is no "anyone" option and
// no same-gender matching. Legacy clients that send no gender match only
// other legacy clients, until the new page replaces the old one.
//                     {type:"next"} {type:"leave"} {type:"report"}
//   server -> client: {type:"searching"} {type:"matched"}
//                     {type:"message",text} {type:"typing"}
//                     {type:"left"} {type:"online",count} {type:"reported"}
// HTTP: GET /online -> {online:n}   GET / -> health text

const MAX_TEXT = 1000;
const MAX_MSGS_PER_10S = 20;
const MAX_QUOTE = 300;
const REACTION_EMOJIS = ["❤️", "😂", "😮", "😢", "👍"];
const MSG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const stub = env.MATCHMAKER.get(env.MATCHMAKER.idFromName("global"));

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      return stub.fetch(request);
    }
    if (url.pathname === "/online") {
      const res = await stub.fetch(new Request("https://do/count"));
      const body = await res.text();
      return new Response(body, {
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        },
      });
    }
    return new Response("TapeTalk server is alive.", {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  },
};

export class Matchmaker {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  // --- helpers -----------------------------------------------------------
  sockets() {
    return this.state.getWebSockets().filter((ws) => ws.readyState === 1);
  }
  att(ws) {
    return ws.deserializeAttachment() || {};
  }
  setAtt(ws, patch) {
    ws.serializeAttachment({ ...this.att(ws), ...patch });
  }
  send(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {
      /* socket already gone */
    }
  }
  byId(id) {
    if (!id) return null;
    return this.sockets().find((ws) => this.att(ws).id === id) || null;
  }
  broadcastOnline() {
    const count = this.sockets().length;
    for (const ws of this.sockets()) this.send(ws, { type: "online", count });
  }

  // End ws's current pairing. Partner (if any) is told "left" and goes idle.
  unpair(ws, notifyPartner = true) {
    const a = this.att(ws);
    const partner = this.byId(a.partnerId);
    if (partner) {
      this.setAtt(partner, { partnerId: null, waiting: false, lastPartnerId: a.id });
      if (notifyPartner) this.send(partner, { type: "left" });
    }
    this.setAtt(ws, {
      partnerId: null,
      waiting: false,
      lastPartnerId: a.partnerId || a.lastPartnerId || null,
    });
    return partner;
  }

  normRegion(_r) {
    return "worldwide"; // v3: single worldwide pool, legacy regions fold in
  }
  normMsgId(id) {
    return typeof id === "string" && MSG_ID_RE.test(id) ? id : null;
  }
  normReplyTo(rt) {
    if (!rt || typeof rt !== "object") return null;
    const text = String(rt.text ?? "").slice(0, MAX_QUOTE).trim();
    if (!text) return null;
    return {
      id: this.normMsgId(rt.id),
      text,
      from: rt.from === "me" ? "me" : "them", // sender's perspective
    };
  }
  normGender(g) {
    const v = String(g || "").toLowerCase();
    return v === "male" || v === "female" ? v : null; // null = not declared (old client)
  }
  // Opposite gender only. Legacy (gender null) matches legacy only.
  compatible(a, o) {
    const aGender = this.normGender(a.gender);
    const oGender = this.normGender(o.gender);
    if (!aGender || !oGender) return !aGender && !oGender;
    return aGender !== oGender;
  }
  findPartner(ws, opts = {}) {
    const a = this.att(ws);
    if (a.partnerId) return; // already chatting
    const myRegion = this.normRegion(opts.region || a.region);
    const gender = opts.gender !== undefined ? this.normGender(opts.gender) : this.normGender(a.gender);
    this.setAtt(ws, { region: myRegion, gender });
    const me = { ...a, region: myRegion, gender };
    const waiting = this.sockets().filter((other) => {
      if (other === ws) return false;
      const o = this.att(other);
      // One worldwide pool for everyone; opposite-gender-only matching.
      return o.waiting && !o.partnerId && this.compatible(me, o);
    });
    // Prefer anyone except the person we just left / reported.
    const partner =
      waiting.find((other) => this.att(other).id !== a.lastPartnerId) || null;

    if (!partner) {
      this.setAtt(ws, { waiting: true });
      this.send(ws, { type: "searching" });
      return;
    }
    const p = this.att(partner);
    this.setAtt(ws, { waiting: false, partnerId: p.id });
    this.setAtt(partner, { waiting: false, partnerId: a.id });
    this.send(ws, { type: "matched" });
    this.send(partner, { type: "matched" });
  }

  // --- entry points ------------------------------------------------------
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/count") {
      return Response.json({ online: this.sockets().length });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    server.serializeAttachment({
      id: crypto.randomUUID(),
      partnerId: null,
      waiting: false,
      region: null,
      gender: null,
      lastPartnerId: null,
      msgTimes: [],
      lastTyping: 0,
      sentIds: [],
      reactTimes: [],
    });
    this.send(server, { type: "online", count: this.sockets().length });
    this.broadcastOnline();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (_) {
      return;
    }
    const a = this.att(ws);

    switch (msg.type) {
      case "find": {
        this.findPartner(ws, { region: msg.region, gender: msg.gender });
        break;
      }
      case "next": {
        this.unpair(ws);
        // Reuse stored region/gender unless the client overrides.
        this.findPartner(ws, { region: msg.region, gender: msg.gender });
        break;
      }
      case "leave": {
        this.unpair(ws);
        break;
      }
      case "report": {
        // Disconnect the pair and never rematch these two next.
        this.unpair(ws);
        this.send(ws, { type: "reported" });
        break;
      }
      case "message": {
        const partner = this.byId(a.partnerId);
        if (!partner) return;
        const text = String(msg.text ?? "").slice(0, MAX_TEXT).trim();
        if (!text) return;
        const now = Date.now();
        const times = (a.msgTimes || []).filter((t) => now - t < 10000);
        if (times.length >= MAX_MSGS_PER_10S) return; // flood guard
        times.push(now);
        const id = this.normMsgId(msg.id);
        const sentIds = id ? [...(a.sentIds || []), id].slice(-50) : a.sentIds || [];
        this.setAtt(ws, { msgTimes: times, sentIds });
        const out = { type: "message", text };
        if (id) out.id = id;
        const replyTo = this.normReplyTo(msg.replyTo);
        if (replyTo) out.replyTo = replyTo;
        this.send(partner, out);
        break;
      }
      case "react": {
        const partner = this.byId(a.partnerId);
        if (!partner) return;
        const id = this.normMsgId(msg.id);
        if (!id) return;
        const emoji = msg.emoji == null ? null : String(msg.emoji);
        if (emoji !== null && !REACTION_EMOJIS.includes(emoji)) return;
        const now = Date.now();
        const times = (a.reactTimes || []).filter((t) => now - t < 10000);
        if (times.length >= 30) return; // flood guard
        times.push(now);
        this.setAtt(ws, { reactTimes: times });
        this.send(partner, { type: "react", id, emoji });
        break;
      }
      case "delete": {
        const partner = this.byId(a.partnerId);
        if (!partner) return;
        const id = this.normMsgId(msg.id);
        if (!id) return;
        // Only the sender of a message may delete it.
        if (!(a.sentIds || []).includes(id)) return;
        this.setAtt(ws, { sentIds: (a.sentIds || []).filter((x) => x !== id) });
        this.send(partner, { type: "delete", id });
        break;
      }
      case "typing": {
        const partner = this.byId(a.partnerId);
        if (!partner) return;
        const now = Date.now();
        if (now - (a.lastTyping || 0) < 500) return;
        this.setAtt(ws, { lastTyping: now });
        this.send(partner, { type: "typing" });
        break;
      }
    }
  }

  async webSocketClose(ws) {
    this.unpair(ws);
    this.setAtt(ws, { waiting: false, partnerId: null });
    // The closing socket may still be listed; count the rest.
    const count = this.sockets().filter((s) => s !== ws).length;
    for (const s of this.sockets()) {
      if (s !== ws) this.send(s, { type: "online", count });
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
