# Commercial Santa development milestone — 29 November 2026

This extends the existing TanStack Start app; it is a functional mocked integration milestone, not approval to launch. No live payments, paid generations, new accounts, or cloud resources were activated.

## Repository and preservation

The connected repository is `csprissler-afk/Robot-Santa`. The development branch is `development/commercial-experience`, branched from the existing import commit `7bcb95fd71743b07ce4bc60033068f70bf2809c0`. Lovable reported `b4062093e75f0d714c80844a3dcb7689b53b3511` as its latest source commit on inspection. All local application source files matched the GitHub baseline by Git blob hash before modification; three assessment documents had local differences and were preserved.

The supplied workspace has no `.git` metadata and outbound shell Git access is blocked. Branch and commit operations use the connected GitHub service against the existing repository. No replacement repository or rewritten history is involved. The legacy Windows backup branch and published Lovable app are untouched.

Santa's portrait, canvas mouth animation, local speech recognition, captions, fullscreen, typed replies, voice selection, North Pole notes and storybook remain. Recognition changes are limited to event-driven readiness/silence handling and automatic restart after no-speech. Real microphone acceptance is left to the owner. The empty `family-notes.json` is no longer imported, so future private edits there cannot enter either app bundle. Historical public commits have not been rewritten or certified free of private data; review the old Windows history separately before wider promotion.

## Local run

Use Node 22.18+ (tested here with 25.6.1). Dependencies are unchanged; retain the original Bun lockfile. Install with `npm install` if needed. The local API is always mock-only, uses SQLite under ignored `.local/`, and never calls providers.

```sh
npm run typecheck
npm test
npm run build
```

In two terminals:

```sh
npm run dev:api
```

```sh
npm run preview:local
```

Open `http://localhost:8080`. Checkout uses fake credits, the workshop uses a clearly labeled five-second animation and static illustration, and email is marked demo without sending. The local admin token is `local-demo-admin`, only in the local mock runner. Production requires a new randomly generated Cloudflare secret; there is no default production admin token.

`npm run dev -- --port 8080` remains available for Vite HMR. This restricted Windows environment starts that server but its SSR module runner reports `module is not defined`. The production build plus `preview:local` is verified to serve HTTP 200 and the landing page and is the supported workaround here. Native Vite config loading fixes the initial sandbox spawn failure for tests and builds. Do not interpret the HMR issue as a failed production build. No real microphone or browser visual approval has been claimed: browser automation was unavailable in this session.

## Architecture

`CommercialSanta.tsx` adds the parent flow around `SantaCall.tsx`. `/api/*` is served by `worker/index.ts`, independently of the existing SSR Worker. The API Worker has D1, private R2, a Queue consumer and a minute cron. Frontend and API use the same origin, so the parent cookie is HttpOnly/SameSite and API mutations validate Origin. Legacy unmetered Lovable server functions are disabled by default.

Migrations in `migrations/` create independent D1 data, not Lovable Supabase/Drizzle schemas. SQLite triggers issue one/six credits and atomically reserve/settle a credit. Unique checkout/order identifiers prevent duplicate issuance, and a partial unique index permits one active visit per purchase. This deliberately serializes family visits; simultaneous different-child calls on one purchase are not supported. Separate completed visits can use all six credits.

The client starts its timer on actual greeting playback (or caption presentation when no voice exists). A one-time server start timestamp governs all later turns. Refresh resumes that timestamp: disconnected wall time counts toward the allowance. No child-facing countdown is displayed. At 150 seconds answers conclude; at 180 seconds the client stops speech and server rejects further turns. Media and waiting are outside the allowance. Notes remain temporary; only the last generated response is retained briefly for speech authorization, never a full transcript or raw audio.

