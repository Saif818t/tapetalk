# TapeTalk

Live random stranger chat. Open the link, pick Male or Female, and get matched with someone of the opposite gender in one Worldwide pool. No signup, no name, no photo.

Live: https://1-1504.tapekit.org/talk.html
Mirror: https://tapetalk-site.onchain-circuit.workers.dev/

Built by ONchain Circuit (Rajshahi, Bangladesh), from a phone.

## How it works

- `talk.html` is one self-contained page. In production it lives on-chain in the TapeOut container `1.1504.tape`.
- `worker.js` is the realtime server: a Cloudflare Worker with one Durable Object (`Matchmaker`) that holds the pool and pairs people over WebSocket. On-chain storage cannot do realtime messaging, so the page is on-chain and the live matching runs on the Worker.
- `wrangler.toml` is the Worker config (Durable Object binding + migration).

## Features

- Male / Female select, opposite-gender matching only
- One Worldwide pool
- English first, Chinese switch
- Message reactions, swipe / long-press reply with quote, delete your own message
- Typing indicator, online counter, report, next, end chat

## Run your own

1. Deploy the server: `npx wrangler deploy` (needs your own Cloudflare account; no keys are in this repo).
2. In `talk.html`, point the WebSocket URL at your Worker (`wss://<your-worker>/ws`).
3. Host `talk.html` anywhere static, or upload it into a TapeOut container with TapeCode.

## Safety notes

Gender is self-declared and not verified. Chats are anonymous; use Report / End any time. Rate limits are enforced server-side.

## Licence

MIT. See `LICENSE`.
