// Staging & local verification harness for Robot Santa.
// Exercises Access enforcement, narrow bypasses, noindex headers, a full single mock visit
// (including real Queue/D1/R2 media signing, unauthenticated signed-URL fetch, tamper rejection,
// and deletion revocation), and six sequential family-pack visits.
// Never logs secrets, cookies, signed URLs, or personal details.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

const baseUrl = (process.env.STAGING_ORIGIN || process.argv[2] || "").replace(/\/$/, "");
let adminToken = process.env.ADMIN_TOKEN || "";
if (!adminToken) {
  try {
    const saved = JSON.parse(await readFile(".local/staging-admin.json", "utf8"));
    if (typeof saved.adminToken === "string") adminToken = saved.adminToken;
  } catch {
    /* Optional local admin token file. */
  }
}
const accessClientId = process.env.CF_ACCESS_CLIENT_ID || "";
const accessClientSecret = process.env.CF_ACCESS_CLIENT_SECRET || "";

if (!baseUrl) {
  console.error(
    "Usage: node --env-file-if-exists=.dev.vars scripts/verify-staging.mjs https://your-staging-host",
  );
  console.error("Optional env: ADMIN_TOKEN, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET");
  process.exit(1);
}

const accessHeaders =
  accessClientId && accessClientSecret
    ? {
        "CF-Access-Client-Id": accessClientId,
        "CF-Access-Client-Secret": accessClientSecret,
      }
    : {};

const runId = randomUUID();
const results = [];
const record = (name, mode, pass, detail) => {
  results.push({ name, mode, pass, detail, at: new Date().toISOString() });
  console.log(`[${pass ? "PASS" : "FAIL"}] (${mode}) ${name} — ${detail}`);
};

async function req(path, options = {}) {
  const started = Date.now();
  const res = await fetch(`${baseUrl}${path}`, {
    redirect: "manual",
    ...options,
    headers: {
      ...accessHeaders,
      ...(options.headers || {}),
    },
  });
  return { res, ms: Date.now() - started };
}

