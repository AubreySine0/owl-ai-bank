# Running Owl AI Bank

## Prerequisites

- Node 20+
- ngrok with reserved domain (`asine.ngrok.app`)
- Root `.env` configured with all required vars

## Start ngrok

```bash
ngrok http 8085 --domain=asine.ngrok.app
```

## Start the demo server

```bash
cd infrastructure/owl-ai-bank
npm install        # first time only
npm run dev
```

Open **http://localhost:8085** for the Agent Console.

## One-time setup (if starting fresh)

```bash
# Create Aubrey's Memory profile
npm run seed

# Add SMS + Voice capture rules to the Orchestrator
npm run capture-rules
```

`npm run seed` is a no-op if Aubrey's profile already exists. To reset her `outreachStage` back to `idle`, delete the profile in the Twilio Console or via the Memory API first.

## Demo flow

1. **SMS Outreach** — sends SMS to Aubrey, opens an Orchestrator conversation
2. **Voice Escalation** — makes outbound call with AMD; leaves AI voicemail if machine detected
3. **Close Chat** — closes the active conversation and writes a Memory summary

## Env vars used

| Var | Purpose |
|-----|---------|
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` | Account auth |
| `TWILIO_API_KEY` / `TWILIO_API_SECRET` | TAC SDK auth |
| `TWILIO_PHONE_NUMBER` | Caller ID for outbound SMS/voice (`+18882187415`) |
| `AUBREY_PHONE` | Test customer phone number |
| `MEMORY_STORE_SID` | Conversation Memory store |
| `ORCHESTRATOR_CONFIG_SID` | Conversation Orchestrator config |
| `TWILIO_VERIFY_SERVICE_SID` | Verify OTP service |
| `OPENAI_API_KEY` | GPT-4o-mini for voice agent |
| `NGROK_DOMAIN_TAC` | ngrok domain (e.g. `asine.ngrok.app`) |
| `OWL_PORT` | Server port (default `8085`) |
| `TAC_PORT` | TAC WebSocket port (default `3001`) |
