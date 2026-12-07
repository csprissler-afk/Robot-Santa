<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `add_connector` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.
<!-- LOVABLE:END -->

## Project rules
- Santa replies come from `src/lib/santa/santa.server.ts` via the Lovable AI Gateway, falling back to the rule-based storybook in `storybook.ts`; why: the original local Ollama model can't run in a hosted app, and the fallback keeps calls working offline from AI.
- North Pole and family notes live as JSON in `src/lib/santa/`; why: ported from the original app, parents edit facts there.
- Commercial Santa calls (`CommercialSanta.tsx` → `SoulXSantaCall.tsx` + `src/lib/santa/openavatar-client.ts`) stream the child's microphone over WebRTC to the OpenAvatarChat + SoulX-FlashHead GPU service in `avatar-service/` for live speech recognition, ElevenLabs voice and lip-synced video; audio is never recorded or stored; why: owner-approved real-time photoreal Santa (consent `parent-warning-and-processing-v2`). The GPU pod never decides replies: every turn goes through the Worker's `/api/avatar/turn` (guardrails, gift commit, spend caps), and WebRTC signalling only through `/api/sessions/:id/avatar/*`. Turn taking is half-duplex (Silero pauses the mic while Santa speaks); interrupting is the "Stop Santa talking" button, never spoken barge-in. Use `asr/santa_sensevoice`, never upstream `asr/sensevoice` (it writes child audio to `dump_talk_audio.pcm`).
- The legacy browser-only call (`SantaCall.tsx`, `call-controller.ts`, `santa.server.ts`, `storybook.ts`) stays preserved for the offline fallback and tests; why: keeps the original offline-mic behaviour and its regression tests intact.
