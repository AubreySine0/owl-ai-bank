// ABOUTME: Twilio Conversation Orchestrator helpers — close conversations, write memory, fetch communications.
// ABOUTME: Conversation creation is handled by TAC (SMS via SMSChannel, Voice via VoiceChannel).

const CONVERSATIONS_BASE = 'https://conversations.twilio.com/v2';
const MEMORY_BASE = 'https://memory.twilio.com/v1';

function authHeader(): string {
  const sid = process.env.TWILIO_ACCOUNT_SID || '';
  const token = process.env.TWILIO_AUTH_TOKEN || '';
  return `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
}

export interface Communication {
  id: string;
  author: { address: string; channel: string };
  content: { text: string };
  createdAt: string;
}

export async function closeConversation(conversationId: string): Promise<void> {
  const res = await fetch(`${CONVERSATIONS_BASE}/Conversations/${conversationId}`, {
    method: 'PUT',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'CLOSED' }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Close conversation failed ${res.status}: ${text}`);
  }
}

interface ParticipantAddress {
  address: string;
  channel: string;
  channelId?: string | null;
}

interface Participant {
  id: string;
  type: string;
  profileId?: string | null;
  addresses: Array<ParticipantAddress>;
}

async function getParticipants(conversationId: string): Promise<Participant[]> {
  const res = await fetch(`${CONVERSATIONS_BASE}/Conversations/${conversationId}/Participants`, {
    headers: { Authorization: authHeader() },
  });
  if (!res.ok) return [];
  const data = await res.json() as { participants?: Participant[] };
  return data.participants ?? [];
}

async function addParticipant(
  conversationId: string,
  type: 'CUSTOMER' | 'AI_AGENT',
  address: string,
  channelId: string,
  profileId?: string,
): Promise<void> {
  const body: Record<string, unknown> = {
    type,
    addresses: [{ channel: 'CHAT', address, channelId }],
  };
  if (profileId) body.profileId = profileId;

  const res = await fetch(`${CONVERSATIONS_BASE}/Conversations/${conversationId}/Participants`, {
    method: 'POST',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    // 409 = already exists, safe to ignore
    if (res.status !== 409) throw new Error(`addParticipant failed ${res.status}: ${text}`);
  }
}

// Add dedicated CHAT participants representing the authenticated microsite session.
// The SMS participants remain unchanged — chat is a separate channel identity.
// Both participants share channelId = conversationId (the chat room).
// profileIdHint is the Memory API profile ID — used as the CHAT address so
// createChatCommunication can find the participant by matching state.profileId.
// Conversations V2 validates the body profileId against its own profile service,
// which uses a different SID, so we read that from the existing CUSTOMER participant.
export async function addChatParticipants(
  conversationId: string,
  profileIdHint: string,
): Promise<void> {
  const roomId = conversationId;
  const existing = await getParticipants(conversationId);
  const customer = existing.find((p) => p.type === 'CUSTOMER');
  const conversationsProfileId = customer?.profileId ?? undefined;
  await Promise.all([
    addParticipant(conversationId, 'CUSTOMER', profileIdHint, roomId, conversationsProfileId),
    addParticipant(conversationId, 'AI_AGENT', 'owl-ai-agent', roomId),
  ]);
}

// SMS communication — used for real outbound/inbound SMS in the thread.
export async function createSmsCommunication(
  conversationId: string,
  authorAddress: string,
  text: string,
): Promise<void> {
  const participants = await getParticipants(conversationId);
  const author = participants.find((p) => p.addresses.some((a) => a.address === authorAddress && a.channel === 'SMS'));
  const recipients = participants.filter((p) => !p.addresses.some((a) => a.address === authorAddress));

  if (!author || recipients.length === 0) {
    throw new Error(`createSmsCommunication: participant not found for ${authorAddress}`);
  }
  const authorAddr = author.addresses.find((a) => a.channel === 'SMS') ?? author.addresses[0];

  const res = await fetch(`${CONVERSATIONS_BASE}/Conversations/${conversationId}/Communications`, {
    method: 'POST',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      author: { participantId: author.id, address: authorAddr.address, channel: 'SMS' },
      content: { type: 'TEXT', text },
      recipients: recipients.map((p) => {
        const addr = p.addresses.find((a) => a.channel === 'SMS') ?? p.addresses[0];
        return { participantId: p.id, address: addr.address, channel: addr.channel };
      }),
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`createSmsCommunication failed ${res.status}: ${err}`);
  }
}

// CHAT communication — uses the dedicated CHAT participants added by addChatParticipants().
// authorChatAddress: profileId for member, 'owl-ai-agent' for agent.
export async function createChatCommunication(
  conversationId: string,
  authorChatAddress: string,
  text: string,
): Promise<void> {
  const participants = await getParticipants(conversationId);
  const roomId = conversationId;

  const author = participants.find((p) => p.addresses.some((a) => a.address === authorChatAddress && a.channel === 'CHAT'));
  const recipients = participants.filter((p) => !p.addresses.some((a) => a.address === authorChatAddress) && p.addresses.some((a) => a.channel === 'CHAT'));

  if (!author || recipients.length === 0) {
    throw new Error(`createChatCommunication: CHAT participants not found for ${authorChatAddress}. Have: ${participants.map(p => p.addresses.map(a => `${a.channel}:${a.address}`).join(',')).join(' | ')}`);
  }

  const res = await fetch(`${CONVERSATIONS_BASE}/Conversations/${conversationId}/Communications`, {
    method: 'POST',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channelId: roomId,
      author: { participantId: author.id, address: authorChatAddress, channel: 'CHAT' },
      content: { type: 'TEXT', text },
      recipients: recipients.map((p) => {
        const addr = p.addresses.find((a) => a.channel === 'CHAT')!;
        return { participantId: p.id, address: addr.address, channel: 'CHAT' };
      }),
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`createChatCommunication failed ${res.status}: ${err}`);
  }
}

// Keep old name as alias for SMS path — used by agent reply fallback
export async function createCommunication(
  conversationId: string,
  authorAddress: string,
  text: string,
): Promise<void> {
  return createSmsCommunication(conversationId, authorAddress, text);
}

export async function listCommunications(conversationId: string): Promise<Communication[]> {
  const res = await fetch(
    `${CONVERSATIONS_BASE}/Conversations/${conversationId}/Communications?pageSize=100`,
    { headers: { Authorization: authHeader() } },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`List communications failed ${res.status}: ${text}`);
  }
  const data = await res.json() as { communications?: Communication[] };
  return data.communications ?? [];
}

export async function writeSummary(
  profileId: string,
  conversationId: string,
  content: string,
): Promise<void> {
  const storeId = process.env.MEMORY_STORE_SID;
  const res = await fetch(
    `${MEMORY_BASE}/Stores/${storeId}/Profiles/${profileId}/ConversationSummaries`,
    {
      method: 'POST',
      headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        summaries: [{ conversationId, content, occurredAt: new Date().toISOString() }],
      }),
    },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Write summary failed ${res.status}: ${text}`);
  }
}

export async function writeObservation(
  profileId: string,
  content: string,
  source: string,
): Promise<void> {
  const storeId = process.env.MEMORY_STORE_SID;
  const res = await fetch(
    `${MEMORY_BASE}/Stores/${storeId}/Profiles/${profileId}/Observations`,
    {
      method: 'POST',
      headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        observations: [{ content, source, occurredAt: new Date().toISOString() }],
      }),
    },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Write observation failed ${res.status}: ${text}`);
  }
}
