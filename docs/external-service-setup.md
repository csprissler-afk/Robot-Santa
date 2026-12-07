# Secure setup and deployment checklist

For the current integration order, local video/voice preview, masked credential setup, Resend webhook and generated staging configurations, start with [owner provider preview](owner-provider-preview.md). Full experience and safety acceptance follow the working integrations. The local adult preview does not approve media for customer delivery.

## Existing integrations — reuse first

Inspection confirmed Cloudflare, ElevenLabs, Resend and Stripe are enabled in the Lovable workspace. That is connector availability, not proof that portable provider keys or commercial billing accounts have been exported. Current application code used only `@lovable.dev/ai-gateway` for conversation and ElevenLabs; no prior direct Stripe/Resend/Cloudflare API implementation existed.

Lovable's [external hosting documentation](https://docs.lovable.dev/tips-tricks/external-deployment-hosting) says connections/secrets are not exported and AI/connector calls must be replaced when the backend moves. The installed SDK reads server-side `LOVABLE_API_KEY` and targets `https://ai.gateway.lovable.dev`; copying GitHub source is not authorization for that gateway from an independent Worker. Keep the existing Lovable deployment intact; independent adapters are in `worker/providers.ts`. Reuse each existing provider account where owner access is available. Do not purchase duplicate subscriptions just because a connector was managed by Lovable.

## Credential boundary: stop here until owner authorization

All development so far is mocked. No keys are required to run it. For each live integration below, the owner must sign in to the existing service account and authorize a least-privilege key. Never paste a key into chat, a tracked file, a `VITE_*` variable, or a command argument recorded in shell history. `.env.example` contains placeholders only. Use ignored `.dev.vars` for deliberate local live tests and Cloudflare's encrypted Worker secrets in production.

After the owner has approved staging resources, use interactive secret entry, for example:

```sh
npx wrangler secret put ELEVENLABS_API_KEY --config wrangler.api.jsonc
```

This prompts securely for the value; repeat with the exact variable names below. Do not run provisioning or deployment commands until the owner has approved the relevant resource costs.