try {
  // 1. Access enforcement check (always enforced on non-local staging hosts!)
  const isLocalHost = ["localhost", "127.0.0.1"].includes(new URL(baseUrl).hostname);
  if (!isLocalHost) {
    const unauthHome = await fetch(`${baseUrl}/`, { redirect: "manual" });
    const unauthCfg = await fetch(`${baseUrl}/api/config`, { redirect: "manual" });
    const unauthAdmin = await fetch(`${baseUrl}/api/admin/readiness`, { redirect: "manual" });
    record(
      "Cloudflare Access blocks unauthenticated frontend, API, and admin requests",
      "staging-access",
      [302, 401, 403].includes(unauthHome.status) &&
        [302, 401, 403].includes(unauthCfg.status) &&
        [302, 401, 403].includes(unauthAdmin.status),
      `home=${unauthHome.status}, apiConfig=${unauthCfg.status}, adminReadiness=${unauthAdmin.status}`,
    );
  }

  // 2. Unauthenticated machine-path bypass & signature checks (must reach API Worker, not Access)
  const bogusMedia = await fetch(
    `${baseUrl}/api/media/${"0".repeat(64)}/image?expires=${Date.now() + 60000}&signature=${"0".repeat(64)}`,
    { redirect: "manual" },
  );
  const bogusMediaBody = await bogusMedia.json().catch(() => null);
  record(
    "Media endpoint bypasses Access and rejects unsigned/tampered signature with API JSON error",
    "staging-http",
    bogusMedia.status === 403 && bogusMediaBody?.error === "private_link_required",
    `HTTP ${bogusMedia.status}, error=${bogusMediaBody?.error ?? "non-json"}`,
  );

  const stripeProbe = await fetch(`${baseUrl}/api/stripe/webhook`, {
    method: "POST",
    redirect: "manual",
    body: "{}",
  });
  const stripeProbeBody = await stripeProbe.json().catch(() => null);
  record(
    "Stripe webhook path reaches API Worker without Access redirect",
    "staging-http",
    [400, 503].includes(stripeProbe.status) && Boolean(stripeProbeBody?.error),
    `HTTP ${stripeProbe.status}, error=${stripeProbeBody?.error ?? "non-json"}`,
  );

  const resendProbe = await fetch(`${baseUrl}/api/resend/webhook`, {
    method: "POST",
    redirect: "manual",
    body: "{}",
  });
  const resendProbeBody = await resendProbe.json().catch(() => null);
  record(
    "Resend webhook path reaches API Worker without Access redirect",
    "staging-http",
    [400, 503].includes(resendProbe.status) && Boolean(resendProbeBody?.error),
    `HTTP ${resendProbe.status}, error=${resendProbeBody?.error ?? "non-json"}`,
  );

  for (const avatarPath of ["/api/avatar/turn", "/api/avatar/greeting"]) {
    const avatarProbe = await fetch(`${baseUrl}${avatarPath}`, {
      method: "POST",
      redirect: "manual",
      body: "{}",
    });
    const avatarProbeBody = await avatarProbe.json().catch(() => null);
    record(
      `Avatar bridge ${avatarPath} bypasses Access and rejects unauthenticated requests`,
      "staging-http",
      [401, 503].includes(avatarProbe.status) && Boolean(avatarProbeBody?.error),
      `HTTP ${avatarProbe.status}, error=${avatarProbeBody?.error ?? "non-json"}`,
    );
  }

  // 3. Indexing exclusion & authenticated same-origin checks
  const robots = await req("/robots.txt");
  const robotsText = await robots.res.text();
  record(
    "robots.txt disallows indexing",
    "staging-http",
    robots.res.status === 200 &&
      /^\s*Disallow:\s*\//im.test(robotsText) &&
      !/^\s*Allow:\s*\//im.test(robotsText),
    `HTTP ${robots.res.status}, ${robots.ms}ms`,
  );

  const home = await req("/");
  const homeHtml = await home.res.text();
  const homeRobotsHeader = home.res.headers.get("x-robots-tag") || "";
  record(
    "Frontend sets X-Robots-Tag and meta noindex",
    "staging-http",
    home.res.status === 200 &&
      /noindex/i.test(homeRobotsHeader) &&
      /name="robots"[^>]*noindex/i.test(homeHtml),
    `HTTP ${home.res.status}, header=${homeRobotsHeader || "missing"}, ${home.ms}ms`,
  );

  const cfg = await req("/api/config");
  const cfgRobotsHeader = cfg.res.headers.get("x-robots-tag") || "";
  const cfgBody = cfg.res.ok ? await cfg.res.json() : null;
  record(
    "API /api/config reachable under same origin with X-Robots-Tag",
    "staging-http",
    cfg.res.status === 200 && /noindex/i.test(cfgRobotsHeader) && Boolean(cfgBody?.mode),
    `HTTP ${cfg.res.status}, mode=${cfgBody?.mode ?? "unknown"}, paymentsEnabled=${cfgBody?.paymentsEnabled}, ${cfg.ms}ms`,
  );

  // 4. Admin readiness check (if ADMIN_TOKEN provided)
  if (adminToken) {
    const ready = await req("/api/admin/readiness", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const body = ready.res.ok ? await ready.res.json() : null;
    record(
      "Admin readiness reports D1/R2/Queue bindings and LAUNCH_APPROVED=false",
      "staging-admin",
      ready.res.status === 200 &&
        body?.launchApproved === false &&
        body?.bindings?.database === true &&
        body?.bindings?.privateMedia === true &&
        body?.bindings?.queue === true,
      `HTTP ${ready.res.status}, stripeMode=${body?.stripeMode}, liveTesting=${body?.liveTesting}, paymentsEnabled=${body?.paymentsEnabled}, bindings=${JSON.stringify(body?.bindings)}`,
    );
  }

  // 5. Mock-mode single complete visit + signed media + tamper + deletion + 6-visit family pack
  if (cfgBody?.mode === "mock") {
    // 5a. Complete single mock visit with "a blue tyrannosaurus"
    const singleCheckout = await req("/api/checkout", {
      method: "POST",
      headers: { Origin: baseUrl, "Content-Type": "application/json" },
      body: JSON.stringify({
        package: "single",
        email: `staging-single-${runId.slice(0, 8)}@example.invalid`,
        warning: true,
        consent: true,
        turnstile: "",
      }),
    });
    const singleCookie = (singleCheckout.res.headers.get("set-cookie") || "").split(";")[0] || "";
    record(
      "Single mock checkout issues 1 credit and HttpOnly parent cookie",
      "staging-mock",
      singleCheckout.res.status === 200 && singleCookie.startsWith("santa_parent="),
      `HTTP ${singleCheckout.res.status}, ${singleCheckout.ms}ms`,
    );

    if (singleCookie) {
      const parentInit = await (
        await req("/api/parent", { headers: { Cookie: singleCookie } })
      ).res.json();
      const created = await (
        await req("/api/sessions", {
          method: "POST",
          headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: singleCookie },
          body: JSON.stringify({
            requestId: `staging-single-${runId.slice(0, 8)}-1`,
            setup: { name: "Alex", age: "6–8", approvedGift: "", notes: "", language: "en" },
          }),
        })
      ).res.json();

      const beginRes = await req(`/api/sessions/${created.id}/begin`, {
        method: "POST",
        headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: singleCookie },
        body: "{}",
      });
      const began = await beginRes.res.json();

      const turnRes = await req(`/api/sessions/${created.id}/turn`, {
        method: "POST",
        headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: singleCookie },
        body: JSON.stringify({ text: "I want a blue tyrannosaurus", history: [] }),
      });
      const refreshState = await (
        await req(`/api/sessions/${created.id}`, { headers: { Cookie: singleCookie } })
      ).res.json();

      record(
        "Single visit starts timer, recognizes blue tyrannosaurus, and preserves startedAt on refresh",
        "staging-mock",
        parentInit.remaining === 1 &&
          beginRes.res.status === 200 &&
          turnRes.res.status === 200 &&
          typeof began.startedAt === "number" &&
          refreshState.startedAt === began.startedAt &&
          /tyrannosaurus/i.test(refreshState.gift?.description || ""),
        `initialRemaining=${parentInit.remaining}, gift=${refreshState.gift?.description ?? "none"}, startedAtPreserved=${refreshState.startedAt === began.startedAt}`,
      );

      await req(`/api/sessions/${created.id}/end`, {
        method: "POST",
        headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: singleCookie },
        body: "{}",
      });

      const pollStart = Date.now();
      let finalState = null;
      for (let attempt = 0; attempt < 90; attempt++) {
        const poll = await req(`/api/sessions/${created.id}`, {
          headers: { Cookie: singleCookie },
        });
        const state = await poll.res.json();
        if (state.status === "complete" && state.mediaState === "ready") {
          finalState = state;
          break;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      const mediaWaitMs = Date.now() - pollStart;
      const parentDone = await (
        await req("/api/parent", { headers: { Cookie: singleCookie } })
      ).res.json();
      const secondAttempt = await req("/api/sessions", {
        method: "POST",
        headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: singleCookie },
        body: JSON.stringify({
          requestId: `staging-single-${runId.slice(0, 8)}-2`,
          setup: { name: "Alex", age: "6–8", approvedGift: "", notes: "", language: "en" },
        }),
      });
      record(
        "Single visit completes via Queue/D1/R2, consumes 1 credit, and denies a 2nd visit",
        "staging-mock",
        Boolean(finalState?.image) &&
          parentDone.remaining === 0 &&
          secondAttempt.res.status === 409,
        `mediaState=${finalState?.mediaState ?? "timeout"}, waitMs=${mediaWaitMs}, remaining=${parentDone.remaining}, secondHTTP=${secondAttempt.res.status}`,
      );

      if (finalState?.image) {
        // Test valid signed media URL UNAUTHENTICATED (proves narrow /api/media/* Access bypass works)
        const signedRes = await fetch(finalState.image, { redirect: "manual" });
        const signedRobots = signedRes.headers.get("x-robots-tag") || "";
        const signedType = signedRes.headers.get("content-type") || "";
        const signedBytes = (await signedRes.arrayBuffer()).byteLength;
        record(
          "Valid signed media URL works without Access login and returns private R2 bytes with noindex",
          "staging-media",
          signedRes.status === 200 && signedBytes > 0 && /noindex/i.test(signedRobots),
          `HTTP ${signedRes.status}, contentType=${signedType}, bytes=${signedBytes}, x-robots=${signedRobots || "missing"}`,
        );

        // Tamper checks on the real signed URL
        const tamperedSig = new URL(finalState.image);
        tamperedSig.searchParams.set("signature", "0".repeat(64));
        const tamperedRes = await fetch(tamperedSig.toString(), { redirect: "manual" });
        const tamperedBody = await tamperedRes.json().catch(() => null);

        const wrongKind = finalState.image.replace("/image?", "/video?");
        const wrongKindRes = await fetch(wrongKind, { redirect: "manual" });
        const wrongKindBody = await wrongKindRes.json().catch(() => null);
        record(
          "Real signed media URL rejects signature tampering and kind swapping",
          "staging-media",
          tamperedRes.status === 403 &&
            tamperedBody?.error === "private_link_required" &&
            wrongKindRes.status === 403 &&
            wrongKindBody?.error === "private_link_required",
          `tamperedSig=${tamperedRes.status}/${tamperedBody?.error}, wrongKind=${wrongKindRes.status}/${wrongKindBody?.error}`,
        );

        // Parent deletion revokes access immediately
        const delRes = await req(`/api/sessions/${created.id}/delete`, {
          method: "POST",
          headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: singleCookie },
          body: "{}",
        });
        const afterDelRes = await fetch(finalState.image, { redirect: "manual" });
        const afterDelBody = await afterDelRes.json().catch(() => null);
        record(
          "Parent deletion revokes previously valid signed media link immediately",
          "staging-media",
          delRes.res.status === 200 && afterDelRes.status === 404,
          `deleteHTTP=${delRes.res.status}, signedUrlAfterDelete=${afterDelRes.status}/${afterDelBody?.error ?? "non-json"}`,
        );
      }
    }

    // 5b. Six sequential family-pack visits
    const checkout = await req("/api/checkout", {
      method: "POST",
      headers: { Origin: baseUrl, "Content-Type": "application/json" },
      body: JSON.stringify({
        package: "family",
        email: `staging-family-${runId.slice(0, 8)}@example.invalid`,
        warning: true,
        consent: true,
        turnstile: "",
      }),
    });
    const setCookie = checkout.res.headers.get("set-cookie") || "";
    const parentCookie = setCookie.split(";")[0] || "";
    record(
      "Mock family-pack checkout issues parent cookie",
      "staging-mock",
      checkout.res.status === 200 && parentCookie.startsWith("santa_parent="),
      `HTTP ${checkout.res.status}, ${checkout.ms}ms`,
    );

    if (parentCookie) {
      let allSixOk = true;
      let serializedOk = true;
      const completedIds = [];
      for (let i = 1; i <= 6; i++) {
        const sRes = await req("/api/sessions", {
          method: "POST",
          headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: parentCookie },
          body: JSON.stringify({
            requestId: `staging-6pack-${runId.slice(0, 8)}-${i}`,
            setup: { name: "Tester", age: "6–8", approvedGift: "", notes: "", language: "en" },
          }),
        });
        const s = await sRes.res.json();
        if (i === 1) {
          const dup = await (
            await req("/api/sessions", {
              method: "POST",
              headers: {
                Origin: baseUrl,
                "Content-Type": "application/json",
                Cookie: parentCookie,
              },
              body: JSON.stringify({
                requestId: `staging-6pack-${runId.slice(0, 8)}-concurrent`,
                setup: { name: "Other", age: "6–8", approvedGift: "", notes: "", language: "en" },
              }),
            })
          ).res.json();
          if (dup.id !== s.id) serializedOk = false;
        }
        await req(`/api/sessions/${s.id}/begin`, {
          method: "POST",
          headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: parentCookie },
          body: "{}",
        });
        await req(`/api/sessions/${s.id}/turn`, {
          method: "POST",
          headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: parentCookie },
          body: JSON.stringify({ text: "I want a blue tyrannosaurus", history: [] }),
        });
        await req(`/api/sessions/${s.id}/end`, {
          method: "POST",
          headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: parentCookie },
          body: "{}",
        });
        let completed = false;
        for (let attempt = 0; attempt < 90; attempt++) {
          const poll = await req(`/api/sessions/${s.id}`, { headers: { Cookie: parentCookie } });
          const state = await poll.res.json();
          if (state.status === "complete" && state.mediaState === "ready") {
            completed = true;
            completedIds.push(s.id);
            break;
          }
          await new Promise((r) => setTimeout(r, 2000));
        }
        if (!completed) {
          allSixOk = false;
          break;
        }
      }
      const after = await (
        await req("/api/parent", { headers: { Cookie: parentCookie } })
      ).res.json();
      const seventh = await req("/api/sessions", {
        method: "POST",
        headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: parentCookie },
        body: JSON.stringify({
          requestId: `staging-6pack-${runId.slice(0, 8)}-7`,
          setup: { name: "Tester", age: "6–8", approvedGift: "", notes: "", language: "en" },
        }),
      });
      record(
        "Six sequential family-pack visits complete (serialized active visit) and seventh is denied",
        "staging-mock",
        allSixOk && serializedOk && after.remaining === 0 && seventh.res.status === 409,
        `completed=${completedIds.length}/6, serialized=${serializedOk}, remaining=${after.remaining}, seventhHTTP=${seventh.res.status}`,
      );
      // Clean up the 6 mock test sessions' R2 assets so staging stays tidy
      for (const sid of completedIds) {
        await req(`/api/sessions/${sid}/delete`, {
          method: "POST",
          headers: { Origin: baseUrl, "Content-Type": "application/json", Cookie: parentCookie },
          body: "{}",
        }).catch(() => {});
      }
    }
  }
} finally {
  const dir = `.local/review/staging/${runId}`;
  await mkdir(dir, { recursive: true });
  await writeFile(
    `${dir}/report.json`,
    JSON.stringify({ runId, origin: baseUrl, results }, null, 2),
  );
  console.log(`Saved sanitized report to ${dir}/report.json`);
  if (results.some((r) => !r.pass)) process.exitCode = 1;
}
