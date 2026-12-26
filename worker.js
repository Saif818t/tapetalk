// TapeTalk — random anonymous stranger chat server for TapeOut (same style as Two Strangers)
// Cloudflare Worker + one Durable Object ("global") that does matchmaking.
// Protocol (JSON over WebSocket), matches the TapeCode website prompt:
//   client -> server: {type:"find",region:"worldwide",gender:"male"|"female"}
//                     {type:"message",id,text,replyTo?} {type:"typing"}
//                     {type:"react",id,emoji|null} {type:"delete",id}
//                     {type:"call",kind:"invite|accept|decline|cancel|offer|answer|ice|hangup",callId,sdp?,candidate?}
//                       Live voice (WebRTC) signaling relay, matched pair only.
//                     {type:"voice",id,seq,total,mime,duration,data}
//                       Recorded voice note, base64 chunks relayed to matched
//                       partner only. Never stored on the server.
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
const CALL_KINDS = ["invite", "accept", "decline", "cancel", "offer", "answer", "ice", "hangup"];
const MAX_SDP = 20000;
const MAX_CANDIDATE = 2000;
// Voice notes: max 60s, chunked base64. 24 chunks x ~64KB data = ~1.15MB
// base64 ceiling (~860KB audio), far above 60s of 32kbps opus (~240KB).
const VOICE_MIMES = ["audio/webm", "audio/mp4", "audio/ogg", "audio/mpeg", "audio/aac"];
const MAX_VOICE_CHUNKS = 24;
const MAX_VOICE_CHUNK = 90000; // base64 chars per chunk
const MAX_VOICE_DURATION = 61;
const BASE64_RE = /^[A-Za-z0-9+/=]+$/;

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
    if (url.pathname === "/turn-credentials") {
      return turnCredentials(env);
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
      callTimes: [],
      voiceTimes: [],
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
      case "call": {
        // WebRTC live-voice signaling: relay only to the matched partner.
        const partner = this.byId(a.partnerId);
        if (!partner) return;
        const kind = String(msg.kind || "");
        if (!CALL_KINDS.includes(kind)) return;
        const callId = this.normMsgId(msg.callId);
        if (!callId) return;
        const now = Date.now();
        const times = (a.callTimes || []).filter((t) => now - t < 10000);
        if (times.length >= 120) return; // ICE bursts are normal; flood guard only
        times.push(now);
        this.setAtt(ws, { callTimes: times });
        const out = { type: "call", kind, callId };
        if (kind === "offer" || kind === "answer") {
          const sdp = msg.sdp;
          if (!sdp || typeof sdp !== "object") return;
          if (sdp.type !== kind) return;
          if (typeof sdp.sdp !== "string" || !sdp.sdp || sdp.sdp.length > MAX_SDP) return;
          out.sdp = { type: sdp.type, sdp: sdp.sdp };
        } else if (kind === "ice") {
          const c = msg.candidate;
          if (c === null) {
            out.candidate = null; // end-of-candidates
          } else {
            if (!c || typeof c !== "object") return;
            if (typeof c.candidate !== "string" || c.candidate.length > MAX_CANDIDATE) return;
            out.candidate = {
              candidate: c.candidate,
              sdpMid: typeof c.sdpMid === "string" ? c.sdpMid.slice(0, 64) : null,
              sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) ? c.sdpMLineIndex : null,
              usernameFragment: typeof c.usernameFragment === "string" ? c.usernameFragment.slice(0, 64) : null,
            };
          }
        }
        this.send(partner, out);
        break;
      }
      case "voice": {
        // Recorded voice note: relay base64 chunks to matched partner only.
        // Nothing is stored; chunks pass through and are gone.
        const partner = this.byId(a.partnerId);
        if (!partner) return;
        const id = this.normMsgId(msg.id);
        if (!id) return;
        const total = msg.total, seq = msg.seq;
        if (!Number.isInteger(total) || total < 1 || total > MAX_VOICE_CHUNKS) return;
        if (!Number.isInteger(seq) || seq < 0 || seq >= total) return;
        const mime = String(msg.mime || "").split(";")[0].trim().toLowerCase();
        if (!VOICE_MIMES.includes(mime)) return;
        const duration = Number(msg.duration);
        if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_VOICE_DURATION) return;
        const data = msg.data;
        if (typeof data !== "string" || !data || data.length > MAX_VOICE_CHUNK) return;
        if (!BASE64_RE.test(data)) return;
        const now = Date.now();
        const times = (a.voiceTimes || []).filter((t) => now - t < 10000);
        if (times.length >= 60) return; // ~2 full notes per 10s flood guard
        times.push(now);
        const patch = { voiceTimes: times };
        if (seq === 0) {
          // Register id so the sender can delete the note later.
          patch.sentIds = [...(a.sentIds || []), id].slice(-50);
        }
        this.setAtt(ws, patch);
        this.send(partner, { type: "voice", id, seq, total, mime, duration, data });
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

// TURN relay credentials for live voice. Direct STUN-only calls fail on
// symmetric NAT / CGNAT mobile networks; a relay fixes that.
// Preferred: Cloudflare TURN (set Worker secrets CF_TURN_KEY_ID and
// CF_TURN_API_TOKEN after activating Realtime TURN in the dashboard).
// Fallback: Metered Open Relay static-auth, the vendor's documented
// no-signup shared-secret scheme (secret is public by design; credentials
// minted here are time-limited). Media stays DTLS-SRTP encrypted either way.
async function turnCredentials(env) {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
  };
  if (env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) {
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${env.CF_TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl: 7200 }),
        }
      );
      if (res.ok) {
        const data = await res.json();
        if (data && data.iceServers) {
          return new Response(JSON.stringify({ iceServers: data.iceServers, provider: "cloudflare" }), { headers });
        }
      }
    } catch (_) { /* fall through to open relay */ }
  }
  const expiry = Math.floor(Date.now() / 1000) + 7200;
  const username = `${expiry}:tapetalk`;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode("openrelayprojectsecret"),
    { name: "HMAC", hash: "SHA-1" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(username));
  const credential = btoa(String.fromCharCode(...new Uint8Array(sig)));
  const host = "staticauth.openrelay.metered.ca";
  const iceServers = [{
    urls: [
      `turn:${host}:80`,
      `turn:${host}:80?transport=tcp`,
      `turn:${host}:443`,
      `turn:${host}:443?transport=tcp`,
      `turns:${host}:443?transport=tcp`,
    ],
    username,
    credential,
  }];
  return new Response(JSON.stringify({ iceServers, provider: "openrelay" }), { headers });
}
