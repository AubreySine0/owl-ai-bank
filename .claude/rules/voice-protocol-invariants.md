# Voice & ConversationRelay Protocol Invariants

Rules that have each caused real debugging time loss.

<architectural_invariants>
- **ConversationRelay uses `last`, not `isFinal`** — Protocol sends `{ last: true }`. Checking `isFinal` silently drops all follow-up utterances.
- **Google Neural voices for ConversationRelay** — Error 64101 indicates voice/provider mismatch or unenabled provider (e.g., ElevenLabs). Use `Google.en-US-Neural2-F` as default.
- **Voice Intelligence: `source_sid`, not `media_url`** — Use Recording SID for transcript creation. `media_url` requires auth the Intelligence API can't provide.
- **`VOICE_PUBLIC_DOMAIN` must include protocol** — `asine.ngrok.app` fails validation. Use `https://asine.ngrok.app` (full URL with `https://`).
</architectural_invariants>
