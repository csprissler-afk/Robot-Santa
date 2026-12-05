# Owner provider preview — 2 December 2026

The next implementation order is live video/voice, payments/email, Cloudflare staging and draft launch policies, then full experience and safety acceptance. The local provider studio supports the owner's visual/audio experiments before the moderation service is implemented. It does not approve media for the commercial app, change production moderation, email anyone, or take payments.

## Run the preview

From the project folder:

```powershell
npm run preview:providers
```

Open `http://127.0.0.1:8789` on this computer. Use that exact address, not `localhost`. The server binds to the loopback interface and rejects other Host headers and cross-origin mutations. Opening the page does not call a provider. Each Generate action requires its own charge acknowledgment. The page clearly labels outputs as unreviewed adult previews.

The page has three actions:

- Generate a short ElevenLabs voice sample using the existing Santa voice ID and selected voice model.
- Optionally generate a workshop still with the configured image provider.
- Upload a PNG/JPEG/WebP workshop still, or choose a generated still, and submit a five-second landscape Runway Gen-4 Turbo video. Uploading a still avoids needing image-generation credentials for the first video test.

The default local limit is ten submissions, including failed and uncertain ones. `STUDIO_MAX_RUNS` can be set to 1–100 after reviewing spending. It counts submissions, not currency. The studio does not infer invoice costs or buy credits automatically.

## Add credentials without sharing them in chat

Use the existing provider accounts where possible. For Runway, use an API project key from its developer portal. For ElevenLabs, confirm the account can use voice `fnYMz3F5gMEDGMWcH1ex` and the intended commercial licence. A Lovable connector does not supply a portable key to this local app.

These commands prompt for secrets using masked input and save only to ignored `.dev.vars`:

```powershell
powershell -File .\scripts\configure-keys.ps1 -Service voice
powershell -File .\scripts\configure-keys.ps1 -Service video
```

Restart `npm run preview:providers` after changing keys. Keep the key-entry terminal local; do not paste secret values in chat or commit `.dev.vars`. The optional `ELEVENLABS_VOICE_ID` and `ELEVENLABS_MODEL` values can be set in that file; the defaults are the existing Santa voice and `eleven_v3`.

Other supported setup groups are `image`, `conversation`, `payments` and `email`. The payment group accepts only Stripe `sk_test_` or `rk_test_` keys. Provider receipt/webhook secrets are separate credentials and come from the corresponding endpoint configuration.

```powershell
npm run setup:check
```

This reports missing setting names without showing secret values, making purchases or claiming account access is verified. `/api/admin/readiness` provides the corresponding authenticated report on staging, including actual binding presence.

## Resume and inspect

Results and reports live in ignored `.local/provider-studio/<run-id>/`. Runway task IDs are persisted before polling. “Check existing task” retrieves the same task; it never submits a replacement. A page/server restart does not remove these reports. Voice and image requests have one submission per run ID as well.

A lost submission response is marked uncertain. A process interrupted while submitting may remain labelled as an unknown submission outcome. Inspect provider task history/billing before generating again. If polling fails, retry checking the same saved task. No report claims an actual cost until invoices are reconciled. The production image/video moderation adapter still fails closed; this local studio does not call or bypass that adapter for customer sessions.

## Payments, email and policies

The existing Stripe Checkout/credit/webhook integration remains in place. Live restricted keys (`rk_live_`) now receive the same launch protection as unrestricted live keys. Use the sandbox before enabling customer payments.

Configure Resend to deliver `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`, `email.failed` and `email.suppressed` events to `/api/resend/webhook`. Store its signing secret as `RESEND_WEBHOOK_SECRET`. The API verifies Svix signatures over the raw body, rejects stale/invalid signatures, and stores delivery metadata idempotently. No recipient address, subject or message content is stored in the event ledger. Email provider IDs link sends with events; the admin dashboard shows event counts. These are event counts, not a claim that every recipient received a message. Provider acceptance alone is not inbox delivery.

Apply migration `0004_email_delivery.sql` before deploying this API version. Inbox delivery, recovery mail and bounce handling still need live sandbox acceptance with configured accounts.

The app now includes `/privacy`, `/terms`, `/refunds` and `/contact`, linked from checkout and the footer. They are labelled drafts for private testing. Set `BUSINESS_NAME` and `SUPPORT_EMAIL` once chosen. Final business details, retention, refund rules, provider disclosures and consent review remain owner decisions; the current pages are not final legal approval.

## Prepare Cloudflare staging

Copy `staging.example.json` to ignored `.local/staging.json` and fill in **existing, approved** account, zone, hostname, D1, R2 and queue identifiers:

```powershell
npm run prepare:staging
```

This generates `.local/deployment/api.json` and `frontend.json`, with paths adjusted relative to that directory and all live/launch switches off. It neither provisions resources nor deploys. Protect the hostname with Cloudflare Access, configure its proxied DNS and review the specific `/api/*` route before deployment.

After reviewing the generated configurations, authenticating Wrangler and approving the target resources:

```powershell
npx wrangler d1 migrations apply <database-name> --remote --config .local/deployment/api.json
npx wrangler secret put ADMIN_TOKEN --config .local/deployment/api.json
npx wrangler secret put MEDIA_SIGNING_SECRET --config .local/deployment/api.json
npx wrangler deploy --config .local/deployment/api.json
npm run build
npx wrangler deploy --config .local/deployment/frontend.json
```

Use the same interactive secret command for each required provider key; never put secrets in generated JSON. Select and pin Wrangler during account setup. Generated deployment configs are intentionally local and contain resource identifiers, not credentials. Real resource provisioning and deployment have not been performed in this milestone.

## Checked provider contracts

- [Runway API reference](https://docs.dev.runwayml.com/api/) and [pricing](https://docs.dev.runwayml.com/guides/pricing/): five seconds of Gen-4 Turbo uses 25 credits at the checked rate; 1 credit is US$0.01 before applicable tax. Image and voice costs are separate.
- [ElevenLabs speech API](https://elevenlabs.io/docs/api-reference/text-to-speech/convert) and [voice controls](https://elevenlabs.io/docs/eleven-creative/playground/text-to-speech): v3 uses a stability setting in this adapter; unsupported speed/similarity controls are omitted for that model.
- [Resend webhook verification](https://resend.com/changelog/managing-webhooks-via-api) and [Svix signature protocol](https://docs.svix.com/receiving/verifying-payloads/how-manual).
- [Stripe key modes](https://docs.stripe.com/keys) and [Cloudflare route configuration](https://developers.cloudflare.com/workers/wrangler/configuration/).

Provider contracts were checked on 2 December 2026. Local automated tests intercept HTTP. The owner has since generated ElevenLabs voice and Runway video samples in the local preview; those samples are unreviewed, and provider invoices have not been reconciled. No customer media/email delivery, payment processing, Cloudflare resource purchase or launch is claimed. Full experience and media-safety acceptance are deliberately deferred until staging is configured.
