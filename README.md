# Owl AI Bank — Memory Loop Demo

A proof-of-concept AI banking assistant that demonstrates Twilio's **Conversation Orchestrator**, **Conversation Memory**, and **Agent Connect** APIs working together across voice and SMS.

The demo simulates a loan-outreach workflow for a fictional customer ("Aubrey"). An AI agent contacts her via SMS, escalates to a voice call if needed, verifies her identity via OTP, answers questions from a knowledge base, and persists everything to a Memory profile that survives across conversations.

## What's in the box

| Component | Purpose |
|-----------|---------|
| **Fastify HTTP server** (port 8085) | Agent Console UI, webhooks, SSE |
| **TAC server** (port 3001) | Twilio Agent Connect — handles VoiceChannel (ConversationRelay) and SMSChannel |
| **Agent Console** (`/`) | Dark-theme dashboard: live transcript, customer context, observability log |
| **OpenAI GPT-4o-mini** | Powers the voice + SMS agent |
| **Twilio Conversation Memory** | Persists customer profile and history across sessions |
| **Twilio Conversation Orchestrator** | Unified conversation thread (SMS + voice) |
| **Twilio Verify** | OTP identity verification during calls |

---

## Prerequisites

- Node.js 20+
- A Twilio account with access to: **Conversation Orchestrator**, **Conversation Memory**, **Verify**, a phone number capable of SMS and voice, and API Keys
- An **ngrok account** with a reserved static domain
- An **OpenAI API key**
- Access to the **`twilio-agent-connect`** npm package (see note below)

> **Package note**: `twilio-agent-connect` is installed from the npm registry. `npm install` will pull it automatically.

---

## Setup

### 1. Clone and install

```bash
git clone https://github.com/YOUR_USERNAME/owl-ai-bank.git
cd owl-ai-bank
npm install
```

### 2. Configure environment variables

```bash
cp .env.example .env
```

Open `.env` and fill in every value. See the [Environment Variables](#environment-variables) section for details on where to find each one.

### 3. Create Twilio services (first time only)

You need three pre-existing Twilio services before running:

**a) Conversation Memory store**

Create one in the Twilio Console (or via API) and copy the `mem_store_...` SID into `MEMORY_STORE_SID`.

**b) Conversation Orchestrator configuration**

Create one in the Twilio Console and copy the `conv_configuration_...` SID into `ORCHESTRATOR_CONFIG_SID`.

**c) Verify service**

Create one at console.twilio.com → Verify → Services. Copy the `VA...` SID into `TWILIO_VERIFY_SERVICE_SID`.

### 4. Configure ngrok

You need a **reserved static domain** so Twilio can reach your local server.

```bash
# Install ngrok if you haven't: https://ngrok.com/download
ngrok http 8085 --domain=yourname.ngrok.app
```

Set `NGROK_DOMAIN_TAC=yourname.ngrok.app` in `.env` (no `https://` prefix).

### 5. Configure your Twilio phone number

In the Twilio Console, point your phone number's webhooks at your ngrok domain:

| Event | URL |
|-------|-----|
| Voice — A call comes in | `https://NGROK_DOMAIN_TAC/webhooks/voice-inbound` |
| Voice — Call status changes | `https://NGROK_DOMAIN_TAC/webhooks/voice-status` |
| Messaging — A message comes in | `https://NGROK_DOMAIN_TAC/webhooks/sms-inbound` |

The AMD (Answering Machine Detection) callback is set programmatically on outbound calls — no manual webhook configuration needed for it.

### 6. Seed the demo customer and capture rules

```bash
# Creates Aubrey's Memory profile (safe to run again — no-op if profile exists)
npm run seed

# Registers SMS + Voice capture rules on the Orchestrator config
npm run capture-rules
```

`npm run seed` will use `AUBREY_PHONE` from your `.env`. To reset Aubrey's `outreachStage` back to `idle`, delete her profile via the Memory API or Twilio Console and re-run the seed.

---

## Running

```bash
# Terminal 1 — ngrok tunnel (keep this running)
ngrok http 8085 --domain=yourname.ngrok.app

# Terminal 2 — demo server
npm run dev
```

Open **http://localhost:8085** for the Agent Console.

For a production-style start (compile first):

```bash
npm run build
npm start
```

---

## Demo flow

