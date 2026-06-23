// ABOUTME: Adds SMS and VOICE capture rules to the Conversation Orchestrator config.
// ABOUTME: Run once: npm run capture-rules

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '../../../.env'), override: true });

const CONVERSATIONS_BASE = 'https://conversations.twilio.com/v2';

function authHeader(): string {
  const sid = process.env.TWILIO_ACCOUNT_SID || '';
  const token = process.env.TWILIO_AUTH_TOKEN || '';
  return `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
}

async function addCaptureRules() {
  const configId = process.env.ORCHESTRATOR_CONFIG_SID;
  const phone = process.env.TWILIO_PHONE_NUMBER;
  if (!configId || !phone) throw new Error('ORCHESTRATOR_CONFIG_SID and TWILIO_PHONE_NUMBER required');

  // PUT replaces the entire resource — must include all required fields
  const body = {
    displayName: 'my-app-orchestrator',
    description: 'Conversation Orchestrator for my-app',
    conversationGroupingType: 'GROUP_BY_PROFILE',
    memoryStoreId: process.env.MEMORY_STORE_SID,
    channelSettings: {
      SMS: {
        captureRules: [
          { from: phone, to: '*', metadata: {} },
          { from: '*', to: phone, metadata: {} },
        ],
        statusTimeouts: { closed: 15, inactive: 5 },
      },
      VOICE: {
        captureRules: [
          { from: phone, to: '*', metadata: { callType: 'PSTN' } },
          { from: '*', to: phone, metadata: { callType: 'PSTN' } },
        ],
        statusTimeouts: null,
      },
    },
  };

  const res = await fetch(`${CONVERSATIONS_BASE}/ControlPlane/Configurations/${configId}`, {
    method: 'PUT',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`PUT failed ${res.status}: ${text}`);
  }

  const updated = await res.json() as { channelSettings?: Record<string, unknown> };
  console.log('✓ Capture rules added to Orchestrator');
  console.log('  SMS rules:', JSON.stringify(updated.channelSettings?.SMS));
  console.log('  VOICE rules:', JSON.stringify(updated.channelSettings?.VOICE));
}

addCaptureRules().catch((err) => { console.error(err); process.exit(1); });