| Service | Reuse and secure action | Variables / acceptance |
| --- | --- | --- |
| Cloudflare | Sign in to the existing account (`wrangler login`), inventory Workers/D1/R2/Queues/domain before creating anything. | Set D1 IDs and private R2/Queue names in `wrangler.api.jsonc`; production secrets belong only to the API Worker. |
| ElevenLabs | Use the existing account's Developers/API Keys page. Confirm access and commercial rights to voice `fnYMz3F5gMEDGMWcH1ex`; that voice ID alone grants no licence. | `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL`. Default remains `eleven_v3`, subject to account verification. |
| Stripe | Use the existing Stripe business account, initially sandbox/test mode. Register `/api/stripe/webhook` for Checkout completion, asynchronous success, and `charge.refunded`. | `STRIPE_SECRET_KEY` (test first), `STRIPE_WEBHOOK_SECRET`. Enable Stripe customer payment receipts. Test webhook retries, amount/currency validation and refunds. |
| Resend | Use the existing account. Verify the intended sending domain and required DNS records before sending. | `RESEND_API_KEY`, `EMAIL_FROM`. Confirm delivery, spam placement, bounce handling and access recovery with real inboxes. |
| Conversation AI | Inspect existing direct API accounts first. Select a supported chat-completions-compatible model with appropriate child-data processing terms; Lovable's model slug is not assumed portable. | `AI_API_KEY`, `AI_BASE_URL` (HTTPS, ending `/v1`), `AI_MODEL`. Check response/token caps with the actual model. |
| Image generation | Reuse the chosen AI account if it has a suitable image model. The current adapter expects `/images/generations` returning inline `b64_json`. | `IMAGE_API_KEY`, `IMAGE_BASE_URL`, `IMAGE_MODEL`. Choose `imageSize=1280x720` only if supported; initial compatibility fallback is landscape `1536x1024`. |
| Runway | Not enabled in the supplied workspace. Set up separate **API** billing/key access, after owner approval; a consumer web subscription is not assumed to fund API usage. | `RUNWAY_API_KEY`. Current [API reference](https://docs.dev.runwayml.com/api/) lists `gen4_turbo`; selected default is five seconds at `1280:720`, API version `2024-11-06`. Verify account access and quality before retaining it for launch. |
| Moderation | Choose/review a multimodal service that checks the actual still and full five-second video content. Do not approve media based only on prompt text. | Either **Sightengine** (`MODERATION_PROVIDER=sightengine`, `SIGHTENGINE_API_USER`, `SIGHTENGINE_API_SECRET`; multipart binary upload to `/1.0/check.json` and `/1.0/video/check-sync.json`, checking `nudity-2.1,gore-2.0,offensive-2.0,violence,self-harm` across multiple frames) OR custom (`MODERATION_URL`, `MODERATION_API_KEY`; POSTs `{kind, mimeType, base64, policy:"young-child-safe-v1"}` up to 10 MB and requires `{safe:true, policy:"young-child-safe-v1"}` plus video `coverage`). Missing configuration fails closed and blocks live media delivery. |
| Turnstile | Configure a site for the existing staging/production hostname. | `TURNSTILE_SITE_KEY` (public), `TURNSTILE_SECRET_KEY` (secret). Server validates response and hostname. Add edge rate limiting to checkout, recovery and access paths. |
| SoulX / OpenAvatarChat GPU | Live photoreal Santa video call. Deploy `avatar-service/` to a RunPod (or other NVIDIA, ≥24 GB VRAM) pod after owner approval of GPU cost; see [soulx-openavatar-setup.md](soulx-openavatar-setup.md). | Worker: `AVATAR_SERVICE_URL` (var, HTTPS pod URL), `AVATAR_SERVICE_SECRET` (Wrangler secret, ≥24 random chars). Pod: the same `AVATAR_SERVICE_SECRET`, `SANTA_API_BASE_URL` (this Worker's HTTPS origin), `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, optional `ELEVENLABS_MODEL`, and a TURN relay: Cloudflare Realtime `TURN_KEY_ID` + `TURN_KEY_API_TOKEN` (pod mints short-lived credentials; staging key created 2026-12-07) or static `TURN_SERVER_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`. Readiness shows "SoulX / OpenAvatarChat GPU". |
| Administration | Generate independent cryptographically random secrets. Restrict `/api/admin*` and admin access with Cloudflare Access before production. | `ADMIN_TOKEN`, `MEDIA_SIGNING_SECRET`. Never use local demo defaults outside the local runner. |

Provider sources: [ElevenLabs speech API](https://elevenlabs.io/docs/api-reference/text-to-speech/convert), [Stripe fulfillment](https://docs.stripe.com/checkout/fulfillment), [Resend idempotency](https://resend.com/docs/dashboard/emails/idempotency-keys), [Runway pricing](https://docs.dev.runwayml.com/guides/pricing/). Recheck current terms and model contracts at live setup time.

## Cloudflare deployment method

Retain TanStack Start, React and Vite. The installed Lovable preset already supports Nitro's `cloudflare-module` target; its production output was successfully built. This avoids a framework migration or duplicate Vite plugins. Cloudflare also documents [TanStack Start on Workers](https://developers.cloudflare.com/workers/framework-guides/web-apps/tanstack-start/). A static-only Pages upload would not run these SSR/server functions.

Use two Workers under one staging domain:

1. Frontend SSR Worker: build with `npm run build`; deploy using `wrangler.frontend.jsonc`. Add the approved custom-domain route there.
2. API Worker: `worker/index.ts`, configured by `wrangler.api.jsonc`; give it the more specific route `your-staging-domain/api/*` in the same zone. Bind D1, private R2, the job queue and dead-letter queue. Add the one-minute cron.
3. Set `APP_ORIGIN` to the exact HTTPS origin, without trailing slash. Both Workers must resolve through that origin; do not add permissive CORS.
4. Keep `APP_MODE=mock`, `PAYMENTS_ENABLED=false`, `LAUNCH_APPROVED=false`, `LIVE_TESTING=false` initially. Use `ALLOW_MOCK=true` only on staging (`npm run prepare:staging`; use `npm run prepare:staging -- --mode live-testing` for sandbox phase 2). Protect the entire staging hostname with Cloudflare Access and exclude it from indexing (`robots.txt`, root `noindex` meta, `X-Robots-Tag`). Add narrow Access bypass policies ONLY for `/api/stripe/webhook`, `/api/resend/webhook`, `/api/media/*`, `/api/avatar/turn` and `/api/avatar/greeting` (all self-authenticated by Stripe/Svix/HMAC signatures or the `AVATAR_SERVICE_SECRET` bearer; `/api/media/*` bypass is required so Runway can fetch signed `promptImage` stills and parents can open email links; the `/api/avatar/*` bypass is required so the GPU pod can reach the Worker — without it every live Santa turn falls back to a silent caption). Before public launch on `main`, revert pre-launch `public/robots.txt` / root `noindex` meta.
5. Apply D1 migrations locally first, then to approved staging, before deploying the API Worker. Include `0003_maintenance_progress.sql` (recovery progress) and `0004_email_delivery.sql` (provider receipts and delivery events). D1 batches and triggers provide atomic issuance/reservation and expense checks; see [D1 batch transaction documentation](https://developers.cloudflare.com/d1/worker-api/d1-database/).

Commands to review and run **after resource approval**:

```sh
npx wrangler d1 migrations apply santa-call-staging --local --config wrangler.api.jsonc
npx wrangler d1 migrations apply santa-call-staging --remote --config wrangler.api.jsonc
npx wrangler deploy --config wrangler.api.jsonc
npm run build
npx wrangler deploy --config wrangler.frontend.jsonc
```

The Wrangler CLI is a setup-time tool and is not installed as a new runtime dependency. Check its current release during setup and pin it in deployment CI before launch. Placeholder resource names deliberately prevent an accidental deployment. Neither generated Nitro files nor Lovable-managed schemas need hand edits.

## Explicit live testing

Only after owner approval for expenditure, store credentials in ignored `.dev.vars` and set `LIVE_TESTING=true`. These scripts are not run by routine tests:

```sh
node --env-file=.dev.vars scripts/live-smoke.mjs --approve-paid-test
node --env-file=.dev.vars scripts/live-smoke.mjs --approve-paid-test --surprise
node --env-file=.dev.vars scripts/generate-fillers.mjs --approve-paid-test
```

The smoke script purchases one image/video sequence, reviews actual outputs, and records timings and the Runway task ID in ignored `.local/live/report.json`. It leaves `actualCostCAD` null for invoice reconciliation. Do not rerun uncertain submissions without inspecting the saved task and billing. The filler script generates greeting, conclusion and 12 reusable lines; review them before uploading privately as `fillers/0.mp3` through `fillers/13.mp3` in R2. No clip upload or live API call has been made in this milestone.

For full sandbox acceptance, set the **staging API** to `APP_MODE=live`, `LIVE_TESTING=true`, and `PAYMENTS_ENABLED=true` with Stripe **test** keys. `LAUNCH_APPROVED` stays false. Live Stripe keys are rejected without the separate launch gate. Use representative gifts, no gift, silence, network interruption, browser closure, credit recovery, moderation rejection, delivery failure and all six family visits. Reconcile invoices using authenticated `POST /api/admin/cost` with `{operationId, actualCents}`. Prices never change automatically.

## Before public launch

- Owner reviews the live SoulX Santa call on real phones/tablets over mobile data (TURN relay), including lip-sync, latency, interruption, mute/typing fallback and the workshop handoff.
- Owner reviews the experience, real microphone interaction, workshop quality, latency, actual cost report and proposed prices.
- Review provider-side retention/training, regional processing, commercial imagery/voice rights and subcontractors. Technical configuration alone is not a privacy/legal approval.
- Review Canadian PIPEDA and relevant provincial requirements, including Québec where applicable; US COPPA and verifiable parental consent; GDPR/UK children's-data rules if serving those regions; consumer/refund/tax and email obligations. [FTC children's privacy guidance](https://www.ftc.gov/business-guidance/privacy-security/childrens-privacy) describes COPPA considerations. Obtain qualified review rather than treating the current checkbox as proof of compliance.
- Approve the provisional 30-day retention policy and publish privacy, terms, refund/recovery and contact notices. Unused credit expiry remains unset.
- Inspect old public repository history for private family data without rewriting Lovable-connected history casually; if needed, plan remediation with the owner.
- Audit Cloudflare security/rate limits, queue crash recovery, D1 backups, R2 lifecycle cleanup, expired email links, email bounces and partial refunds on deployed staging.
- Complete visual/accessibility/device acceptance. Browser UI automation was unavailable here; component tests and HTTP SSR checks are not a substitute for owner visual review.
- Only after explicit owner launch approval configure production secrets, domain routing and `LAUNCH_APPROVED=true`. Do not enable live customer payments merely because test checkout passes.
