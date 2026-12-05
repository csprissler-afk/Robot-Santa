# Santa Call commercial roadmap

Status: **local provider-preview milestone; not launch-ready**. Branch: `development/commercial-experience`. Owner-run ElevenLabs and Runway sample generations are present in the ignored local provider studio. Live customer payments, Cloudflare staging, and customer media/email delivery are not enabled.

Owner's starting experience decisions are recorded in [experience decisions](docs/experience-decisions.md): gift-led giant fantasy scenes, a fresh workshop variation per visit, a parent email summary, optional audio retention (off by default), and a visibly labeled test failsafe clip. The audio-retention lifecycle and human acceptance of the temporary failsafe remain outstanding.

Owner-directed order (2 December): implement video/voice, payments/email, Cloudflare staging and draft policies first; conduct full experience and safety acceptance last. A local adult-only provider studio is available before the production moderation implementation. See [owner provider preview](docs/owner-provider-preview.md).

## Phase 1 — Existing application assessment

- [x] Inspect TanStack Start/React/Vite architecture and existing tests.
- [x] Confirm Lovable latest commit remains `b4062093e75f0d714c80844a3dcb7689b53b3511`.
- [x] Compare application files with GitHub import `7bcb95f…`; create development branch in `csprissler-afk/Robot-Santa` without history rewrites.
- [x] Verify enabled Cloudflare, ElevenLabs, Resend and Stripe connectors; identify actual gateway calls versus absent integrations.
- [x] Preserve Santa artwork, mouth animation, captions, fullscreen, microphone, typed input, voice selection, North Pole notes and fallback.
- [x] Exclude private family-note imports from app bundles; current notes file is empty.
- [ ] Owner reviews historical public Windows commits for private information. No published history was rewritten.

## Phase 2 — Conversation improvements

- [x] Client/server three-minute allowance starting at greeting playback, persisted across refresh; natural conclusion at 150 seconds.
- [x] Configurable six-second ready/listening silence detection; slow speech, processing and Santa playback suppress it.
- [x] Varied friendly filler library; no-speech mic restart; one client speech path and server turn lock.
- [x] Session-only parent name, age range, notes and overriding approved gift; English-only support is explicit.
- [x] Simple short-answer gift recognition without a fixed gift catalogue, including "tyrannosaurus"; friendly depictions, parent override and one-gift commitment remain.
- [x] Private R2 cache path and explicitly enabled ElevenLabs filler generation script.
- [x] Local owner voice preview and model-appropriate ElevenLabs v3 settings; owner has generated a local voice sample. Commercial voice rights and final owner review remain pending.
- [ ] Owner microphone acceptance. Do not replace working recognition before reported issues.
- [ ] Live conversation quality, simple gift-answer acceptance and provider prompt-injection testing.
- [ ] Generate and approve licensed ElevenLabs filler clips after expenditure authorization.

## Phase 3 — Workshop

- [x] Provider interfaces, mock image/animation and configurable direct image/Runway adapters.
- [x] Gift media prompts use an exaggerated giant fantasy-scale portrayal and per-visit scene/action variation.
- [x] One immutable media sequence, parent-approved choice, no-gift delayed job at 90 seconds, wrapped-present fallback.
- [x] D1 job/outbox state, Queue consumer/cron recovery, bounded polling retries and no blind duplicate submissions.
- [x] Private storage, expiring signed links and fail-closed image/video moderation contract.
- [x] Video-first presentation, still reveal and farewell; clearly labeled mock animation.
- [x] Known terminal Runway task failure uses a generic, prominently labeled test failsafe clip; email calls it non-personalized. Ambiguous submissions and moderation failures still fail closed.
- [x] Other failed purchased delivery restores credit; failed email preserves delivered keepsake access.
- [x] Local Runway preview accepts uploaded/generated workshop stills, persists task IDs, resumes polling and limits submissions; previews are explicitly unreviewed and never delivered to customers.
- [ ] **Blocked at provider setup:** implement and independently review actual multimodal moderation behind the adapter contract. Missing configuration rejects live media.
- [x] Parent email visit summary without a full transcript; report current raw-audio retention status accurately.
- [ ] Add an unchecked parent audio-retention choice only alongside secure recording storage, expiry, access control and deletion. Current browser speech recognition does not record audio.
- [ ] Owner visually accepts the temporary generic test fallback before staging use; replace it before public launch.
- [ ] **Blocked at credentials/approval:** Runway/image quality, exact model compatibility, 16:9 support, measured latency and failures on staging.

