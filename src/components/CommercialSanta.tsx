import { useEffect, useState } from "react";
import { SoulXSantaCall, type SoulXCall } from "./SoulXSantaCall";
import type { ParentSetup } from "@/lib/santa/experience";
import santaImage from "@/assets/santa.webp.asset.json";
import "@/commercial.css";

export async function api(path: string, data?: unknown) {
  const result = await fetch(`/api${path}`, {
    method: data === undefined ? "GET" : "POST",
    headers: data === undefined ? {} : { "Content-Type": "application/json" },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const body = await result.json();
  if (!result.ok) throw new Error(body.error ?? "temporarily_unavailable");
  return body;
}
type Visit = { id: string; status: string; created_at: number };
type Parent = { remaining: number; package: string; visits: Visit[] };
type State = {
  id: string;
  status: string;
  startedAt: number | null;
  duration: number;
  silence: number;
  mediaState: string;
  mock: boolean;
  image: string | null;
  video: string | null;
  emailState: string;
  creditRestored?: boolean;
  unreviewedAdultVideo?: boolean;
};
type Settings = {
  mode: string;
  singlePrice: number;
  familyPrice: number;
  savings: number;
  maintenance: boolean;
  retentionDays: number;
  turnstileSiteKey: string;
  paymentsEnabled: boolean;
  stagingFreeTest?: boolean;
  stagingQuickTest?: boolean;
};
const money = (cents: number) =>
  new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(cents / 100);

function Verification({ siteKey, onToken }: { siteKey: string; onToken: (value: string) => void }) {
  useEffect(() => {
    if (!siteKey) return;
    let widget: string | undefined;
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = () => {
      widget = (window as any).turnstile.render("#parent-verification", {
        sitekey: siteKey,
        callback: onToken,
        "expired-callback": () => onToken(""),
      });
    };
    document.head.appendChild(script);
    return () => {
      if (widget) (window as any).turnstile?.remove(widget);
      script.remove();
    };
  }, [siteKey]);
  return <div id="parent-verification" />;
}

export function Workshop({
  state,
  onReturn,
  fadeIn = false,
}: {
  state: State;
  onReturn: () => void;
  fadeIn?: boolean;
}) {
  const [stage, setStage] = useState<"waiting" | "video" | "image" | "farewell">("waiting");
  const [playError, setPlayError] = useState(false);
  useEffect(() => {
    if (state.mediaState === "ready") setStage("video");
  }, [state.mediaState]);
  useEffect(() => {
    if (stage === "video" && state.mock) {
      const timer = setTimeout(() => setStage("image"), 5000);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [stage, state.mock]);
  const failed = state.status === "failed";
  return (
    <div className={`parent-app workshop${fadeIn ? " workshop-fade-in" : ""}`}>
      <main>
        <p className="eyebrow">A little North Pole magic</p>
        <h1>
          {failed
            ? "A Christmas wish for you"
            : stage === "waiting"
              ? "The elves are getting everything ready…"
              : stage === "farewell"
                ? "Merry Christmas!"
                : "Welcome to Santa’s workshop"}
        </h1>
        {failed ? (
          <>
            <p>
              Our workshop window couldn’t open today, but Santa loved your visit. May your
              Christmas be full of kindness and wonder!
            </p>
            <p className="parent-note">
              {state.creditRestored === false
                ? "For parents: personalized keepsakes could not be delivered for this refunded purchase."
                : "For parents: personalized keepsakes could not be delivered. Your visit credit has been restored."}
            </p>
            <button onClick={onReturn}>Return to parent area</button>
          </>
        ) : (
          <>
            {stage === "waiting" && (
              <div role="status" className="workshop-wait">
                <span aria-hidden="true">✦</span>
                <p>Connecting to the North Pole workshop…</p>
                <p>You can close this page. Your keepsakes will be emailed when ready.</p>
              </div>
            )}
            {stage === "video" &&
              (state.mock ? (
                <div className="demo-film" aria-label="Five-second demo workshop animation">
                  <div className="gift-box">🎁</div>
                  <p>Demo animation · generated video is not enabled</p>
                </div>
              ) : (
                <>
                  {state.unreviewedAdultVideo && (
                    <p className="demo-notice">
                      Unreviewed adult staging preview · video moderation is disabled for adult
                      testing only
                    </p>
                  )}
                  <video
                    controls
                    autoPlay
                    playsInline
                    poster={state.image ?? undefined}
                    src={state.video!}
                    onEnded={() => setStage("image")}
                    onError={() => setPlayError(true)}
                  />
                  {playError && (
                    <p>
                      The workshop video needs another try.{" "}
                      <button
                        onClick={() => {
                          setPlayError(false);
                          setStage("waiting");
                          setTimeout(() => setStage("video"), 0);
                        }}
                      >
                        Try playback again
                      </button>{" "}
                      <button onClick={() => setStage("image")}>
                        Continue to your workshop picture
                      </button>
                    </p>
                  )}
                </>
              ))}
            {stage === "image" && (
              <>
                <img
                  className="keepsake"
                  src={state.image!}
                  alt="Completed Christmas gift in Santa's workshop"
                />
                <p>
                  A little workshop wonder to remember. Christmas wishes are never a promise of a
                  particular gift.
                </p>
                <button onClick={() => setStage("farewell")}>Say goodbye to Santa</button>
              </>
            )}
            {stage === "farewell" && (
              <>
                <p>
                  Thank you for a lovely visit. Keep sharing your imagination and kindness. Ho, ho,
                  ho!
                </p>
                <p className="parent-note">
                  {state.mock
                    ? "Demo only — no email was sent."
                    : "Your private keepsake email is being delivered to your parent."}
                </p>
                <button onClick={onReturn}>Back to the parent area</button>
              </>
            )}
          </>
        )}
      </main>
    </div>
  );
}

export function CommercialSanta() {
  const [config, setConfig] = useState<Settings | null>(null),
    [parent, setParent] = useState<Parent | null>(null);
  const [visit, setVisit] = useState<State | null>(null),
    [call, setCall] = useState<SoulXCall | null>(null),
    [fromPortal, setFromPortal] = useState(false);
  const [email, setEmail] = useState(""),
    [pack, setPack] = useState<"single" | "family">("single");
  const [warning, setWarning] = useState(false),
    [consent, setConsent] = useState(false),
    [verification, setVerification] = useState("");
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [admin, setAdmin] = useState(false);
  const [setup, setSetup] = useState<ParentSetup>({
    name: "",
    age: "",
    approvedGift: "",
    notes: "",
    language: "en",
  });
  const [quick, setQuick] = useState({ name: "", approvedGift: "" });
  const refreshParent = async () => {
    try {
      setParent(await api("/parent"));
    } catch {
      setParent(null);
    }
  };
  async function loadVisit(id: string) {
    const state = (await api(`/sessions/${id}`)) as State;
    setVisit(state);
    if (["conversation", "reserved"].includes(state.status)) {
      // One coordinator for every way a call can end, so nothing unmounts Santa mid-sentence.
      let transitioning = false;
      const leave = async (fadeIn: boolean): Promise<boolean> => {
        transitioning = true;
        try {
          await api(`/sessions/${id}/end`, {}).catch(() => undefined);
          // Signed image/video come straight from the Worker, never via the GPU host.
          const next = await api(`/sessions/${id}`);
          setFromPortal(fadeIn);
          setVisit(next);
          setCall(null);
          return true;
        } catch {
          transitioning = false;
          return false; // SoulXSantaCall shows retry / back-to-parent controls
        }
      };
      setCall({
        sessionId: id,
        silence: state.silence,
        api,
        onTransition: () => leave(true),
        onEnd: () => leave(false),
        onLeave: () => {
          transitioning = true;
          setCall(null);
          setVisit(null);
          void refreshParent();
        },
        onTick: async () => {
          if (transitioning) return;
          try {
            const next = await api(`/sessions/${id}`);
            if (transitioning) return;
            if (next.status === "failed") {
              // Refund or failure: nothing to finish, show the parent message now.
              transitioning = true;
              setVisit(next);
              setCall(null);
              return;
            }
            // Time is up (workshop/complete): let Santa finish, then the call hands off.
            if (!["conversation", "reserved"].includes(next.status)) return { ended: true };
            return {
              duration: next.duration,
              readyForWorkshop: Boolean(next.readyForWorkshop),
            };
          } catch {
            return;
          }
        },
      });
    } else setCall(null);
  }
  useEffect(() => {
    void (async () => {
      try {
        setConfig(await api("/config"));
        const access = new URLSearchParams(window.location.hash.slice(1)).get("access");
        if (access) {
          window.history.replaceState(null, "", window.location.pathname);
          await api("/access", { token: access });
        }
        if (new URLSearchParams(window.location.search).get("checkout") === "success") {
          try {
            await api("/checkout/claim", {});
          } catch {
            setMessage(
              "Payment confirmation is still arriving. Use Recover visits below if needed.",
            );
          }
          window.history.replaceState(null, "", window.location.pathname);
        }
        await refreshParent();
      } catch {
        setMessage("The North Pole is temporarily unavailable. Please try again shortly.");
      }
    })();
  }, []);
  useEffect(() => {
    if (!visit || call || ["failed"].includes(visit.status) || visit.mediaState === "ready") return;
    const timer = setInterval(() => {
      void api(`/sessions/${visit.id}`)
        .then(setVisit)
        .catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [visit?.id, visit?.status, visit?.mediaState, call]);
  async function task(fn: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try {
      await fn();
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      setMessage(
        code === "link_expired"
          ? "That access link has expired or was already used. Request a fresh link below."
          : code === "payments_disabled"
            ? "Purchases are not open yet."
            : "We couldn’t finish that step. Your existing credits are safe; please try again.",
      );
    } finally {
      setBusy(false);
      setVerification("");
      (window as any).turnstile?.reset();
    }
  }
  if (admin) return <Admin onReturn={() => setAdmin(false)} />;
  if (call) return <SoulXSantaCall key={call.sessionId} call={call} />;
  if (visit)
    return (
      <Workshop
        state={visit}
        fadeIn={fromPortal}
        onReturn={() => {
          setFromPortal(false);
          setVisit(null);
          void refreshParent();
        }}
      />
    );
  return (
    <div className="parent-app">
      <main>
        <header>
          <a href="/" className="brand">
            ✦ North Pole
          </a>
          <span>For parents & grown-ups</span>
        </header>
        {config?.mode === "mock" && (
          <p className="demo-notice">Preview mode · no payment, paid API calls or email delivery</p>
        )}
        {config?.stagingFreeTest && (
          <p className="demo-notice">
            Private live-provider staging · real AI, voice, media &amp; email, no retail fee charged
          </p>
        )}
        {config?.stagingQuickTest && !config.maintenance && (
          <section className="quick-test-panel" aria-labelledby="quick-test-title">
            <p className="eyebrow">Adults only · private staging</p>
            <h2 id="quick-test-title">Adult Staging Quick Test</h2>
            <p>
              Skips checkout, verification and email so invited adults can try a live Santa call in
              one click. Not for children: media moderation may be bypassed on staging.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void task(async () => {
                  const result = (await api("/staging/quick-test", {
                    name: quick.name,
                    approvedGift: quick.approvedGift,
                  })) as { session: { id: string } };
                  setQuick({ name: "", approvedGift: "" });
                  await refreshParent();
                  await loadVisit(result.session.id);
                });
              }}
            >
              <div className="setup-grid">
                <label>
                  Name (optional)
                  <input
                    maxLength={40}
                    value={quick.name}
                    onChange={(e) => setQuick({ ...quick, name: e.target.value })}
                  />
                </label>
                <label>
                  Gift (optional)
                  <input
                    maxLength={120}
                    value={quick.approvedGift}
                    onChange={(e) => setQuick({ ...quick, approvedGift: e.target.value })}
                  />
                </label>
              </div>
              <button disabled={busy}>Quick Test Call with Santa</button>
            </form>
          </section>
        )}
        <section className="parent-hero">
          <div>
            <p className="eyebrow">A wish. A little wonder. A Christmas memory.</p>
            <h1>
              A special visit
              <br />
              with Santa.
            </h1>
            <p>
              Three minutes of gentle conversation, a five-second peek into the elves’ workshop, and
              a photograph to keep.
            </p>
            <p className="parent-note">
              An AI-generated entertainment experience, enjoyed with a parent nearby. English is
              currently supported.
            </p>
          </div>
          <img src={santaImage.url} alt="Santa smiling in his warm North Pole workshop" />
        </section>
        {message && (
          <p className="notice" role="status">
            {message}
          </p>
        )}
        {!config ? (
          <p>Connecting to the North Pole…</p>
        ) : config.maintenance ? (
          <p>
            Santa is preparing the workshop. Existing visits remain saved; please return shortly.
          </p>
        ) : parent ? (
          <section className="parent-panel">
            <p className="eyebrow">Your family’s Christmas visits</p>
            <h2>
              {parent.remaining} Santa {parent.remaining === 1 ? "visit" : "visits"} remaining.
            </h2>
            <p>Each visit can be for a different child. Unused credits have no expiry policy.</p>
            <button className="subtle" onClick={() => setParent(null)}>
              Purchase another single visit or family pack
            </button>
            {parent.visits.map((v) => (
              <div className="visit-row" key={v.id}>
                <span>
                  {new Date(v.created_at).toLocaleDateString()} ·{" "}
                  {v.status === "reserved"
                    ? "Ready to start"
                    : v.status === "failed"
                      ? "Credit restored"
                      : v.status}
                </span>
                <button disabled={busy} onClick={() => void task(() => loadVisit(v.id))}>
                  {v.status === "complete" ? "View keepsakes" : "Open visit"}
                </button>
                <button
                  className="subtle"
                  disabled={busy}
                  onClick={() =>
                    void task(async () => {
                      await api(`/sessions/${v.id}/delete`, {});
                      await refreshParent();
                    })
                  }
                >
                  Delete child data & media
                </button>
              </div>
            ))}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void task(async () => {
                  const session = await api("/sessions", { requestId: crypto.randomUUID(), setup });
                  setSetup({ name: "", age: "", approvedGift: "", notes: "", language: "en" });
                  await loadVisit(session.id);
                });
              }}
            >
              <h3>Make the next visit their own</h3>
              <p>
                All child details are optional and used just for this visit. Avoid addresses, school
                names or sensitive details.
              </p>
              <p className="parent-note">
                During the live video call, your child’s microphone sound streams over an encrypted
                WebRTC connection to Santa’s avatar server for real-time speech recognition and
                lip-synced replies. Audio is never recorded, stored or retained, and typing is
                always available instead of speaking.
              </p>
              <div className="setup-grid">
                <label>
                  First name or nickname
                  <input
                    maxLength={40}
                    value={setup.name}
                    onChange={(e) => setSetup({ ...setup, name: e.target.value })}
                  />
                </label>
                <label>
                  Age range
                  <select
                    value={setup.age}
                    onChange={(e) => setSetup({ ...setup, age: e.target.value })}
                  >
                    <option value="">Prefer not to say</option>
                    {["3–5", "6–8", "9–12"].map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                </label>
              </div>
              <label>
                Parent-approved gift
                <input
                  maxLength={120}
                  value={setup.approvedGift}
                  onChange={(e) => setSetup({ ...setup, approvedGift: e.target.value })}
                  placeholder="Optional — takes precedence over conversation wishes"
                />
              </label>
              <label>
                A little information for Santa
                <textarea
                  maxLength={350}
                  value={setup.notes}
                  onChange={(e) => setSetup({ ...setup, notes: e.target.value })}
                />
              </label>
              <button disabled={busy || parent.remaining === 0} type="submit">
                Prepare a Santa visit
              </button>
            </form>
          </section>
        ) : (
          <>
            <section className="packages" aria-label="Choose your Santa experience">
              <button
                className={pack === "single" ? "package selected" : "package"}
                onClick={() => setPack("single")}
                aria-pressed={pack === "single"}
              >
                <span>Single Santa Visit</span>
                <strong>{money(config.singlePrice)}</strong>
                <span>1 complete experience</span>
              </button>
              <button
                className={pack === "family" ? "package selected" : "package"}
                onClick={() => setPack("family")}
                aria-pressed={pack === "family"}
              >
                <span>Family Christmas Pack</span>
                <strong>{money(config.familyPrice)}</strong>
                <span>6 independent experiences · Save about {config.savings}%</span>
              </button>
            </section>
            <section className="parent-warning">
              <h2>An important note for parents</h2>
              <p>
                Seeing Santa's elves preparing a particular gift may create a strong expectation
                that the gift will arrive on Christmas morning.
              </p>
              <p>
                Please consider whether you are willing and able to obtain the requested gift before
                proceeding.
              </p>
              <p>
                A private copy of the generated image and video will be emailed to you so you have a
                record of what your child was shown.
              </p>
              <p className="parent-note">
                During testing, if Runway reports a failed video, a generic clip labeled TEST
                FAILSAFE VIDEO may appear instead. It is not personalized to your child’s wish.
              </p>
            </section>
            <form
              className="parent-panel"
              onSubmit={(e) => {
                e.preventDefault();
                void task(async () => {
                  const result = await api("/checkout", {
                    package: pack,
                    email,
                    warning,
                    consent,
                    turnstile: verification,
                  });
                  if (result.mock) await refreshParent();
                  else window.location.assign(result.url);
                });
              }}
            >
              <label>
                Parent’s email
                <input
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </label>
              <p className="parent-note">
                For your receipt, access recovery and private keepsakes. No account or password
                needed.
              </p>
              <p className="parent-note">
                <a href="/privacy">Privacy & parent choices</a> ·{" "}
                <a href="/terms">About your experience</a> ·{" "}
                <a href="/refunds">Recovery & refunds</a>
              </p>
              <label className="check">
                <input
                  type="checkbox"
                  required
                  checked={warning}
                  onChange={(e) => setWarning(e.target.checked)}
                />
                I understand and acknowledge the gift-expectations warning above.
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  required
                  checked={consent}
                  onChange={(e) => setConsent(e.target.checked)}
                />
                I am the parent or authorized guardian, will supervise this AI entertainment
                experience, and consent to processing this child’s live microphone audio (streamed,
                never recorded), conversation and optional details to provide it.
              </label>
              <p className="parent-note">
                During the live call, microphone sound streams over encrypted WebRTC to Santa’s
                avatar server for real-time speech recognition; replies are processed by AI and
                voice providers. Audio is never recorded or stored, and we do not keep full
                transcripts. Optional notes are temporary; keepsakes are provisionally retained for{" "}
                {config.retentionDays} days and can be deleted from the parent area.
              </p>
              <Verification siteKey={config.turnstileSiteKey} onToken={setVerification} />
              <button
                type="submit"
                disabled={
                  busy ||
                  !warning ||
                  !consent ||
                  (config.mode !== "mock" && !config.paymentsEnabled && !config.stagingFreeTest)
                }
              >
                {config.mode === "mock"
                  ? "Try the demo experience"
                  : config.stagingFreeTest
                    ? "Start private staging test · no charge"
                    : `Continue to secure checkout · ${money(pack === "single" ? config.singlePrice : config.familyPrice)}`}
              </button>
            </form>
          </>
        )}
        <section className="recovery">
          <h2>Already have Santa visits?</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void task(async () => {
                const result = await api("/recovery", { email, turnstile: verification });
                if (result.demoAccess) {
                  const access = new URL(result.demoAccess).hash.slice(8);
                  await api("/access", { token: access });
                  await refreshParent();
                } else setMessage(result.message);
              });
            }}
          >
            <label>
              Checkout email
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            {parent && config && (
              <Verification siteKey={config.turnstileSiteKey} onToken={setVerification} />
            )}
            <button disabled={busy}>Recover visits</button>
          </form>
        </section>
        <footer>
          <span>No child accounts. No advertising. Just Christmas imagination.</span>
          <nav className="policy-links" aria-label="Parent information">
            <a href="/privacy">Privacy</a>
            <a href="/terms">Terms</a>
            <a href="/refunds">Refunds</a>
            <a href="/contact">Contact</a>
          </nav>
          <button className="subtle" onClick={() => setAdmin(true)}>
            Administration
          </button>
        </footer>
      </main>
    </div>
  );
}

function Admin({ onReturn }: { onReturn: () => void }) {
  const [secret, setSecret] = useState(""),
    [report, setReport] = useState<any>(null),
    [draft, setDraft] = useState(""),
    [error, setError] = useState("");
  async function load() {
    try {
      const r = await fetch("/api/admin", { headers: { Authorization: `Bearer ${secret}` } });
      if (!r.ok) throw new Error();
      const data = await r.json();
      setReport(data);
      setDraft(JSON.stringify(data.config, null, 2));
      setError("");
    } catch {
      setError("Administrator authorization required.");
    }
  }
  return (
    <div className="parent-app">
      <main>
        <button className="subtle" onClick={onReturn}>
          Back to Santa
        </button>
        <h1>North Pole operations</h1>
        <p>
          Use the administrator secret configured in Cloudflare. It stays in memory for this page.
        </p>
        <label>
          Administrator token
          <input
            type="password"
            autoComplete="off"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
        </label>
        <button onClick={() => void load()}>Open dashboard</button>
        {error && <p role="alert">{error}</p>}
        {report && (
          <>
            <p>
              Cost figures are estimates until reconciled with provider billing. Demo costs are
              zero.
            </p>
            <div className="setup-grid">
              {[
                "purchases",
                "credits",
                "sessions",
                "costs",
                "jobMetrics",
                "emailDelivery",
                "estimatedContribution",
              ].map((k) => (
                <section className="parent-panel" key={k}>
                  <h2>{k}</h2>
                  <pre>{JSON.stringify(report[k], null, 2)}</pre>
                </section>
              ))}
            </div>
            <p>
              Average cost: {money(report.averageCostCents)} · 95th percentile:{" "}
              {money(report.p95CostCents)}
            </p>
            <label>
              Configuration
              <textarea rows={24} value={draft} onChange={(e) => setDraft(e.target.value)} />
            </label>
            <button
              onClick={() =>
                void (async () => {
                  try {
                    const r = await fetch("/api/admin/config", {
                      method: "POST",
                      headers: {
                        Authorization: `Bearer ${secret}`,
                        "Content-Type": "application/json",
                      },
                      body: JSON.stringify(JSON.parse(draft)),
                    });
                    if (!r.ok) throw new Error();
                    await load();
                  } catch {
                    setError(
                      "Configuration rejected. Review the values and keep credit expiry null.",
                    );
                  }
                })()
              }
            >
              Save configuration
            </button>
          </>
        )}
      </main>
    </div>
  );
}
