# Environment & Auth Invariants

Rules that have each caused real debugging time loss.

<architectural_invariants>
- **dotenv default mode doesn't override shell vars** — `require('dotenv').config()` skips vars already in `process.env`. All dotenv calls use `{ override: true }` so `.env` always wins.
- **`source .env` doesn't undo commented-out vars** — Shell retains values after commenting out lines. Must explicitly `unset` each variable before re-sourcing.
- **SDK auto-reads `TWILIO_REGION`/`TWILIO_EDGE` from env** — Setting these in `.env` silently routes all API calls to regional endpoints. US1 auth tokens fail with 401 on regional endpoints. Comment out when not actively testing regions.
- **`TWILIO_API_KEY`/`TWILIO_API_SECRET` required for TAC** — TAC.create() reads these from env in addition to `TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN`. All four must be set.
- **ngrok VPN conflict** — Corporate VPN SSL inspection can break ngrok's TLS handshake. If ngrok reports cert errors, disconnect VPN before running the demo.
</architectural_invariants>