The server accepts a short answer to Santa's gift question, including unfamiliar subjects such as "tyrannosaurus" or "moon buggy", without requiring a fixed gift catalogue or a separate AI classification call. It keeps a bounded gift phrase, strips request wording and following sentences, and rejects obvious personal details, instructions and ambiguous alternatives. Existing subject mappings customize friendly depictions; they do not limit the accepted gifts. Actual generated media still requires moderation. Parent gift wins; multiple wishes prompt a choice, and a short answer to that question is accepted. Santa receives the committed gift on the same turn. Media choice is immutable once the durable job is inserted. A delayed queue message starts the wrapped-surprise no-gift path at 90 seconds even without the browser; cron repairs missed queue delivery. Live short-answer acceptance remains part of staging testing, not a requirement to build a complex gift classifier.

Jobs move through image submission, image moderation, video submission, persisted Runway task polling, video moderation, ready, and email. Queue deliveries claim work using conditional D1 updates. Provider submission with an uncertain outcome is not blindly retried: credit is restored and a parent can recover. Safe polling retries are bounded. Moderation fails closed. Media is not returned unless its review passed. R2 is private; signed per-file URLs expire. Deletion marks the visit before removing assets and suppresses late job writes.

The child sees conversation → waiting/transition → video → image → farewell. A failed paid delivery restores its reserved credit. Email failure alone does not refund a successfully generated keepsake; the parent can still access it, and delivery retries are bounded. Stable email bodies and idempotency keys prevent duplicate sending within Resend's 24-hour window. Later uncertain deliveries move to manual review instead of risking a duplicate.

## Operational limits

- Mock bytes and animation are test fixtures, not personalized generated media. No fake MP4 is played or promised as a keepsake.
- Production moderation must be supplied and reviewed; the adapter contract is documented in the setup checklist. It currently refuses all live media without that service.
- Audio filler caching and an explicit paid pre-generation script exist; actual licensed ElevenLabs clips still need owner-approved creation and review.
- Costs reserve configured conservative CAD estimates, store returned usage, and support invoice reconciliation. They are not measured invoice charges until reconciled. Limits prevent new authorizations beyond the configured estimate; conservative rate configuration is a launch requirement.
- Stripe receipt settings, tax handling, commercial/refund terms, partial-refund policy, email delivery/bounce monitoring, Cloudflare abuse rules, data retention approval and legal review remain launch gates.
- No credit expiry is enforced. The schema and nullable setting support a future policy, but admin rejects a non-null setting until an owner-approved policy is implemented.
- Parent recovery can produce links for multiple purchases. Links are single-use for 15 minutes; the resulting browser cookie lasts seven days. No account/password is created.
- Full/partial Stripe refund notifications freeze unused credits on the affected purchase. Partial refunds require operator review before remaining access is restored. No automatic monetary refunds are initiated by this application.

See [setup and deployment](external-service-setup.md), [cost report](cost-report.md), and the root roadmap for the remaining work.

## Background recovery update — 30 November 2026

Migration `0003_maintenance_progress.sql` adds persistent recovery cursors and supporting indexes to the independent D1 database. Apply all migrations before running the updated API Worker; the local SQLite runner applies them automatically. No existing migration or Lovable-managed schema was changed.

Cron processes up to 100 sessions, 100 due media jobs, 50 purchase emails and 100 deletions per pass. Each lane advances by ID and wraps independently. Progress survives Worker restarts; unfinished records on the first page cannot permanently exclude later visits. Progress is saved before processing, so interrupted work is revisited on a later rotation. An individual failure does not prevent other lanes or records from running; cron reports a sanitized failure count afterward. Active job leases and future email retry times are respected. Exhausted purchase emails move to operator review.

Deletion now marks the visit inaccessible and scrubs child details before contacting R2. If storage cleanup fails, the failed job retains its storage references for cron to retry. Completed credits stay consumed; incomplete visits restore their credit. Late video submissions cannot revive the failed job, late video output is removed, and delayed queue messages for deleted visits finish without provider calls. Already submitted provider requests or emails cannot be recalled.

Regression coverage includes 105-visit backlogs, cursor wrap and restart, a queue outage while email and deletion continue, due-time filtering, exhausted email retries, interrupted R2 deletion, and deletion during video submission/polling. These local SQLite and mock-provider checks do not substitute for deployed D1/Queue/R2 acceptance or measured recovery throughput.
