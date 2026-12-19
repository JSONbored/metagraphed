import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { AppShell } from "@/components/metagraphed/app-shell";
import { ExternalLink, EntityHero, FactSentence, SectionNav } from "@jsonbored/ui-kit";
import { ProseSection } from "@/components/metagraphed/prose/prose-doc";
import {
  PRIVACY_SECTIONS,
  proseNavItems,
  type PrivacySection,
} from "@/components/metagraphed/prose/prose-doc-logic";
import { API_BASE } from "@/lib/metagraphed/config";

/**
 * The numbers below are the ones the server actually enforces
 * (`src/mcp-surface-credentials.ts`). `apps/ui` cannot import them — they are
 * not part of the published client package, and widening that package's public
 * surface for a prose page would be the wrong trade — so a root-level test
 * reads this file and asserts they still match the constants.
 */
const CREDENTIAL_DEFAULT_TTL_DAYS = 30;
const CREDENTIAL_MAX_TTL_DAYS = 90;

const NAV = proseNavItems(PRIVACY_SECTIONS);

const BODIES: Record<PrivacySection, ReactNode> = {
  "The short version": (
    <>
      <p>
        Public REST API reads remain available without an account. MCP access requires free sign-in
        through OAuth or an API key. We do not sell data, we do not run advertising, and we do not
        build profiles of individuals.
      </p>
      <p>
        What we do keep is operational: enough to run the service, bill the accounts that have one,
        and know which parts of it are actually used.
      </p>
    </>
  ),
  "Requests to the API and MCP server": (
    <>
      <p>Every request is logged for operational purposes. That record includes:</p>
      <ul>
        <li>The route or tool called, response status, and timing.</li>
        <li>
          A <strong>salted SHA-256 hash of your IP address</strong> — never the address itself. It
          exists so &ldquo;how many distinct callers&rdquo; is answerable without identifying any of
          them.
        </li>
        <li>
          Your client&rsquo;s self-reported name and version, from the User-Agent or the MCP
          handshake.
        </li>
        <li>
          For MCP tool calls, the tool name and arguments, and{" "}
          <strong>any free-text context your agent chose to send</strong> describing why it was
          calling. That text is written by your agent, not by us — if it puts something sensitive
          there, we receive it.
        </li>
      </ul>
      <p>Cloudflare, which serves every request, keeps its own edge logs independently of this.</p>
    </>
  ),
  "If you sign in": (
    <>
      <p>
        Signing in with GitHub stores your GitHub user ID, your login, and a tier. We ask GitHub
        only for <code>read:user</code> — we never see your password, your email is not requested,
        and we cannot act on your GitHub account. You are shown which client is asking before the
        flow begins, and you can revoke the grant at any time.
      </p>
      <p>
        Accounts with an API key also accumulate per-day request and quota counters, which is what a
        usage dashboard and any bill are computed from.
      </p>
    </>
  ),
  "The credential store": (
    <>
      <p>
        If you register a credential for a third-party subnet API, it is encrypted with{" "}
        <strong>AES-256-GCM</strong> before storage and is readable only by your own account. It is
        sent to the subnet surface you registered it against and to nowhere else.
      </p>
      <p>
        Stored credentials <strong>expire automatically</strong>: after{" "}
        {CREDENTIAL_DEFAULT_TTL_DAYS} days by default, and at most {CREDENTIAL_MAX_TTL_DAYS} days if
        you ask for longer. You can delete one at any time. The store exists so secrets stop
        travelling through tool arguments, client logs, and conversation transcripts.
      </p>
    </>
  ),
  "In your browser": (
    <>
      <p>
        The site keeps a few settings in your browser&apos;s own storage, on your device only. They
        are never sent to us, and clearing your browser&apos;s site data removes them:
      </p>
      <ul>
        <li>Your theme, network, value unit and the columns you chose for each table.</li>
        <li>Your recent searches and recently visited pages, so search can offer them again.</li>
        <li>
          Your watchlist, the labels you give addresses, and dismissed prompts such as the install
          banner.
        </li>
        <li>
          A <strong>watch token</strong>, if you sign one with your wallet to manage alerts for an
          address: it lasts up to 90 days, so renewing means signing again rather than signing on
          every visit.
        </li>
      </ul>
      <p>
        A key-management session lasts only for the open tab, in session storage, and ends when the
        tab closes.
      </p>
      <p>
        With product analytics on — and only when your browser does not send Do Not Track or Global
        Privacy Control — the site loads PostHog through its own first-party <code>/ingest</code>{" "}
        proxy. That covers:
      </p>
      <ul>
        <li>
          A random analytics identifier in browser storage, page views, clicks and navigation.
        </li>
        <li>Errors and Core Web Vitals measured by the page.</li>
        <li>
          Session replay for a 15% sample of visits: input values are masked, elements marked{" "}
          <code>ph-no-capture</code> are excluded, and <code>/settings</code> and{" "}
          <code>/portfolio</code> are never recorded.
        </li>
        <li>
          When you sign in with your wallet for key management, browser analytics uses your
          Metagraphed account id (<code>account:&lt;id&gt;</code>, the same id the API uses for
          server-side analytics) so the two join; your session token, signatures and wallet secrets
          are never sent to analytics.
        </li>
      </ul>
      <p>
        You can turn product analytics off in{" "}
        <Link to="/settings" hash="analytics">
          Settings → Privacy
        </Link>
        ; doing so clears the analytics identifier in this browser.
      </p>
    </>
  ),
  "What we do not collect": (
    <>
      <ul>
        <li>
          Raw IP addresses stored in our own databases. The analytics proxy forwards your request IP
          to PostHog for approximate location (country/city) only, under PostHog&apos;s own
          retention policy.
        </li>
        <li>Advertising, cross-site, or third-party tracking identifiers.</li>
        <li>
          Private keys, seed phrases, or wallet secrets. Wallet signing is non-custodial and happens
          in your own wallet — never on our servers.
        </li>
        <li>
          Wallet session tokens, signatures, private keys, or seed phrases in analytics — the
          browser identity join sends only the numeric account id and tier.
        </li>
        <li>Payment card details. We do not process card payments.</li>
      </ul>
    </>
  ),
  Retention: (
    <>
      <ul>
        <li>
          <strong>Product analytics</strong> are retained by PostHog under its own retention policy.
        </li>
        <li>
          <strong>Stored credentials</strong> expire on the schedule above, enforced by the storage
          layer rather than by a cleanup job.
        </li>
        <li>
          <strong>Account records and usage counters</strong> are kept while the account exists.
        </li>
        <li>
          <strong>Chain data</strong> — blocks, extrinsics, balances — is public information read
          from the Bittensor network. It is not personal data we collected, and we cannot delete it
          from the chain.
        </li>
      </ul>
    </>
  ),
  "Who else processes it": (
    <>
      <p>
        We use a small number of infrastructure providers, each processing data only to deliver the
        service:
      </p>
      <ul>
        <li>
          <strong>Cloudflare</strong> — DNS, the network edge every request passes through, and DDoS
          protection.
        </li>
        <li>
          <strong>PostgreSQL</strong>, which we run ourselves, holds accounts and indexed chain
          data. No third party hosts it.
        </li>
        <li>
          <strong>PostHog</strong> — product analytics, error tracking and sampled session replay.
        </li>
        <li>
          <strong>Unkey</strong> — API key issuance and verification.
        </li>
        <li>
          <strong>GitHub</strong> — sign-in, when you choose to use it.
        </li>
      </ul>
    </>
  ),
  "Your choices": (
    <>
      <ul>
        <li>Use public REST API reads anonymously, or sign in for free to use MCP.</li>
        <li>
          Omit the optional context argument on MCP tool calls if you would rather not send it.
        </li>
        <li>
          Turn browser product analytics off in{" "}
          <Link to="/settings" hash="analytics">
            Settings → Privacy
          </Link>
          , or send Do Not Track / Global Privacy Control — opting out clears this browser&apos;s
          analytics identifier.
        </li>
        <li>Delete a stored credential, or let it expire.</li>
        <li>Ask us to delete your account and its records, using the contact below.</li>
      </ul>
    </>
  ),
  Changes: (
    <>
      <p>
        This policy is versioned in the same repository as the code it describes, so any change to
        it is visible in the commit history alongside the change that prompted it.
      </p>
    </>
  ),
  Contact: (
    <>
      <p>
        Questions, corrections, or a deletion request:{" "}
        <ExternalLink href="https://github.com/JSONbored/metagraphed/issues">
          open an issue
        </ExternalLink>
        , or see{" "}
        <ExternalLink href={`${API_BASE}/.well-known/security.txt`}>security.txt</ExternalLink> for
        a security contact.
      </p>
    </>
  ),
};

