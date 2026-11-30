# Lovable import validation

> Historical baseline validation. Native Vite configuration loading now allows tests and the Cloudflare production build to pass; current evidence is in [commercial development](commercial-development.md).

## Verified

- All 95 text files were read from Lovable commit `b4062093e75f0d714c80844a3dcb7689b53b3511` and copied without content changes.
- Original favicon retrieved as a 20,373-byte ICO file.
- Original Santa WebP retrieved as a 354,186-byte image. Its Git blob SHA matches the legacy original artwork.
- The GitHub import tree contains 97 files: the 96 original repository files plus the materialized Santa asset.
- Every imported local file matches its GitHub Git blob SHA; zero mismatches.
- No suspected credential literals found in the source export scan. Hosted secrets were not copied.
- Lovable database status is disabled.
- Dependency installation completed with scripts disabled and without changing the original lockfile.
- `node node_modules/typescript/bin/tsc --noEmit` passed.

## Checks that could not complete

`npm test` and `npm run build` both failed during Vite configuration loading in the restricted Windows execution environment with `spawn EPERM`. The build also reported a native Tailwind dependency being treated as UTF-8 during that failed bundling path. Retrying with the supported runner config loader failed with `ReferenceError: require is not defined`.

These failures occurred before application tests/build completion. They are not recorded as passing tests, and the imported application source was not altered to work around this environment. Re-run the existing 15 tests and production build in a supported development or CI environment before deployment.

No live AI, ElevenLabs, payment, email or generated-media requests were made. This import did not deploy or change the running Lovable project.

## Working locally

The original README and package scripts are retained. Install Node.js and dependencies, then run:

```sh
npm install
npm test
npm run build
npm run dev
```

The original `bun.lock` is retained for environments using Bun. The package scripts depend on the Lovable Vite preset. Live AI/ElevenLabs use the existing server-side Lovable gateway configuration; copying this repository does not provision those credentials. Without provider access, the original storybook and browser-voice fallbacks apply.

The current browser microphone path needs local SpeechRecognition support; typed input remains available. Mobile STT, Cloudflare production configuration and commercial controls are future milestones in [the implementation plan](implementation-plan.md).

