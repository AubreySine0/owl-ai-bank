// ABOUTME: One-time seed script — creates Aubrey's Memory profile with demo traits.
// ABOUTME: Run once before demo: npm run seed

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '../../.env'), override: true });

import { lookupProfileByPhone, createProfile } from './src/memory.js';

const AUBREY_PHONE = process.env.AUBREY_PHONE || process.env.TEST_PHONE_NUMBER;

async function seed() {
  if (!AUBREY_PHONE) {
    console.error('Set AUBREY_PHONE or TEST_PHONE_NUMBER in .env');
    process.exit(1);
  }

  console.log(`Seeding Aubrey profile for ${AUBREY_PHONE}...`);

  const existing = await lookupProfileByPhone(AUBREY_PHONE);
  if (existing) {
    console.log(`✓ Profile already exists: ${existing}`);
    return;
  }

  const profileId = await createProfile(AUBREY_PHONE, {
    givenName: 'Aubrey',
    loanId: 'L-9982',
    loanStatus: 'stalled',
    isOptedIn: 'true',
    outreachStage: 'idle',
  });

  console.log(`✓ Created profile: ${profileId}`);
}

seed().catch((err) => { console.error(err); process.exit(1); });
