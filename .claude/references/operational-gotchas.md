# Operational Gotchas

Discovered through real debugging sessions building this demo.

## TAC / Two-Server Architecture

- **TACServer registers a global signature validation hook** — `TACServer` calls `fastify.addHook('preHandler', ...)` for ALL POST routes unconditionally. This blocks internal cron routes (`/cron/sms`, `/cron/voice`) with 403 "Invalid webhook signature". Solution: run TAC on its own port (3001) using its own Fastify instance, not the shared one. Add a WebSocket proxy at `/tac` on the main port (8085) to pipe ConversationRelay sessions transparently.

- **TAC constructor is private** — `new TAC(config)` throws. Always use the async factory: `await TAC.create()`.

- **TACMemoryResponse has no `.traits`** — `tac.retrieveMemory()` returns `.observations`, `.summaries`, `.communications`, `.hasMemoryFeatures`. Traits are NOT on the memory response. Fetch traits separately via the Memory API `GET /Profiles/{id}` if needed.

- **Caller phone is on `session.authorInfo?.address`** — Not guaranteed to be present on every message. Cache it in a per-conversation Map on first receipt.

## Conversation Orchestrator

- **API-initiated SMS does NOT auto-capture** — If you send an SMS via REST API (or TAC's SMSChannel), the Orchestrator does not automatically create a conversation thread. You must call `POST /Conversations` explicitly before or immediately after sending the first message. Without this, `closeConversation` and `fetchCommunications` silently operate on the wrong (or no) conversation.

- **409 "Address mapping already exists"** — On repeated demo runs, the previous conversation may still be open. On 409, parse the existing `conv_conversation_...` SID from the error body with a regex: `text.match(/conv_conversation_\w+/)`.

- **`closeConversation` 400 "Conversation is closed"** — Usually means you're referencing a conversation from a different Orchestrator config SID. Verify `ORCHESTRATOR_CONFIG_SID` matches the config you created conversations under.

## Conversation Memory API

- **`ConversationSummaries` requires array wrapper + `occurredAt`** — Flat body `{ conversationId, content }` returns 400 "summaries must not be null". Correct shape: `{ summaries: [{ conversationId, content, occurredAt: ISO }] }`. Missing `occurredAt` also returns 400.

- **`Observations` also requires array wrapper + `occurredAt` + `source`** — Same pattern as summaries.

## Fastify + Twilio Webhooks

- **Twilio sends `application/x-www-form-urlencoded`** — Fastify doesn't parse this by default. Without `addContentTypeParser`, webhook handlers receive an empty body and AMD/SMS/voice callbacks silently fail with 415 Unsupported Media Type. Add this once in `src/index.ts`:
  ```typescript
  fastify.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });
  ```

## ngrok

- **VPN SSL inspection breaks ngrok** — Corporate VPN proxies intercept TLS and replace the cert. ngrok's TLS handshake fails. Symptoms: "certificate verify failed" or "connection refused" in ngrok logs. Fix: disconnect VPN before running ngrok.

- **`NGROK_DOMAIN_TAC` is the domain only, no protocol** — Set `yourname.ngrok.app`, not `https://yourname.ngrok.app`. But `VOICE_PUBLIC_DOMAIN` (if you use it) requires the full `https://` URL.

## Verify API

- **Verify Service FriendlyName rejects names with 5+ total digits** — `POST /v2/Services` returns 60200 "Invalid parameter" if FriendlyName contains 5+ digit characters total. Use alpha-only names when creating services programmatically.

## TypeScript ESM

- **Project uses `"type": "module"` with NodeNext** — Import paths in source must include `.js` extension (even when importing `.ts` files): `import { foo } from './memory.js'`. Missing `.js` causes runtime "Cannot find module" errors.

## Voice Call Routing

- **Empty `voiceUrl` on a Twilio number causes silent instant call failure** — Call fails instantly with `duration: 0`, zero diagnostics, no debugger alerts. Always verify that the destination number has a non-empty voice webhook configured before troubleshooting call failures.

## Auth

- **API key auth cannot fetch `/Accounts/{SID}.json`** — That endpoint requires auth token auth. Use `IncomingPhoneNumbers.json?PageSize=1` as a lightweight auth validation endpoint when using API keys.
