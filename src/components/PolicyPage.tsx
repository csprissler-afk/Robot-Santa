import { useEffect, useState } from "react";
import "@/commercial.css";

export type PolicyKind = "privacy" | "terms" | "refunds" | "contact";
export const policyTitles: Record<PolicyKind, string> = {
  privacy: "Privacy & parent choices",
  terms: "About your Santa experience",
  refunds: "Recovery & refunds",
  contact: "Contact the North Pole",
};
export function PolicyPage({ kind }: { kind: PolicyKind }) {
  const [settings, setSettings] = useState({
    businessName: "Santa Call",
    supportEmail: "",
    retentionDays: 30,
  });
  useEffect(() => {
    void fetch("/api/config")
      .then((r) => {
        if (!r.ok) throw Error();
        return r.json();
      })
      .then(setSettings)
      .catch(() => {});
  }, []);
  return (
    <div className="parent-app">
      <main className="policy-page">
        <header>
          <a className="brand" href="/">
            ✦ {settings.businessName}
          </a>
          <span>For parents & grown-ups</span>
        </header>
        <p className="eyebrow">Parent information</p>
        <h1>{policyTitles[kind]}</h1>
        <p className="notice">
          Draft for private testing. Business details, policies and consent procedures are awaiting
          owner review before public launch.
        </p>
        {kind === "privacy" && (
          <>
            <h2>Information used for a visit</h2>
            <p>
              We use a parent's email for purchase access, recovery and keepsake delivery. No child
              profile details are collected: we never ask for a child's name, age, gift list or
              notes. Santa does not ask for personal information, and children should not share
              addresses, school names or other sensitive details during the call.
            </p>
            <h2>Conversation and providers</h2>
            <p>
              Santa appears in a live video call. While the call is open, your child's microphone
              sound streams over an encrypted WebRTC connection to Santa's avatar server, which
              performs real-time speech recognition and animates Santa's lip-synced replies. The
              audio is processed in memory only: it is never recorded, stored or retained, and is
              not used to train models. Typing to Santa is always available instead of speaking, and
              the microphone can be muted at any time. Santa listens while he is not talking; a
              parent can stop him mid-sentence with the “Stop Santa talking” button.
            </p>
            <p>
              The recognized words are sent to the configured AI provider, and Santa's reply is sent
              to the voice provider to create his voice. The app does not keep full conversation
              transcripts; it briefly retains the latest reply so the conversation can continue.
              Audio-retention opt-in is not available.
            </p>
            <p>
              A short description of the wish Santa hears in the conversation (or a wrapped
              surprise) goes to the image and video providers. Payment processing, transactional
              email and hosting also use external providers. The final provider list, processing
              locations and provider retention terms will be published before launch.
            </p>
            <h2>Keepsakes and deletion</h2>
            <p>
              The current test setting retains keepsakes for {settings.retentionDays} days. Private
              download links expire sooner; recover access using the checkout email. You can delete
              a visit's conversation data and media from the parent area. Technical credit, payment
              and delivery records are kept separately; their final retention policy is awaiting
              review.
            </p>
            <h2>Cookies and parent choices</h2>
            <p>
              Essential cookies provide secure purchase access. This experience has no child
              accounts, advertising or affiliate promotions. Use the parent area to recover or
              delete a visit; use the contact page for other privacy requests.
            </p>
          </>
        )}
        {kind === "terms" && (
          <>
            <h2>A supervised entertainment experience</h2>
            <p>
              Santa Call is an AI-generated entertainment experience arranged by a parent or
              authorized guardian. Stay nearby during the visit. Santa's words and workshop scenes
              are imaginary; they do not promise delivery of a real gift.
            </p>
            <h2>What each visit includes</h2>
            <p>
              One credit provides up to three minutes of interactive conversation, an eight-second
              North Pole video (Santa's workshop or his sleigh) with music and a still image, with
              private keepsake delivery to the parent. Media preparation and playback are outside
              the conversation allowance. A family pack contains six independent visits, which may
              be used separately. Unused credits currently have no expiry policy.
            </p>
            <p>
              During private testing, a failed Runway task may show a generic clip clearly labeled
              “TEST FAILSAFE VIDEO.” It is not personalized to the child’s wish.
            </p>
            <h2>The live Santa video call</h2>
            <p>
              Santa is an AI-animated character shown in a real-time video call. Starting the call
              asks for microphone access; the sound streams over an encrypted connection for live
              speech recognition and is never recorded or stored. If the microphone is unavailable
              or declined, your child can type instead. If Santa's video line is busy, the visit is
              not started and can be tried again later.
            </p>
            <h2>Gift expectations</h2>
            <p>
              Seeing elves prepare a gift may make a child expect it on Christmas morning. The scene
              shows the wish your child shares with Santa during the call; stay nearby and only
              continue if you are comfortable with that expectation. If no clear, suitable wish is
              heard, the scene uses a wrapped surprise without revealing its contents.
            </p>
            <h2>Using the service</h2>
            <p>
              Use your own parent email and keep access links private. Prices are shown in Canadian
              dollars before checkout. Final billing, tax, usage and jurisdiction-specific terms
              will be confirmed before launch.
            </p>
          </>
        )}
        {kind === "refunds" && (
          <>
            <h2>Recover a visit first</h2>
            <p>
              If the browser closes, use Recover visits on the home page with your checkout email. A
              running conversation keeps its original time allowance. A failed purchased delivery
              restores the experience credit so the parent can try again.
            </p>
            <h2>Email trouble</h2>
            <p>
              A delayed or failed email does not remove successfully generated keepsakes. Recover
              the parent area to access them while they remain within the retention period. Check
              spam folders and contact support if needed.
            </p>
            <h2>Money refunds</h2>
            <p>
              Cash refunds are handled by the operator, not issued automatically by this app. The
              final cancellation, partial family-pack refund and refund-request policies are
              awaiting owner review. This draft does not restrict any rights that apply to your
              purchase.
            </p>
          </>
        )}
        {kind === "contact" && (
          <>
            <h2>Parent support</h2>
            <p>
              For access, delivery or privacy questions, contact the operator using your checkout
              email. Include an order reference if available. Do not send card details, passwords or
              unnecessary information about your child.
            </p>
            {settings.supportEmail ? (
              <p>
                <a href={`mailto:${settings.supportEmail}`}>{settings.supportEmail}</a>
              </p>
            ) : (
              <p className="notice">
                The support address and operator's full business details will be added before
                launch.
              </p>
            )}
          </>
        )}
        <nav className="policy-links" aria-label="Parent information">
          {Object.entries(policyTitles).map(([path, title]) => (
            <a key={path} href={`/${path}`}>
              {title}
            </a>
          ))}
        </nav>
        <footer>
          <a href="/">Return to Santa</a>
          <span>{settings.businessName} · Parent information draft</span>
        </footer>
      </main>
    </div>
  );
}
