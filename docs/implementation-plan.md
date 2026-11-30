# Commercial Santa implementation plan

> Original plan retained for provenance. See the root [roadmap](../roadmap.md) for completed work, current integration boundaries and remaining launch requirements.

This plan expands the imported Lovable application. It does not replace its Santa character, artwork, layout or animations. The import is a separate preservation milestone; the following work is not yet implemented.

## Milestone 0 — Verified baseline

Import the exact Lovable snapshot and original binary assets. Preserve the old Windows version on a backup branch. Run existing mocked tests and the production build. Document hosted dependencies and import provenance. Keep `main` as the restored Lovable baseline and implement expansion on `development/commercial-santa`.

## Milestone 1 — Session and provider foundations

Introduce server-side provider interfaces and centralized configuration while retaining existing fallback behavior. Define independent payment, conversation, image, video and email state. Add D1 migrations, expiring access tokens, idempotency records, and atomic per-session/daily spending reservations. Provide explicitly enabled mock providers. Enforce paid authorization before provider calls.

Keep accounting records separate from child information. Establish retention/deletion behavior before storing personal information.

## Milestone 2 — Conversation expansion

Keep the Santa scene and animation. Add parent-approved personalization, a dedicated version-controlled Santa system prompt, configurable ElevenLabs voice and conversation model, and a configurable STT adapter.

Enforce an authoritative 180-second interactive limit that survives refresh and disconnection. Begin closing at approximately 150 seconds without showing the child a countdown. Add interruption handling and structured gift extraction. Parent-approved gift selection always wins; ambiguous or unsafe requests receive a child-friendly interpretation or general workshop scene.

## Milestone 3 — Private asynchronous keepsakes

Use structured sanitized gift data, never a raw transcript, to generate one workshop image and one five-second Runway image-to-video keepsake. Run media review before showing or emailing either asset. Use bounded retries, timeouts, provider job IDs and duplicate prevention.

Store media in private R2. Add a pre-generated waiting animation and clearly labeled fallback. Reveal video before the still image; unfinished jobs continue independently of the conversation. Enforce maximum generation cost before each provider request.

## Milestone 4 — Parent purchase and delivery

Extend the visual language into a responsive landing page and optional parent setup. Default to parent-approved gifts. Display the supplied gift-expectation warning and require acknowledgment plus parental processing consent before checkout.

Integrate one-time Stripe Checkout, verified webhooks, duplicate-event handling, checkout email capture and server-side paid-session authorization. Generate parent-specified gifts after verified payment. Deliver one keepsake email when media is ready with expiring private links. Add parent recovery, deletion and refund/replacement flows with an explicit business policy.

## Milestone 5 — Cloudflare deployment and operations

Validate a Pages frontend and Workers backend arrangement while preserving TanStack routing and the conversation UI. Add deployment config, D1 migrations, private R2, Queues/Workflows, retention schedules and server secrets.

Build secured administration for operational totals and configuration, including maintenance and emergency generation shutdown. Track estimated versus actual cost, latency, failure rates, refunds and replacements without exposing child details unnecessarily.

## Milestone 6 — Release validation

Use mocked providers for the full specified gift and failure matrix, including unusual interests, conflicting wishes, parent overrides, denied microphone permissions, silent children, interruptions, time limits, refresh/disconnection, webhook replay, unsafe media, unauthorized downloads, duplicate jobs and usage-limit bypass attempts.

Add explicit opt-in live testing. Measure image/video quality, voice latency, and actual per-session expenditure against the CAD 1.50 target. Do not report an unmeasured estimate as actual cost.

Document local development, deployment, configuration, administration and launch gaps. Obtain review of provider retention/commercial terms, voice licensing, parental consent, Canadian privacy requirements, COPPA/GDPR applicability and refund obligations before launch. Technical controls alone do not establish legal compliance.

## Acceptance gates

Each milestone must keep the restored Santa experience working, add relevant automated tests, keep secrets out of source and browser bundles, and update deployment/operations documentation. Production payments and live generation remain disabled until authorization, privacy, safety, cost and recovery controls have been verified.