## Phase 4 — Commercial functionality

- [x] Parent landing page, exact gift-expectations warning, acknowledgment and processing consent.
- [x] Server-configurable C$3.49 single / C$11.99 six-pack, approximately 43% family savings.
- [x] Stripe Checkout adapter, signed/timestamped webhooks, amount/currency validation and idempotent credits.
- [x] Atomic reserve/restore/consume; serialized family use; secure purchase recovery, HttpOnly cookies and remaining-credit UI.
- [x] Refresh recovery without resetting allowance; media continues after browser closure.
- [x] Stable idempotent Resend delivery, expiring image/video links, wrapped-surprise wording and optional nickname.
- [x] Parent email includes a short visit summary, selected gift and accurate notice that this testing version does not retain audio.
- [x] Stripe refund event ledger and credit freeze; no automatic monetary refunds.
- [ ] Stripe sandbox, receipts, actual inbox delivery, bounce monitoring and domain verification.
- [x] Signed, idempotent Resend delivery/bounce event ingestion and admin event counts; deployment and actual event acceptance remain pending.
- [x] Draft privacy, terms, recovery/refund and contact pages linked from checkout and footer.
- [ ] Partial-refund policy, published privacy/terms/refund/contact notices, qualified consent review.

## Phase 5 — Infrastructure and operations

- [x] Independent Workers configuration retaining TanStack Start and existing Nitro build preset.
- [x] D1 migrations, private R2, Queues, cron, same-origin guards, Turnstile verification and app rate limits.
- [x] Server-only adapters, disabled legacy unmetered endpoints, secret placeholders and setup checklist.
- [x] Masked local credential setup, configuration-readiness reports, and staging config preparation from existing Cloudflare resource identifiers.
- [x] Secured admin metrics, model/timing/price/spending/retention controls, maintenance and emergency generation stop.
- [x] Estimated cost reservations, optional invoice reconciliation, mean/p95 and contribution calculations.
- [x] Parent deletion, in-flight write suppression and provisional 30-day cleanup. Credit expiry remains off.
- [ ] **Blocked at owner-approved resources:** actual D1/R2/Queue bindings, same-domain routes, staging deployment, Cloudflare Access and edge limits.
- [x] Durable, bounded cron scans rotate through session/job/mail/deletion backlogs; per-item failures do not stop unrelated recovery or cleanup. Tested with 105 visits and interrupted queue publication.
- [x] Deletion revokes access before storage cleanup, retries interrupted cleanup, and suppresses late video state changes and deleted-visit queue messages.
- [ ] Deployed crash/retry/concurrency acceptance, recovery throughput and backups.
- [ ] Approve retention; review provider retention/training, commercial rights and regional privacy obligations.

## Phase 6 — Validation and launch

- [x] Original 15 tests preserved; mocks cover timing, silence, mic events, speech exclusion, gifts, credit races, webhook replay, recovery, media/email errors, unsafe output, private access, deletion races and expense caps.
- [x] TypeScript check and Cloudflare production build pass. Built local SSR preview responds HTTP 200.
- [x] Five-second mock presentation and video/image/farewell ordering tested with React/fake timers.
- [x] Explicit opt-in live smoke/filler scripts prepared; routine tests never invoke paid APIs.
- [x] Estimated pricing report and setup/deployment instructions provided.
- [ ] Browser visual/device/accessibility acceptance (automation unavailable here).
- [ ] Vite HMR SSR issue in restricted Windows (`module is not defined`); verified build preview is the workaround.
- [ ] **Blocked at secure credentials and spending approval:** actual provider sample runs, measured cost/latency, sandbox payment and six-visit redemption on staging.
- [ ] Final pricing recommendation from reconciled invoices, including failure/retry/infrastructure expenses.
- [ ] Owner approves completed experience and launch before live customer payments.

Details: [development notes](docs/commercial-development.md), [service/deployment checklist](docs/external-service-setup.md), [cost report](docs/cost-report.md).