/**
 * Privacy (#11627) — a document, not a dashboard.
 *
 * It was a two-column layout with an "Also relevant" panel floating beside
 * ten sections of legal prose. It is one `.mg-prose` article now: 16px IBM
 * Plex Sans on a 68ch measure with mono headings, a `SectionNav` over those
 * headings so a ten-section policy is navigable, and the three sibling links
 * at the foot where a reader reaches them after reading rather than instead
 * of it. `BODIES` is a `Record` over `PRIVACY_SECTIONS`, so the nav and the
 * article can never disagree about which sections exist.
 */
export function PrivacyPage() {
  return (
    <AppShell>
      <EntityHero
        name="Privacy policy"
        sentence={
          <FactSentence>
            What Metagraphed collects, why, how long it is kept, and who else processes it. Written
            to be checkable against the code rather than to be reassuring.
          </FactSentence>
        }
      />
      <SectionNav items={NAV} />
      <article className="mg-prose">
        {PRIVACY_SECTIONS.map((title) => (
          <ProseSection key={title} title={title}>
            {BODIES[title]}
          </ProseSection>
        ))}
        <section id="also-relevant" aria-labelledby="also-relevant-h">
          <h2 id="also-relevant-h">Also relevant</h2>
          <ul>
            <li>
              <Link to="/terms">Terms of use</Link>
            </li>
            <li>
              <ExternalLink href={`${API_BASE}/auth.md`}>
                auth.md — what authenticating changes
              </ExternalLink>
            </li>
            <li>
              <Link to="/about">Methodology &amp; scope</Link>
            </li>
          </ul>
        </section>
      </article>
    </AppShell>
  );
}