1. **SMS Outreach** — click the button in the Agent Console to send an SMS to Aubrey and open an Orchestrator conversation thread.
2. **Voice Escalation** — click to place an outbound call with Answering Machine Detection. If voicemail is detected, the AI leaves a message; if a human answers, the agent verifies identity via OTP before discussing account details.
3. **Reply in Console** — type in the console to respond as the agent (messages are written to the Orchestrator thread but not sent as SMS/voice, so you can simulate the conversation without actually texting).
4. **Close Chat** — closes the conversation, writes a Memory summary and observation for the next session.

---

## Environment Variables

| Variable | Where to find it |
|----------|-----------------|
| `TWILIO_ACCOUNT_SID` | console.twilio.com → Account Info |
| `TWILIO_AUTH_TOKEN` | console.twilio.com → Account Info |
| `TWILIO_API_KEY` | console.twilio.com → Account → API Keys → Create new key |
| `TWILIO_API_SECRET` | Shown once at API key creation — save it |
| `TWILIO_PHONE_NUMBER` | console.twilio.com → Phone Numbers (must have SMS + Voice) |
| `MEMORY_STORE_SID` | Twilio Console → Conversation Memory → your store |
| `ORCHESTRATOR_CONFIG_SID` | Twilio Console → Conversation Orchestrator → your config |
| `TWILIO_CONVERSATION_CONFIGURATION_ID` | Same value as `ORCHESTRATOR_CONFIG_SID` — required by TAC SDK |
| `TWILIO_VERIFY_SERVICE_SID` | console.twilio.com → Verify → Services |
| `OPENAI_API_KEY` | platform.openai.com → API Keys |
| `NGROK_DOMAIN_TAC` | ngrok dashboard → Your reserved domain (no `https://`) |
| `AUBREY_PHONE` | The phone number you want to use as the demo customer |
| `OWL_PORT` | Optional — defaults to `8085` |
| `TAC_PORT` | Optional — defaults to `3001` |

---

## Architecture

```
Browser
  └── GET /  → Agent Console (public/index.html)
  └── GET /events → SSE stream (live transcript / trait / log updates)

Fastify (OWL_PORT=8085)
  ├── POST /cron/sms          → trigger outbound SMS via TAC SMSChannel
  ├── POST /cron/voice        → trigger outbound call via Twilio REST
  ├── POST /cron/close-chat   → close active conversation, write Memory summary
  ├── POST /chat/send         → agent reply from console
  ├── GET  /api/communications/:id → fetch Orchestrator thread
  ├── POST /webhooks/voice-inbound → inbound call, returns ConversationRelay TwiML
  ├── POST /webhooks/voice-status  → call status callback
  ├── POST /webhooks/sms-inbound   → inbound SMS, forwarded to TAC SMSChannel
  ├── POST /webhooks/amd           → AMD result callback
  └── WS   /tac               → proxy WebSocket to TAC server on localhost:3001

TAC Server (TAC_PORT=3001)
  ├── VoiceChannel → handles ConversationRelay WebSocket sessions
  └── SMSChannel   → handles inbound/outbound SMS via Orchestrator

External APIs
  ├── memory.twilio.com   → Conversation Memory (profile recall, traits, observations)
  ├── conversations.twilio.com/v2 → Conversation Orchestrator (threads, participants)
  ├── verify.twilio.com   → OTP send/check
  ├── knowledge.twilio.com → Knowledge base search (loan application steps)
  └── api.openai.com      → GPT-4o-mini (agent LLM)
```

---

## Project structure

```
owl-ai-bank/
├── src/
│   ├── index.ts          # Fastify server, routes, webhook handlers
│   ├── tac.ts            # TAC voice + SMS agent (OpenAI tool loop)
│   ├── memory.ts         # Conversation Memory API helpers
│   ├── conversations.ts  # Conversation Orchestrator API helpers
│   ├── sse.ts            # Server-Sent Events broadcast hub
│   └── capture-rules.ts  # One-time setup: Orchestrator capture rules
├── public/
│   ├── index.html        # Agent Console UI
│   └── chat.html         # Customer-facing chat UI
├── seed-aubrey.ts        # One-time setup: seed demo customer profile
├── package.json
├── tsconfig.json
├── .env.example
└── README.md
```

---

## Notes

- The knowledge base (`KB_ID` in `src/tac.ts`) is hardcoded to a specific Twilio Enterprise Knowledge instance. If you want to use your own knowledge base, replace that SID with your own `know_...` SID.
- The demo is intentionally single-customer (Aubrey). To support multiple customers, the seeding and outreach logic would need to be parameterized.
- `twilio-agent-connect` uses `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN` from the environment automatically via `TAC.create()` — no additional configuration needed beyond your `.env`.
