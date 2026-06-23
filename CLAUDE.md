# CLAUDE.md — Owl AI Bank

This file provides guidance to Claude Code when working in this repository.

## Project Overview

Owl AI Bank is a demo AI banking assistant that shows Twilio's **Conversation Orchestrator**, **Conversation Memory**, and **Agent Connect (TAC)** APIs working together across voice and SMS. A single "Aubrey" customer persona is seeded with loan data. The agent contacts her via SMS, escalates to voice if needed, verifies identity via OTP, answers questions from a knowledge base, and persists context to her Memory profile across sessions.

## Architecture

### Two-server layout

```
ngrok (8085) ──► Fastify (OWL_PORT=8085)
                  ├── HTTP routes (webhooks, Agent Console, SSE, cron triggers)
                  └── WS /tac ──proxy──► TAC server (TAC_PORT=3001)
                                          ├── VoiceChannel (ConversationRelay)
                                          └── SMSChannel (Orchestrator SMS)
```

**Why two servers?** TACServer registers a global Fastify `preHandler` hook that validates Twilio webhook signatures on ALL POST routes — including internal cron routes (`/cron/sms`, `/cron/voice`). Running TAC on its own port (3001) isolates this hook. The WebSocket proxy at `/tac` on 8085 transparently pipes ConversationRelay sessions to port 3001. Single ngrok tunnel on 8085 covers everything.

### Key files

| File | Purpose |
|------|---------|
| `src/index.ts` | Fastify server, routes, webhook handlers, WS proxy |
| `src/tac.ts` | TAC voice + SMS agent (OpenAI tool loop, Verify gate, Memory recall) |
| `src/memory.ts` | Conversation Memory API — direct HTTP helpers |
| `src/conversations.ts` | Conversation Orchestrator API — direct HTTP helpers |
| `src/sse.ts` | SSE broadcast hub for Agent Console |
| `src/capture-rules.ts` | One-time: registers SMS + Voice capture rules on Orchestrator config |
| `seed-aubrey.ts` | One-time: creates Aubrey's Memory profile and initial traits |
| `public/index.html` | Agent Console (dark theme, 3-panel: transcript + context + log) |
| `public/chat.html` | Customer-facing chat UI |

## Build and Run

```bash
# Install dependencies
npm install

# Development (tsx watch — restarts on file changes)
npm run dev

# Production build + start
npm run build
npm start

# One-time setup (run in this order the first time)
npm run seed           # Create Aubrey's Memory profile
npm run capture-rules  # Register SMS + Voice capture rules on Orchestrator

# ngrok tunnel (required for Twilio webhooks)
ngrok http 8085 --domain=yourname.ngrok.app
```

## TAC SDK Patterns

TAC (`twilio-agent-connect`) is installed from GitHub: `twilio/twilio-agent-connect-typescript`.

```typescript
import { TAC, VoiceChannel, SMSChannel, TACServer } from 'twilio-agent-connect';

// CRITICAL: constructor is private — always use the async factory
const tac = await TAC.create();  // NOT: new TAC()

const voiceChannel = new VoiceChannel(tac);
const smsChannel = new SMSChannel(tac);
tac.registerChannel(voiceChannel);
tac.registerChannel(smsChannel);

// TACMemoryResponse has: .observations, .summaries, .communications, .hasMemoryFeatures
// It does NOT have .traits — fetch traits separately via Memory API if needed
const mem = await tac.retrieveMemory(session, 'customer query');

// TACServer runs on its own port (NOT the shared Fastify instance)
const server = new TACServer(tac, {
  voice: { host: '0.0.0.0', port: 3001 },
  development: true,
  webhookPaths: { ws: '/tac' },
});
await server.start();
```

**Key callbacks:**
- `tac.onMessageReady(async ({ conversationId, message, session, channel }))` — fires for each inbound message
- `tac.onConversationEnded(async ({ session }))` — fires when call/SMS ends; clean up per-conversation state here

**Caller phone:** extracted from `session.authorInfo?.address` on first message; cache it in a per-conversation Map.

## Conversation Orchestrator API

The demo uses direct HTTP calls (not the Node SDK) against `https://conversations.twilio.com/v2`.

**Critical: API-initiated SMS does NOT auto-capture into Orchestrator.** You must explicitly create a Conversation via the API.

