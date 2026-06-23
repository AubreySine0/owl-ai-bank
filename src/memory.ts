// ABOUTME: Twilio Conversation Memory API helpers — profile lookup, recall, trait updates.
// ABOUTME: Auth uses TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN Basic auth.

const MEMORY_BASE = 'https://memory.twilio.com/v1';

// All Owl AI Bank traits live in this registered group
const TRAIT_GROUP = 'LoanOutreach';

function authHeader(): string {
  const sid = process.env.TWILIO_ACCOUNT_SID || '';
  const token = process.env.TWILIO_AUTH_TOKEN || '';
  return `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
}

export interface MemoryProfile {
  profileId: string;
  traits: Record<string, unknown>;
  observations: string[];
  summaries: string[];
}

export async function lookupProfileByPhone(phone: string): Promise<string | null> {
  const storeId = process.env.MEMORY_STORE_SID;
  const res = await fetch(`${MEMORY_BASE}/Stores/${storeId}/Profiles/Lookup`, {
    method: 'POST',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ idType: 'phone', value: phone }),
  });
  if (!res.ok) return null;
  const data = await res.json() as { profiles: string[] };
  return data.profiles?.[0] ?? null;
}

export async function recallProfile(profileId: string): Promise<MemoryProfile> {
  const storeId = process.env.MEMORY_STORE_SID;
  const auth = authHeader();
  const empty: MemoryProfile = { profileId, traits: {}, observations: [], summaries: [] };

  const [recallRes, profileRes] = await Promise.all([
    fetch(`${MEMORY_BASE}/Stores/${storeId}/Profiles/${profileId}/Recall`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ observationsLimit: 20, summariesLimit: 5 }),
    }),
    fetch(`${MEMORY_BASE}/Stores/${storeId}/Profiles/${profileId}`, {
      headers: { Authorization: auth },
    }),
  ]);

  if (!recallRes.ok) return empty;
  const recall = await recallRes.json() as {
    observations?: Array<{ content: string }>;
    summaries?: Array<{ content: string }>;
  };

  // Traits come back nested under group name — flatten for convenience
  const profileData = profileRes.ok
    ? await profileRes.json() as { traits?: Record<string, Record<string, unknown>> }
    : { traits: {} };
  const flatTraits: Record<string, unknown> = {};
  for (const group of Object.values(profileData.traits || {})) {
    Object.assign(flatTraits, group);
  }

  return {
    profileId,
    traits: flatTraits,
    observations: recall.observations?.map((o) => o.content) || [],
    summaries: recall.summaries?.map((s) => s.content) || [],
  };
}

export async function updateTrait(profileId: string, key: string, value: string): Promise<void> {
  const storeId = process.env.MEMORY_STORE_SID;
  // Traits must be nested under the registered group name
  await fetch(`${MEMORY_BASE}/Stores/${storeId}/Profiles/${profileId}`, {
    method: 'PATCH',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ traits: { [TRAIT_GROUP]: { [key]: value } } }),
  });
}

export async function createProfile(phone: string, traits: Record<string, string>): Promise<string> {
  const storeId = process.env.MEMORY_STORE_SID;
  // phone trait has idTypePromotion=phone — identity resolution is automatic
  const res = await fetch(`${MEMORY_BASE}/Stores/${storeId}/Profiles`, {
    method: 'POST',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      traits: { [TRAIT_GROUP]: { phone, ...traits } },
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Profile creation failed ${res.status}: ${body}`);
  }
  const data = await res.json() as { id?: string };

  // Profile creation is async — poll by phone lookup if no ID returned immediately
  if (data.id) return data.id;

  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const found = await lookupProfileByPhone(phone);
    if (found) return found;
  }

  throw new Error('Profile creation timed out — profile did not become findable within 20s');
}
