# TapeTalk

Live random stranger chat. Open the link, pick Male or Female, and get matched with someone of the opposite gender in one Worldwide pool. No signup, no name, no photo, no history stored. When the chat ends, it is gone.

Live: https://1-1504.tapekit.org/talk.html
Mirror: https://tapetalk-site.onchain-circuit.workers.dev/talk.html

Built by ONchain Circuit (Rajshahi, Bangladesh), from a phone.

## What's new in v4

- Live voice calls (WebRTC, phone to phone)
- Voice notes, up to 60 seconds, relayed only to your matched partner and never stored on a server
- Text chat stays as before: reactions, swipe / long-press reply, delete your own message

## How it works

- `talk.html` is one self-contained page. In production it lives on-chain in the TapeOut container `1.1504.tape`.
- `worker.js` is the realtime server: a Cloudflare Worker with one Durable Object (`Matchmaker`) that holds the pool and pairs people over WebSocket. On-chain storage cannot do realtime messaging, so the page is on-chain and the live matching runs on the Worker.
- Voice calls go directly between the two phones (WebRTC). The Worker only passes the call-setup signals and issues short-lived TURN relay credentials when a direct connection cannot be made. Voice is encrypted in transit; nothing is recorded or stored.
- `wrangler.toml` is the Worker config (Durable Object binding + migration).

## Features

- Male / Female select, opposite-gender matching only
- One Worldwide pool
- English first, Chinese switch
- Text, voice notes and live voice calls
- Message reactions, swipe / long-press reply with quote, delete your own message
- Typing indicator, online counter, report, next, end chat

## Run your own

1. Deploy the server: `npx wrangler deploy` (needs your own Cloudflare account; no keys are in this repo).
2. In `talk.html`, point the WebSocket URL at your Worker (`wss://<your-worker>/ws`).
3. Host `talk.html` anywhere static, or upload it into a TapeOut container with TapeCode.
4. For voice calls across networks, the Worker can use Cloudflare TURN if you set the `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` Worker secrets. Without them it falls back to a public relay, which is fine for testing but not for heavy use.

## Safety notes

Gender is self-declared and not verified. Chats are anonymous and nothing is stored, but the other person can screenshot, and people can lie about who they are. Do not share personal info. Use Report / End any time. Rate limits are enforced server-side.

## Licence

MIT. See `LICENSE`.
