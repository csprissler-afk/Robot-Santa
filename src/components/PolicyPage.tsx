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
              We use a parent's email for purchase access, recovery and keepsake delivery. A child's
              nickname, age range, gift preference and notes are optional. Please avoid addresses,
              school names or sensitive personal details.
            </p>
            <h2>Conversation and providers</h2>
            <p>
              Speech recognition is provided through your browser; its processing depends on your
              browser and settings. Conversation text and optional parent context are sent to the
              configured AI provider, and Santa's reply is sent to the voice provider. The app does
              not record or retain raw audio or full conversation transcripts. Audio-retention
              opt-in is not available in this testing version. It briefly retains the latest reply
              to authorize voice playback.
            </p>
            <p>
              A short gift description goes to the image and video providers. Payment processing,
              transactional email and hosting also use external providers. The final provider list,
              processing locations and provider retention terms will be published before launch.
            </p>
            <h2>Keepsakes and deletion</h2>
            <p>
              The current test setting retains keepsakes for {settings.retentionDays} days. Private
              download links expire sooner; recover access using the checkout email. You can delete
              child details and media from the parent area. Technical credit, payment and delivery
              records are kept separately; their final retention policy is awaiting review.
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
              One credit provides up to three minutes of interactive conversation, a five-second
              workshop video and a still image, with private keepsake delivery to the parent. Media
              preparation and playback are outside the conversation allowance. A family pack
              contains six independent visits, which may be used separately. Unused credits
              currently have no expiry policy.
            </p>
            <p>
              During private testing, a failed Runway task may show a generic clip clearly labeled
              “TEST FAILSAFE VIDEO.” It is not personalized to the child’s wish.
            </p>
            <h2>Gift expectations</h2>
            <p>
              Seeing elves prepare a gift may make a child expect it on Christmas morning. Choose an
              approved gift only if you are comfortable with that expectation. If no gift is chosen,
              the scene uses a wrapped surprise without revealing its contents.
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