```typescript
// Create a conversation (safe to call repeatedly — handles 409)
const res = await fetch(`https://conversations.twilio.com/v2/Conversations`, {
  method: 'POST',
  headers: { Authorization: `Basic ${btoa(`${SID}:${TOKEN}`)}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    configurationId: process.env.ORCHESTRATOR_CONFIG_SID,
    participants: [{ type: 'CUSTOMER', profileId, addresses: [{ channel: 'SMS', address: phoneNumber }] }],
  }),
});
// On 409 "Address mapping already exists" — parse the existing conv ID from the error body:
// text.match(/conv_conversation_\w+/)
```

**Capture rules** (`src/capture-rules.ts`) register SMS and Voice auto-capture on the Orchestrator config — run once at setup. Without them, inbound messages won't be routed to the conversation thread.

## Conversation Memory API

Direct HTTP calls against `https://memory.twilio.com/v1/Stores/{storeId}`.

**Profile lifecycle:**
```
lookup by phone → not found → create profile → seed traits → done
                → found → recall context → build system prompt
```

**Recall (for system prompt injection):**
```typescript
const res = await fetch(`${BASE}/Profiles/${profileId}/Recall`, {
  method: 'POST',
  headers: { Authorization: authHeader() },
  body: JSON.stringify({ query: 'loan status and customer history', observationsLimit: 10 }),
});
// Returns: { observations: [...], summaries: [...] }
```

**Writing a ConversationSummary — exact body shape required:**
```typescript
// BOTH the array wrapper AND occurredAt are required — omitting either returns 400
body: JSON.stringify({
  summaries: [{
    conversationId: convId,
    content: 'Summary text here',
    occurredAt: new Date().toISOString(),
  }]
})
```

**Writing Observations:**
```typescript
body: JSON.stringify({
  observations: [{
    content: 'Customer confirmed loan ID',
    occurredAt: new Date().toISOString(),
    source: 'voice-agent',
  }]
})
```

**Trait group:** traits are namespaced under `LoanOutreach` (the trait group name). Patch traits via `PATCH /Profiles/{id}`.

## Twilio Verify OTP Flow

```typescript
// Send OTP
const send = await fetch(
  `https://verify.twilio.com/v2/Services/${process.env.TWILIO_VERIFY_SERVICE_SID}/Verifications`,
  { method: 'POST', headers: { Authorization: authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: callerPhone, Channel: 'sms' }) }
);

// Check OTP (after user provides code)
const check = await fetch(
  `https://verify.twilio.com/v2/Services/${process.env.TWILIO_VERIFY_SERVICE_SID}/VerificationCheck`,
  { method: 'POST', headers: { Authorization: authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: callerPhone, Code: userCode }) }
);
const { status } = await check.json();
if (status === 'approved') { /* verified */ }
```

## ConversationRelay / Voice TwiML

```typescript
// Inbound voice webhook — return this TwiML
const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="wss://${process.env.NGROK_DOMAIN_TAC}/tac" />
  </Connect>
</Response>`;
```

Fastify must parse `application/x-www-form-urlencoded` for Twilio webhooks:
```typescript
fastify.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
  done(null, Object.fromEntries(new URLSearchParams(body as string)));
});
```

## Knowledge Base

The loan application knowledge base SID is hardcoded in `src/tac.ts`:
```typescript
const KB_ID = 'know_knowledgebase_01kvbc69gtea597csakvcbrfgt';
```

To use your own knowledge base, replace this SID with your own `know_knowledgebase_...` SID from Enterprise Knowledge.

## Answering Machine Detection (AMD)

```typescript
// Outbound call with async AMD
await twilioClient.calls.create({
  to: customerPhone,
  from: process.env.TWILIO_PHONE_NUMBER,
  url: `https://${NGROK}/webhooks/voice-inbound`,
  machineDetection: 'Enable',
  asyncAmd: 'true',
  asyncAmdStatusCallback: `https://${NGROK}/webhooks/amd`,
});

// AMD callback — check AnsweredBy
// 'machine_start' → inject voicemail TwiML
// 'human' → real person answered
```

## SSE Architecture

All Agent Console updates are pushed via Server-Sent Events from `src/sse.ts`. No polling. Event types: `log`, `trait-update`, `timeline-update`, `chat-message`, `conversation-closed`.

## Coding Standards

- **Simplicity first** — make every change as simple as possible; impact minimal code
- **No laziness** — find root causes; no temporary fixes
- **Minimal impact** — only touch what's necessary
- **No mock mode** — always use real Twilio APIs; never fake/simulated environments. Jest test doubles (`jest.fn`, `jest.mock`) are fine for unit tests
- **Evergreen code** — never name things 'improved', 'new', 'enhanced'; comments should describe what is, not how it evolved
- **NEVER use `--no-verify` when committing**
- **Comments** — only when the WHY is non-obvious; no docstrings or multi-line blocks; every file starts with two `// ABOUTME:` lines
- **dotenv** — always use `{ override: true }` so `.env` wins over inherited shell vars
- **Commit regularly** — atomic units of functionality; imperative mood; don't wait until everything is done

## Testing

- Tests must cover the functionality being implemented
- Never ignore test output — logs contain critical information
- Test output must be pristine (no unexpected errors or warnings)
- Practice TDD: write failing tests first, implement to make them pass
- Run the full test suite before marking work complete

## Communication Style

- Get straight to the point; skip preamble phrases ("Great!", "Absolutely!")
- Be direct, professional, concise
- Bias toward action over analysis — produce deliverables within 2-3 messages
- Disagree or say "I don't know" when appropriate — more useful than false confidence
- Before starting a document or analysis, confirm framing in 1-2 sentences

## Session Discipline

- Verify the active branch before committing — don't land feature work on leftover branches
- Form a hypothesis before debugging; verify with data before attempting fixes
- When blocked by an unexpected error, report it rather than trying random workarounds
- After modifying TypeScript, run `tsc --noEmit` before committing
