# Santa experience decisions

Owner direction for the next implementation pass. These are product requirements for testing, not final legal wording or launch approval.

## Child visit

- Santa greets the child, has a short conversation, and notices a plainly stated Christmas wish. Gift recognition should stay simple and accept ordinary answers such as “a tyrannosaurus.”
- The selected gift guides both generated keepsakes. For a requested gift, portray a playful, exaggerated fantasy version at enormous scale (for example, a teddy bear the size of a house), clearly imaginary and toy-like. This is a starting prompt for owner testing and can change after review.
- Always create both a short workshop video and a final still image. A new visit should receive a fresh scene and action variation, even when the gift is the same.
- If no gift was named, show a general workshop scene and a wrapped present with its contents hidden in the final image.
- Friendly North Pole elves are welcome, including small or youthful-looking fantasy elves when clearly depicted as elves. Do not depict human children.
- If Runway reports a terminal task failure, use a generic backup clip with a prominent “TEST FAILSAFE VIDEO” label. `public/test-failsafe.mp4` now supplies a five-second generic wrapped-present clip; the visit email identifies it as non-personalized. A Runway preview for a blue tyrannosaurus contains friendly elves and may be suitable for that wish, but it is not a generic fallback for every gift. Human acceptance of the temporary clip is still pending.

## Parent setup and email

- At the start of each child setup, offer a separate, unchecked opt-in for retaining conversation audio. Without opt-in, do not retain audio and tell the parent that clearly.
- The current app does not record microphone audio; recognition stays in the browser. Do not imply that opt-in retention is available until recording, secure storage, retention expiry, deletion, access controls, provider handling and the parent-facing explanation are implemented together.
- Email the parent a short visit summary, not a transcript, plus the gift choice, video and image links, expiration and the standard testing-stage retention/deletion placeholder. State whether audio was retained for that visit. The current email now includes a summary and accurately says that no audio was recorded or retained.
- Use a standard placeholder for consent, retention and deletion during owner testing. Replace it with reviewed product-specific language after the experience and data flows are settled.

## Work still required

1. Implement parent audio-retention choice and its end-to-end data lifecycle; keep raw audio off by default.
2. Keep the summary limited to the broad visit and selected gift; no full transcript is stored or emailed.
3. Owner visually accepts the visibly labeled test failsafe clip and its terminal-Runway-failure behavior.
4. Exercise distinct workshop scenes, giant fantasy gifts, surprise gifts, provider failures and parent email on staging.
5. Complete actual media moderation, then update the temporary consent/privacy/retention/deletion copy after the full behavior is verified; obtain qualified review before launch.
