# Existing application assessment

> Historical import assessment. The November 29 commercial changes and current verification are documented in [commercial development](commercial-development.md); the limitations below describe the original baseline.

## Source and preservation

The baseline is [Project Revival Voyage](https://lovable.dev/projects/37e912d4-037c-4cec-9ece-49bf9dd8a98c), Lovable commit `b4062093e75f0d714c80844a3dcb7689b53b3511`, exported on 2026-11-28.

The previous Python/Windows application at GitHub commit `84e5015142d828f47d3d868aa1b62885f4647129` is preserved on `backup/windows-santa-original` and in normal Git history. Commercial work belongs on `development/commercial-santa`.

All 96 Lovable repository files were copied. Its original Santa image was additionally downloaded to `public/__l5e/assets-v1/bec02acd-5c24-4ea3-9822-d0e3aacf3c49/santa.webp`, matching the existing image URL without changing the component. The 354,186-byte image has Git blob SHA `efb4e6d048fabe1a7681013ec794dfc301e67f5c`, also matching the legacy artwork. No application redesign or commercial features are included in this import.

## Current architecture

- React 19, TypeScript, TanStack Start and TanStack Router.
- Tailwind 4 with the original scoped Santa CSS; Radix/shadcn UI components.
- Vite configured through `@lovable.dev/vite-tanstack-config`, with Nitro and a custom SSR error wrapper.
- Home route renders `src/components/SantaCall.tsx`.
- `src/lib/santa/call-controller.ts` controls microphone, speech playback, typed replies, call states, fullscreen, and canvas mouth animation. It keeps the last four exchanges in browser memory and clears them when the call ends. Browser refresh loses the call.
- `santa.functions.ts` defines validated POST server functions for conversation and speech.
- `santa.server.ts` calls the Lovable AI gateway and falls back to `storybook.ts`.
- JSON North Pole notes provide keyword-retrieved story facts. Family notes are currently empty.
- No database, accounts, payment handling, durable sessions, background jobs, generated keepsakes, or administrative dashboard exists.

## Existing integrations and hosted dependencies

| Capability | Current implementation | Migration implication |
| --- | --- | --- |
| Conversation | Lovable AI gateway, imported model ID `openai/gpt-6.1-sol` | Preserve baseline; introduce configurable server provider adapter during expansion. Verify supported models before changing providers. |
| Santa speech | ElevenLabs via Lovable gateway, imported model ID `elevenlabs/eleven_v3`, voice `fnYMz3F5gMEDGMWcH1ex` | Preserve voice behavior; verify commercial licensing and provider access before direct integration. |
| Speech recognition | Browser local English SpeechRecognition, requiring supported desktop Chrome | A configurable server STT path is needed for broader mobile/tablet support. |
| Speech fallback | Local browser speech synthesis with male-voice selection | Reuse as fallback. |
| Asset hosting | Lovable asset descriptor | Original artwork is now included locally at its existing URL. |
| Build/SSR | Lovable Vite preset and Nitro | Verify independently hosted output and bindings before production deployment. |
| Error reporting | Optional Lovable preview reporting hooks | Review/redact reporting before handling children's data. |
| Database | Lovable database status reports disabled; no Supabase SDK/schema integration found | D1 will be new infrastructure, not a migration of existing customer records. |

Lovable gateway credentials are server-side infrastructure dependencies. No secret values were exported. Copying source does not copy hosted secrets or establish GitHub synchronization with the Lovable project.

## Reuse map

Reuse without modification for the baseline: Santa artwork, layout, CSS, mouth animation, existing UI primitives, North Pole lore, voice selection utilities, storybook fallback, route shell, and existing tests.

Extend carefully: the call controller for an authoritative time budget, resumable state and interruptions; server functions for authorization, rate/cost limits and provider adapters; the Santa prompt for the complete child-safety and personalization rules.

Add: parent setup/consent, Stripe checkout/webhooks, D1 session records, R2 private keepsakes, asynchronous image/video/review/email jobs, workshop reveal, recovery/deletion flows and administration.

## Current limitations

The imported app is a working prototype baseline, not the specified commercial release. Calls are not payment-gated and have no server-enforced three-minute allowance. Model and voice choices are hardcoded. Voice requires a supported browser or typed input. The controller suppresses TypeScript checking. There is no generated-media review or spending ledger. Live provider behavior, licensing and operating costs have not been measured in this import.

Do not expose the existing unrestricted server functions as a paid production service before authorization and budget enforcement are implemented.

## Cloudflare plan

Retain the existing React experience. First validate the existing preset's Cloudflare-targeted SSR build. The required Pages frontend plus Workers API split needs an explicit routing/server-function design; copying static assets alone is insufficient because TanStack Start server functions require a server runtime.

Add D1 migrations for separate payment, conversation, media and delivery state; private R2 bindings; Workflows/Queues; server-only provider secrets; retention jobs; and deployment configuration on the development branch. Preserve a working baseline at each milestone.

See [the implementation plan](implementation-plan.md).

