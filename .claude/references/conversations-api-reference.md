# Conversations Layer — API Quick Reference

Quick lookup for Twilio Conversations layer products used in this project. All calls in this codebase use direct HTTP (not the Node SDK) except where noted.

Last validated: 2026-05-13

## Auth Helper

```typescript
function authHeader(): string {
  return `Basic ${Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64')}`;
}
```

---

## Conversation Memory (`memory.twilio.com/v1`)

Base: `https://memory.twilio.com/v1/Stores/{storeId}`

| Operation | Method | Path |
|-----------|--------|------|
| Lookup profile by phone | POST | `/Profiles/Lookup` |
| Get profile | GET | `/Profiles/{profileId}` |
| Create profile | POST | `/Profiles` |
| Recall context | POST | `/Profiles/{profileId}/Recall` |
| Update traits | PATCH | `/Profiles/{profileId}` |
| Write observation | POST | `/Profiles/{profileId}/Observations` |
| Write summary | POST | `/Profiles/{profileId}/ConversationSummaries` |

**ConversationSummaries body — exact shape (both array wrapper and `occurredAt` required):**
```json
{
  "summaries": [{
    "conversationId": "conv_conversation_...",
    "content": "Summary text",
    "occurredAt": "2026-05-13T15:00:00.000Z"
  }]
}
```

**Observations body:**
```json
{
  "observations": [{
    "content": "Customer confirmed loan ID",
    "occurredAt": "2026-05-13T15:00:00.000Z",
    "source": "voice-agent"
  }]
}
```

**Recall body:**
```json
{ "query": "loan status and customer history", "observationsLimit": 10 }
```

**Trait group:** traits are namespaced under `LoanOutreach`. Traits available on Aubrey's profile: `givenName`, `loanId`, `loanStatus`, `isOptedIn`, `outreachStage`.

---

## Conversation Orchestrator (`conversations.twilio.com/v2`)

Base: `https://conversations.twilio.com/v2`

| Operation | Method | Path |
|-----------|--------|------|
| Create conversation | POST | `/Conversations` |
| Get conversation | GET | `/Conversations/{id}` |
| Close conversation | PUT | `/Conversations/{id}` (status: CLOSED) |
| List participants | GET | `/Conversations/{id}/Participants` |
| Add participant | POST | `/Conversations/{id}/Participants` |
| List communications | GET | `/Conversations/{id}/Communications` |
| Add communication | POST | `/Conversations/{id}/Communications` |
| Update config (capture rules) | PUT | `/ControlPlane/Configurations/{configId}` |

**Create conversation body:**
```json
{
  "configurationId": "conv_configuration_...",
  "participants": [{
    "type": "CUSTOMER",
    "profileId": "mem_profile_...",
    "addresses": [{ "channel": "SMS", "address": "+1XXXXXXXXXX" }]
  }]
}
```

**409 handling** — "Address mapping already exists" means a conversation already exists for that address. Parse the `conv_conversation_...` SID from the error message body and return it.

**API-initiated SMS does NOT auto-capture** — Must explicitly create the conversation via API. Capture rules only fire on inbound messages.

---

## Conversation Orchestrator — Node SDK (alternative)

```typescript
import Twilio from 'twilio';
const client = Twilio(apiKey, apiSecret, { accountSid });

// List configs
client.conversations.v2.configurations.list({ pageSize: 10 });

// Update config (uses PUT semantics — include all fields)
const current = await client.conversations.v2.configurations(configId).fetch();
await client.conversations.v2.configurations(configId).update({
  displayName: current.displayName,
  conversationGroupingType: current.conversationGroupingType,
  memoryStoreId: current.memoryStoreId,
  channelSettings: current.channelSettings,
});
```

---

## Enterprise Knowledge (`knowledge.twilio.com/v2`)

Base: `https://knowledge.twilio.com/v2`

| Operation | Method | Path |
|-----------|--------|------|
| Semantic search | POST | `/KnowledgeBases/{kbId}/Search` |

**Search body:**
```json
{ "query": "step 3 of loan application", "top": 5 }
```

Hardcoded KB SID in `src/tac.ts`: `know_knowledgebase_01kvbc69gtea597csakvcbrfgt`. Replace with your own KB if needed.

---

## ID Formats

| Product | Prefix | Example |
|---------|--------|---------|
| Memory Store | `mem_store_` | `mem_store_01krh59ydzed7sykybgaww1ynr` |
| Memory Profile | `mem_profile_` | `mem_profile_01krh59ydzed7sykybgaww1ynr` |
| Orchestrator Config | `conv_configuration_` | `conv_configuration_01krh5ayf5f8mr0b7c655mq29p` |
| Conversation | `conv_conversation_` | `conv_conversation_01krh5ayf5f8mr0b7c655mq29p` |
| Knowledge Base | `know_knowledgebase_` | `know_knowledgebase_01kvbc69gtea597csakvcbrfgt` |

---

## Common Patterns

### Poll for async operation completion

```typescript
let status = 'QUEUED';
while (status !== 'ACTIVE' && status !== 'FAILED') {
  await new Promise(r => setTimeout(r, 2000));
  const res = await fetch(`${BASE}/...`);
  status = (await res.json()).status;
}
```

### Verify API OTP

```typescript
// Send
await fetch(`https://verify.twilio.com/v2/Services/${SID}/Verifications`, {
  method: 'POST',
  headers: { Authorization: authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ To: phone, Channel: 'sms' }),
});

// Check
const { status } = await fetch(`https://verify.twilio.com/v2/Services/${SID}/VerificationCheck`, {
  method: 'POST',
  headers: { Authorization: authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ To: phone, Code: userEnteredCode }),
}).then(r => r.json());
// status === 'approved' means verified
```
