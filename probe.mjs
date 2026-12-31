/*
 * probe.mjs — fetch the endpoints, run the assertions, report, and prove the
 * probe itself is still alive.
 *
 *   node probe.mjs --suite fast
 *   node probe.mjs --suite daily
 *   node probe.mjs --suite weekly
 *   node probe.mjs --suite fast --deadman     (also pings the dead-man's switch)
 *
 * WHAT THIS IS FOR, IN ONE LINE: every documented outage in this estate was
 * invisible rather than hard to detect, because the signal existed and nobody
 * was on the other end of it. This is the other end.
 *
 *   Calendly token dead on Infomaniak   24 hours   witnessed by one console.warn
 *   Audit registry rejecting everything 19 days    witnessed by a non-blocking 401
 *   Bright Data key emptied to 0 bytes   9 days    witnessed by an empty file
 *
 * THREE PARTS, AND THEY ARE NOT REDUNDANT. This script covers assertions on
 * response BODIES, which is what a status-code monitor cannot do. An external
 * uptime monitor covers what this cannot: GitHub being down, this workflow
 * being disabled, this repository being broken. The dead-man's switch covers
 * what neither can: THIS SCRIPT SILENTLY CEASING TO RUN. Drop any one and a
 * documented outage class becomes invisible again.
 *
 * ⚠ GitHub disables scheduled workflows in a repository with no activity for
 * 60 days. That is a silent death, and it is precisely why the dead-man's
 * switch is not optional garnish.
 */

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  PAGE,
  WARN,
  checkAvailability,
  checkCyrjHome,
  checkCyrjWorksheet,
  checkNotFoundEn,
  checkNotFoundFr,
  checkRedirects,
  checkHiddenPage,
  checkHomepage,
  checkRobots,
  checkScanHealth,
  checkSitemap,
} from "./checks.mjs";

/* ------------------------------------------------------------------------ *
 * Configuration — everything that could reasonably change, in one place.
 * ------------------------------------------------------------------------ */

/*
 * ⚠ DERIVED FROM TARGETS.home, NOT RETYPED. checks.mjs holds its own origin
 * constant and does not export it; a second literal here would be a third copy
 * and the one nobody updates. It is also what caught this: the redirect loop
 * was first written against a bare origin identifier that does not exist in
 * this module, and `node --check` passed it, because a ReferenceError is a
 * runtime event. Only running the probe found it.
 */
const liveOrigin = () => new URL(TARGETS.home).origin;

/* Exported for the tests, which build a fully healthy estate from them. */
export const TARGETS = {
  home: "https://standpoint.ch/",
  robots: "https://standpoint.ch/robots.txt",
  availability: "https://standpoint.ch/api/availability.php",
  scanHealth: "https://scan.standpoint.ch/api/health",
  sitemap: "https://standpoint.ch/sitemap.xml",
  hidden: "https://standpoint.ch/setup-a-session/",

  /*
   * chartingyourretirementjourney.com — added 2026-08-24 [claim-3c4e], three
   * days after it went live on Astro.
   *
   * ⚠ THE WORKSHEET URL IS LOAD-BEARING AND MUST NOT BE "TIDIED" TO A NICER
   * PATH. The seventeen worksheet PDFs are where the printed book's QR codes
   * send readers, and those codes cannot be reissued. This is one of them.
   */
  cyrjHome: "https://chartingyourretirementjourney.com/",
  cyrjWorksheet: "https://chartingyourretirementjourney.com/downloads/4.2-Base-Camp-Check-In.pdf",

  /*
   * ⚠ THESE TWO PATHS MUST NEVER EXIST, AND THE NAME SAYS SO ON PURPOSE.
   * They probe the 404 HANDLERS, so the check is meaningless the moment a real
   * page answers. If anyone ever adds a page here the checks go red on the
   * status assertion rather than passing quietly, which is the wanted failure.
   */
  notFoundEn: "https://standpoint.ch/_monitor-404-probe/",
  notFoundFr: "https://standpoint.ch/fr/_monitor-404-probe/",
};

/*
 * The hand-pasted redirect rules. Added 2026-08-24 [claim-3b8e].
 *
 * ⚠⚠ THIS LIST IS DUPLICATED FROM standpoint-website/scripts/check-redirects.sh
 * AND NOTHING CAN KEEP THEM IN STEP. They are in different repositories, so no
 * import is possible, and the authoritative copy is neither of them — it is the
 * live .htaccess, pasted by hand through the Infomaniak manager, with
 * docs/launch/htaccess-redirects.txt as the script for rebuilding it.
 * That makes FOUR places. ⚠ When a rule is added there, add it here; the count
 * in this check's ok line is what will show the drift, and only to somebody
 * reading it.
 *
 * ⚠ /independant-consultants/ IS NOT A TYPO — it is the misspelling the answer
 * engines actually cite. The correctly-spelled rule above it reported ok since
 * launch while catching nothing, because it was written from what the slug
 * should have been rather than from what was published. Both stay.
 *
 * ⚠ /storybuilding-book carries NO trailing slash because that is the form
 * printed on the book's copyright page, and a checker should test the string a
 * reader will type. The .htaccess rule is anchored `/?$` so both forms work.
 */
export const REDIRECT_RULES = [
  { from: "/companies/", want: "/charter/" },
  { from: "/independent-consultants/", want: "/charter/" },
  { from: "/a-little-about-me/", want: "/about-me/" },
  { from: "/how-we-can-work-together/", want: "/working-together/" },
  { from: "/tagline-builder/", want: "/scan/" },
  { from: "/sprint/", want: "/charter/" },
  { from: "/story-governance/", want: "/governance/" },

  /* Citation recovery, 2026-08-16 [claim-b3f8] — every one a URL an engine cites. */
  { from: "/my-persona/", want: "/about-me/" },
  { from: "/un-peu-sur-moi/", want: "/about-me/" },
  { from: "/podcast-interviews/", want: "/interviews/" },
  { from: "/standpoint-storytelling/", want: "/storybuilding/" },
  { from: "/independant-consultants/", want: "/charter/" },
  { from: "/cases-studies/", want: "/case-studies/" },

  /* The address printed in the book, 2026-08-19 [claim-7e21]. Not fixable at source. */
  { from: "/storybuilding-book", want: "/the-book/" },

  /*
   * ⚠⚠ THE ONLY RULE HERE ON A DIFFERENT HOST, AND THE ONLY ONE NOT SERVED BY
   * THE INFRASTRUCTURE THAT SERVES THE SITE. Added 2026-08-31 [claim-2a5d].
   *
   *   storybuilding.standpoint.ch    301   server: gunicorn
   *   standpoint.ch/storybuilding/   200   server: Apache
   *
   * Per John, that subdomain **used to point to a book-launch service that has
   * since closed**. It does not point there now:
   *
   *   whois 84.16.66.164  ->  netname: INFOMANIAK-NETWORK, country: CH
   *
   * ⚠⚠ AN EARLIER DRAFT OF THIS COMMENT CALLED IT A SUBDOMAIN-TAKEOVER RISK AND
   * SAID A CITED URL WAS SERVED BY A COMPANY THAT NO LONGER TRADES. THAT WAS
   * WRONG, and it is left recorded here rather than deleted because of HOW it
   * was wrong: `server: gunicorn` proves a different SERVICE, not a different
   * OWNER, and John's true recollection about the closed platform supplied a
   * story the header appeared to confirm. **Two true facts, one false
   * conclusion, written up with a security framing.** The one command that
   * could settle it — whois — was run afterwards. Run it first next time.
   *
   * ⚠ What remains true, and is why the rule stays: this hop is served by
   * DIFFERENT SOFTWARE from the site, so it can fail on its own while
   * standpoint.ch is perfectly healthy. The measured latency says the same —
   * 130 ms against 9-23 ms for every Infomaniak path rule beside it. Same
   * provider, different machine, and until now nothing watched it.
   */
  { origin: "https://storybuilding.standpoint.ch", from: "/", want: "/storybuilding/" },

  /*
   * ⚠ Block 3b — the case-study PDFs. CHECKING THEM IS NOT ENDORSING THEM.
   * John ruled on 13 August that no redirects would be written for these; they
   * were found live on the server on 19 August anyway. His instruction: do not
   * add new ones, but assert the ones that are there, because a live rule
   * nothing asserts can break silently and nobody learns. If he later decides
   * they should go, delete the rules AND these four lines together.
   */
  { from: "/wp-content/uploads/2025/09/Storybuilding-Case-Study-CertCare.pdf", want: "/case-studies/certcare/" },
  { from: "/wp-content/uploads/2025/09/Storybuilding-Case-Study-GoEko.pdf", want: "/case-studies/goeko/" },
  { from: "/wp-content/uploads/2025/09/Storybuilding-Case-Study-fAIcon.pdf", want: "/case-studies/faicon/" },
  { from: "/wp-content/uploads/2025/09/Storybuilding-Case-Study-Finbed.pdf", want: "/case-studies/finbed/" },
];

/*
 * ⚠ A RATCHET, NOT A CONSTANT — see checkSitemap. RAISE THIS when pages are
 * added; it exists to catch pages disappearing, which has never once been
 * intentional.
 *
 * 44 URLs were served on 2026-08-16. **69 at 16:16 on 2026-08-20. 94 at 17:16
 * THE SAME DAY** — twenty-five more inside one hour, from a different session
 * publishing the French interview pages.
 *
 * ⚠ THAT IS THE COST OF A RATCHET NOBODY RATCHETS, AND BOTH NUMBERS WERE FOUND
 * BY ACCIDENT: each surfaced only because the floor was temporarily set to 9999
 * to test an alert. The floor sat at 44 for four days while the real count was
 * 69, then the corrected 69 was stale within the hour. Nothing here notices a
 * floor drifting below the real count — the check is asymmetric by design, and
 * its blind side widens every time a page is published.
 *
 * ⚠⚠ SO THIS IS NOT A NUMBER TO SET ONCE. **Raising it is part of publishing
 * pages.** A red weekly run after a deliberate content change means raise the
 * floor; a red one after no change means find the missing pages.
 */
const SITEMAP_FLOOR = 94;

/*
 * ⚠⚠ NO LATENCY THRESHOLD IS SET, AND THAT IS A DECISION, NOT AN OVERSIGHT.
 *
 * The samples available when this was written were cold starts — 466 ms from
 * /api/health on 2026-08-16, 602 ms recorded on 2026-08-04. Setting a timeout
 * from a cold start is how a new monitor pages on a perfectly healthy system
 * during its first idle period, after which it is muted and worse than
 * nothing.
 *
 * So: timings are RECORDED on every run and asserted on by nothing. After a
 * week of warm samples, come back and set one from the data. Until then the
 * only latency rule is the hard fetch timeout below, which is set high enough
 * to mean "unreachable", not "slow".
 */
const FETCH_TIMEOUT_MS = 20_000;

/*
 * ⚠⚠ THE 250 ms CONNECT LIMIT — Node's, not ours. Added 2026-09-24 [claim-b7e3].
 *
 * Node 22's fetch connects with "happy eyeballs" (autoSelectFamily): it tries
 * the first address, and if the TCP handshake has not completed within
 * autoSelectFamilyAttemptTimeout — DEFAULT 250 ms — it ABANDONS that attempt
 * and moves to the next address family. Both Infomaniak domains are dual
 * stack; GitHub's runners have no IPv6 route. So on any run where the IPv4
 * handshake from a US runner to Geneva takes more than a quarter of a second,
 * the IPv4 attempt is killed as ETIMEDOUT, the IPv6 one fails as ENETUNREACH,
 * and the probe reports a healthy site as down — in about 253 ms, 17 s before
 * FETCH_TIMEOUT_MS could ever fire.
 *
 * Observed: 2026-09-23 15:47 UTC, alert ping #977 — all three Infomaniak
 * targets "TIMEOUT [ETIMEDOUT, ENETUNREACH] ... failed after 253 ms", on the
 * first pass AND on the 60 s re-check, while HetrixTools (four locations, every
 * minute) saw no downtime at all at that time. The re-check cannot rescue this:
 * a slow route stays slow for a minute.
 *
 * The fix raises the per-family attempt to 5 s. Happy eyeballs still works —
 * a dead IPv4 path still falls through to IPv6 — it just stops treating a
 * quarter-second handshake as a dead path. Bundled fetch passes no timeout of
 * its own, so net.connect falls back to this process-wide default (checked in
 * the Node 22 source, net.js: `autoSelectFamilyAttemptTimeout ??= default`).
 * ⚠ Keep it well under FETCH_TIMEOUT_MS: two families × 5 s = 10 s < 20 s.
 */
const CONNECT_ATTEMPT_TIMEOUT_MS = 5_000;
net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
export { CONNECT_ATTEMPT_TIMEOUT_MS };

/*
 * Retries exist so a single dropped packet does not page. They are bounded and
 * COUNTED — attempts are printed on every run, because a target that quietly
 * needs three attempts every time is a degrading system, and averaging that
 * away into a green tick is how it stays unnoticed until it fails outright.
 */
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 4_000;

/*
 * ⚠⚠ THE RE-CHECK — ONE TRANSPORT FAILURE IS A SAMPLE, NOT AN OUTAGE. Added
 * 2026-09-11 [claim-e7a2], on John's go-ahead.
 *
 * The retries above cover about eight seconds. Every red fast run from 4 to
 * 11 September was the same shape: the three targets on Infomaniak's
 * 185.125.27.166 refused in 0 ms on all three attempts, scan.standpoint.ch on
 * Vercel was fine, and the NEXT run, about an hour later, was green. Each one
 * mailed John about an outage whose true length was somewhere between 8 s and
 * an hour — unmeasured. Seven of those in eleven days is the alert-fatigue
 * shape this repository argues against everywhere else.
 *
 * So a target that fails AT THE TRANSPORT LAYER is fetched once more, a minute
 * later, before the run is allowed to go red:
 *
 *   - recovered  → the run is judged on the second answer. It still leaves a
 *                  trace: the log says so, and the healthchecks CLEAR ping
 *                  carries a body naming the blip, so the events list keeps a
 *                  record without anybody being mailed.
 *   - still down → the run goes red, and `observed` carries BOTH failures, so
 *                  the alert says "refused, and still refused 60 s later".
 *
 * ⚠ ONLY transport failures (status 0) are re-checked. A 503, a staging build,
 * a missing marker — those are answers the server actually gave, and waiting a
 * minute to hear them again would only delay a real alert.
 *
 * ⚠ The re-check uses ONE attempt, not three. The first pass already retried;
 * the point here is a second sample a minute later, and keeping it to one
 * attempt bounds the worst case (every target timing out twice) under the job's
 * timeout-minutes. If you raise CONFIRM_DELAY_MS, re-do that arithmetic.
 *
 * ⚠ What this does NOT do: say how long the host was really gone. It narrows
 * "8 s to an hour" to "8 s to about a minute" (recovered) or "at least a minute"
 * (still down). That is the question John can act on; the exact length is not.
 */
const CONFIRM_DELAY_MS = 60_000;
const CONFIRM_ATTEMPTS = 1;

/*
 * ⚠⚠ ONE UNREACHABLE HOST IS ONE OBSERVATION, NOT TWENTY. Added 2026-12-31
 * [claim-9d1f].
 *
 * The daily runs of 16 and 17 December were not red — they were CANCELLED.
 * Infomaniak was dropping packets from the runner, and the daily suite fetches
 * about twenty-six URLs on that one server. Each one spent three 5 s connect
 * attempts plus two 4 s retry pauses, then a one-minute re-check, and GitHub
 * killed the job at timeout-minutes. A killed job runs no further step: no
 * alert body, no annotation, no dead-man ping. The worst Infomaniak moment of
 * the month produced the least information — the exact shape this repository
 * exists to remove, and the open item "daily can outrun timeout-minutes"
 * (2026-09-11) happening for real.
 *
 * So once a fetch fails at the CONNECTION level — the server never answered,
 * or its name never resolved — every later URL on the same hostname in the same
 * pass is marked unreachable without touching the network. The re-check a
 * minute later starts fresh: if the host answers, the skipped URLs are fetched
 * normally then.
 *
 * ⚠ CONNECTION-LEVEL ONLY. A whole-request timeout (TimeoutError), a reset
 * mid-response or a TLS failure can belong to ONE path — a slow PHP endpoint, a
 * broken redirect target — and skipping the host's other URLs on that evidence
 * would hide answers the server is perfectly able to give.
 */
const HOST_LEVEL_CODES = new Set([
  "ECONNREFUSED", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL",
]);

const hostOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

/* The class a transport failure was given — the first word of its description. */
const transportKlass = (response) => String(response?.transportError ?? "").match(/^[A-Z]+(?: CAUSE)?/)?.[0] ?? "NO CAUSE";

/*
 * Real failures carry `transportCodes`; canned ones in tests carry only the
 * prose, so the codes are read back out of it as a fallback.
 */
export function hostLevelFailure(response) {
  if (!response || response.status !== 0) return false;
  const codes = response.transportCodes ?? String(response.transportError ?? "").match(/\b(?:E[A-Z]+|UND_ERR_[A-Z_]+)\b/g) ?? [];
  return codes.some((code) => HOST_LEVEL_CODES.has(code));
}

/*
 * The stand-in for a fetch that was not made. It keeps the class of the
 * failure it inherits (so strikes and alerts treat it like the real one) and
 * says in words that it was NOT attempted — a skipped URL must never read as
 * if it had been tried and failed on its own.
 */
function skippedResponse(host, down) {
  const klass = transportKlass(down);
  const brief = down.transportBrief ?? down.transportError;
  return {
    status: 0,
    body: "",
    ms: 0,
    attempts: 0,
    skipped: true,
    transportCodes: down.transportCodes,
    transportError: `${klass} — not attempted: ${host} was already unreachable earlier in this pass (${brief})`,
    transportBrief: `${klass} — not attempted, ${host} already unreachable`,
  };
}

/*
 * ⚠⚠ TWO STRIKES FOR INFOMANIAK, BECAUSE INFOMANIAK SAID SO. Added 2026-12-31
 * [claim-9d1f], on John's go-ahead.
 *
 * Asked about the December failures, Infomaniak's helpdesk answered (31 Dec):
 * GitHub's runners use Microsoft Azure addresses shared with a great deal of
 * automated and malicious traffic, so their security systems TEMPORARILY block
 * some of those addresses; it is not geographic filtering and not a permanent
 * block of Azure; and on shared hosting nothing can be whitelisted.
 *
 * That matches the record: 11 red fast runs from 16 to 20 December, every one
 * a connection timeout on 185.125.27.166, every one green on the next run, and
 * the sites loading normally from Geneva at the same moments. Each one mailed
 * John about an outage that a visitor never saw.
 *
 * So a CONNECTION failure on an Infomaniak host is held quietly the first time
 * and pages on the next consecutive run. A held failure is printed, recorded on
 * the healthchecks CLEAR ping (event log, no mail) and annotated as a notice —
 * it is never simply dropped.
 *
 * ⚠ WHAT IS NOT HELD, EVER: an HTTP status the server actually sent, a wrong
 * body, a DNS or TLS failure (those are configuration, not a firewall), and
 * anything on a host outside this list — scan.standpoint.ch is on Vercel and
 * pages on the first failure exactly as before.
 *
 * ⚠ THE COST, STATED: a real Infomaniak outage now reaches John one run later
 * — about an hour on the fast suite.
 *
 * ⚠ WARNINGS WAIT LONGER. A warning-level check that cannot connect (in
 * practice the storybuilding.standpoint.ch redirect, unreachable from GitHub on
 * 19-21 and 28-29 December while it answered from Geneva) is held until SEVEN
 * consecutive runs — a week of daily runs. Before this, each one turned the
 * daily run red, which knocked the daily dead-man's switch into DOWN, where it
 * can no longer warn that the probe itself has stopped. Seven, not "never": a
 * redirect that is truly gone still surfaces, a week later.
 */
export const INFOMANIAK_HOSTS = new Set(["standpoint.ch", "chartingyourretirementjourney.com", "storybuilding.standpoint.ch"]);
const HOLDABLE_CLASSES = new Set(["TIMEOUT", "REFUSED", "RESET", "UNREACHABLE"]);
export const STRIKES_TO_PAGE = { [PAGE]: 2, [WARN]: 7 };

/* ------------------------------------------------------------------------ *
 * Suites
 * ------------------------------------------------------------------------ */

/*
 * ⚠ WHY WARNINGS ARE A CADENCE DECISION AND NOT A LOG LINE.
 *
 * The obvious design is one suite that prints warnings and exits 0. It is
 * wrong, and it is wrong in this estate's own signature way: a warning that
 * only reaches a log reaches nobody. The audit registry failed into exactly
 * that shape for nineteen days — non-blocking by design, correct by design,
 * reported to one line of chat and then nowhere.
 *
 * So a warning turns a run RED. It just does not turn ninety-six runs a day
 * red: `fast` filters warnings out, `daily` does not. One red daily run per
 * day until it is fixed is loud enough to act on and quiet enough not to mute.
 */
const SUITES = {
  /*
   * ⚠ cyrjHome is in FAST; cyrjWorksheet is not. The homepage catches the
   * outage class this site has actually had — a staging build or the WordPress
   * rollback served over production, both of which render perfectly — and that
   * wants hourly eyes. The worksheet fetch pulls ~99 KB and its failure mode is
   * slow-moving, so daily is enough; putting it in fast would multiply the
   * bandwidth by twenty-four to shorten a detection window that nothing else
   * depends on.
   */
  /*
   * ⚠ notFoundEn is PAGE severity but is NOT in `fast`, and that is a cadence
   * decision rather than a severity one. Its failure mode is a hand edit to a
   * server file — an event with a person attached, not a drift that happens at
   * 3am — so a detection window of a day is the right size, and putting it in
   * fast would add 24 requests a day to shorten a window nothing depends on.
   */
  fast: { severities: [PAGE], checks: ["home", "availability", "scanHealth", "cyrjHome"] },
  daily: {
    severities: [PAGE, WARN],
    checks: ["home", "robots", "availability", "scanHealth", "cyrjHome", "cyrjWorksheet", "notFoundEn", "notFoundFr", "redirects"],
  },
  weekly: {
    severities: [PAGE, WARN],
    checks: [
      "home", "robots", "availability", "scanHealth", "sitemap", "hidden",
      "cyrjHome", "cyrjWorksheet", "notFoundEn", "notFoundFr", "redirects",
    ],
  },
};

/* ------------------------------------------------------------------------ *
 * Fetching
 * ------------------------------------------------------------------------ */

/*
 * ⚠ `follow` IS AN ARGUMENT BECAUSE A REDIRECT CHECK CANNOT USE THE DEFAULT.
 * With redirect:"follow" the 301 is invisible — fetch reports the FINAL 200 and
 * the intermediate hop is gone, so "301 to the right place" and "meta-refresh
 * HTML that happens to end up there" are the same observation. astro.config.mjs
 * emits exactly those meta-refresh pages for these same slugs, and they pass no
 * signal to a search engine, so telling them apart is the entire job.
 */
async function fetchOnce(url, { follow = true, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const started = Date.now();
  const response = await fetch(url, {
    redirect: follow ? "follow" : "manual",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      /*
       * Named so that a spike in the server logs is attributable, and so that
       * probe traffic can be excluded from analytics if it ever needs to be.
       */
      "User-Agent": "standpoint-monitors/1.0 (+https://github.com/standpoint/standpoint-monitors)",
      /* Never let a CDN or an intermediary answer on the origin's behalf. */
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    },
  });
  const body = await response.text();
  return {
    status: response.status,
    body,
    location: response.headers.get("location"),
    ms: Date.now() - started,
  };
}

export async function fetchWithRetry(url, options = {}) {
  const { attempts = ATTEMPTS, retryDelayMs = RETRY_DELAY_MS, ...fetchOptions } = options;
  let lastError;
  /*
   * How long each failed attempt took to fail is recorded, not discarded. It
   * is half the diagnosis on its own: 0–50 ms is a refusal or a reset at the
   * door, ~20 000 ms is the timeout, and the two want different people.
   * Until 2026-09-11 a transport failure reported `0 ms` — a constant, which
   * read like a measurement.
   */
  const failedAfterMs = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const started = Date.now();
    try {
      const result = await fetchOnce(url, fetchOptions);
      return { ...result, attempts: attempt };
    } catch (error) {
      lastError = error;
      failedAfterMs.push(Date.now() - started);
      if (attempt < attempts) await sleep(retryDelayMs);
    }
  }
  /*
   * ⚠ A TRANSPORT FAILURE IS REPORTED AS status 0 WITH THE REASON ATTACHED,
   * never swallowed into a generic failure. DNS failure, TLS failure, timeout
   * and connection-refused are four different problems with four different
   * fixes, and collapsing them costs a diagnosis every time.
   *
   * ⚠⚠ THAT PARAGRAPH WAS FALSE FROM 2026-08-16 TO 2026-09-11, directly above
   * the line that broke it: `String(lastError?.message || lastError)`. Node's
   * fetch is undici, and EVERY transport failure it throws is the same
   * `TypeError: fetch failed` — the real reason lives in `error.cause`. So
   * `.message` was the one property guaranteed to be identical for all four
   * classes. Five incidents, five copies of "fetch failed", and nothing tested
   * what the string was (found 2026-09-08, fixed 2026-09-11 [claim-e7a2]).
   * report.test.mjs now fails if a REAL undici failure describes itself as
   * "fetch failed", which is the only thing that stops this shipping again.
   */
  const described = describeTransportError(lastError);
  return {
    status: 0,
    body: "",
    ms: failedAfterMs.at(-1) ?? 0,
    attempts,
    transportClass: described.klass,
    /* The raw codes, so the run can tell a host-level failure from a per-URL one without re-parsing prose. */
    transportCodes: described.codes,
    transportError: `${described.text} · ${attempts} attempt(s), failed after ${failedAfterMs.join("/")} ms`,
    /* The same facts without the prose — used where a second failure is appended to a first. */
    transportBrief: `${described.klass}${described.codes.length ? ` [${described.codes.join(", ")}]` : ""} · ${attempts} attempt(s), failed after ${failedAfterMs.join("/")} ms`,
  };
}

/*
 * Ordered by PRIORITY, not alphabetically, because one failure can carry
 * several codes. Happy-eyeballs on a dual-stack host throws an AggregateError
 * holding one error per address family — and both Infomaniak domains ARE dual
 * stack, while GitHub's runners have no IPv6 route. So "ECONNREFUSED on v4 +
 * ENETUNREACH on v6" is a REFUSAL (the v6 half is the runner's own limitation,
 * present on every run); reading it as UNREACHABLE would blame the network.
 * The owner column is the point: each class goes to someone different.
 */
const TRANSPORT_CLASSES = [
  ["DNS", /^(ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL|ENODATA|ESERVFAIL)$/, "the name did not resolve — ENOTFOUND points at the DNS zone or registrar; EAI_AGAIN is a temporary resolver failure, often the runner's own"],
  ["TLS", /^(CERT_|ERR_TLS|ERR_SSL|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|HOSTNAME_MISMATCH)/, "the TLS handshake failed — the certificate or its chain"],
  ["REFUSED", /^ECONNREFUSED$/, "the host refused the connection — the web host or its firewall"],
  ["RESET", /^(ECONNRESET|EPIPE|ECONNABORTED|UND_ERR_SOCKET|UND_ERR_CLOSED)$/, "the host opened the connection and dropped it — the web host or its firewall"],
  ["TIMEOUT", /^(TimeoutError|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/, "no answer in time — host overloaded, or packets silently dropped"],
  ["UNREACHABLE", /^(ENETUNREACH|EHOSTUNREACH|EADDRNOTAVAIL|ENETDOWN|EHOSTDOWN)$/, "no route to the host — the network between the runner and the host"],
];

/*
 * Walks the WHOLE cause graph — `cause` links and `AggregateError.errors` —
 * collecting every string `code` and every message other than undici's
 * wrapper. Bounded by a node count, because neither a cause chain nor an
 * errors array is guaranteed to be finite or acyclic.
 *
 * Pure, and exported, so the tests can feed it both hand-built chains and
 * REAL errors thrown by this Node's fetch.
 */
export function describeTransportError(error, { maxNodes = 16 } = {}) {
  const codes = [];
  const messages = [];
  const seen = new Set();
  const queue = [error];

  while (queue.length && seen.size < maxNodes) {
    const node = queue.shift();
    if (node === null || node === undefined || seen.has(node)) continue;
    seen.add(node);
    if (typeof node !== "object") {
      const text = String(node).trim();
      if (text && !messages.includes(text)) messages.push(text);
      continue;
    }
    /*
     * A timeout from AbortSignal.timeout() is a DOMException whose `code` is
     * the NUMBER 23 — meaningless — so its `name` stands in for a code.
     */
    const code =
      typeof node.code === "string" && node.code
        ? node.code
        : node.name === "TimeoutError" || node.name === "AbortError"
          ? node.name
          : null;
    if (code && !codes.includes(code)) codes.push(code);

    const message = typeof node.message === "string" ? node.message.replace(/\s+/g, " ").trim() : "";
    if (message && message !== "fetch failed" && !messages.includes(message)) messages.push(message);

    if (Array.isArray(node.errors)) queue.push(...node.errors);
    if ("cause" in node) queue.push(node.cause);
  }

  const match = TRANSPORT_CLASSES.find(([, pattern]) => codes.some((c) => pattern.test(c)));
  const klass = match ? match[0] : codes.length ? "UNCLASSIFIED" : "NO CAUSE";
  const hint = match
    ? match[2]
    : codes.length
      ? "a code this probe does not know yet — add it to TRANSPORT_CLASSES"
      : "the error carried no code and no cause — nothing to go on; this is itself worth reporting";

  let detail = messages.join(" | ") || String(error?.message || error || "no message");
  if (detail.length > 300) detail = `${detail.slice(0, 297)}...`;

  return {
    klass,
    codes,
    text: `${klass}${codes.length ? ` [${codes.join(", ")}]` : ""} ${detail} — ${hint}`,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------------ *
 * The run
 * ------------------------------------------------------------------------ */

/*
 * One pass over a suite. `fetchUrl(key, url, options)` is the only way it
 * touches the network, so the same checks can run against live fetches (first
 * pass), against a mix of remembered answers and fresh re-fetches (the
 * re-check), or against canned responses in a test.
 */
async function runPass(suite, fetchUrl) {
  const wanted = new Set(suite.checks);
  const results = [];
  const timings = [];

  const get = async (key) => {
    const response = await fetchUrl(key, TARGETS[key]);
    timings.push({ key, ms: response.ms, attempts: response.attempts, status: response.status, rechecked: response.rechecked, skipped: response.skipped });
    return response;
  };

  /*
   * A failure caused by a connection that never happened carries WHERE and WHAT
   * KIND, so the strike rule can tell "Infomaniak dropped the runner" from "the
   * page is wrong" without parsing the note. Checks stay pure; the tag is added
   * here, where the response and its URL are both in hand.
   */
  const tagged = (key, response, checkResults) => {
    if (response.status !== 0) return checkResults;
    const transport = { host: hostOf(TARGETS[key]), klass: transportKlass(response) };
    return checkResults.map((r) => (r.ok ? r : { ...r, transport }));
  };
  const check = async (key, fn, extra) => {
    const response = await get(key);
    results.push(...tagged(key, response, extra === undefined ? fn(response) : fn(response, extra)));
  };

  if (wanted.has("home")) await check("home", checkHomepage);
  if (wanted.has("robots")) await check("robots", checkRobots);
  if (wanted.has("availability")) await check("availability", checkAvailability);
  if (wanted.has("scanHealth")) await check("scanHealth", checkScanHealth);
  if (wanted.has("cyrjHome")) await check("cyrjHome", checkCyrjHome);
  if (wanted.has("cyrjWorksheet")) await check("cyrjWorksheet", checkCyrjWorksheet);

  if (wanted.has("notFoundEn")) await check("notFoundEn", checkNotFoundEn, { url: TARGETS.notFoundEn });
  if (wanted.has("notFoundFr")) await check("notFoundFr", checkNotFoundFr, { url: TARGETS.notFoundFr });

  /*
   * ⚠ TWO REQUESTS PER RULE, AND BOTH ARE LOAD-BEARING. The unfollowed one
   * proves it is a real 301 to the right target; the followed one proves that
   * target is not itself dead. A 301 to a 404 is worse than no redirect at all
   * — it tells four answer engines that a specific page is the successor to the
   * old one — and it is invisible to either half alone.
   */
  if (wanted.has("redirects")) {
    const observations = [];
    for (const rule of REDIRECT_RULES) {
      /*
       * ⚠ `origin` is optional and defaults to the live site, so the eighteen
       * path rules are untouched. It exists because one rule lives on a
       * different HOST — see the storybuilding entry above — and a rule table
       * that could only express paths would have quietly excluded the one
       * redirect served by machinery nobody controls.
       */
      const url = `${rule.origin ?? liveOrigin()}${rule.from}`;
      const first = await fetchUrl(`redirect ${rule.from}`, url, { follow: false });
      timings.push({ key: `redirect ${rule.from}`, ms: first.ms, attempts: first.attempts, status: first.status, rechecked: first.rechecked, skipped: first.skipped });
      if (first.transportError) {
        observations.push({ ...rule, transportError: first.transportError, transport: { host: hostOf(url), klass: transportKlass(first) } });
        continue;
      }
      /*
       * Only follow when the first hop already looks right. Following a 404
       * costs a request and tells us nothing we do not already know.
       */
      let finalStatus = null;
      if (first.status === 301) {
        const followed = await fetchUrl(`redirect ${rule.from} (followed)`, url);
        finalStatus = followed.transportError ? 0 : followed.status;
      }
      observations.push({ ...rule, status: first.status, location: first.location, finalStatus });
    }
    /*
     * checkRedirects returns one failure per broken rule but does not say which
     * observation it came from, so the transport tag is matched back by the
     * note it writes for an unreachable rule. ⚠ If that note's wording changes
     * in checks.mjs, this match stops tagging — and strikes.test.mjs fails, which
     * is what it is there for.
     */
    const unreachableNote = (o) => `${o.origin ?? ""}${o.from} could not be reached.`;
    const byNote = new Map(observations.filter((o) => o.transport).map((o) => [unreachableNote(o), o.transport]));
    results.push(...checkRedirects(observations).map((r) => (!r.ok && byNote.has(r.note) ? { ...r, transport: byNote.get(r.note) } : r)));
  }

  /*
   * The sitemap is fetched once and its URL list is handed to the hidden-page
   * check, so the two can never disagree about what the sitemap contained —
   * two fetches a second apart could.
   */
  let sitemapUrls = [];
  if (wanted.has("sitemap") || wanted.has("hidden")) {
    const sitemap = await get("sitemap");
    sitemapUrls = [...sitemap.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
    if (wanted.has("sitemap")) results.push(...tagged("sitemap", sitemap, checkSitemap(sitemap, { floor: SITEMAP_FLOOR })));
  }
  if (wanted.has("hidden")) await check("hidden", checkHiddenPage, { sitemapUrls, url: TARGETS.hidden });

  return { results, timings };
}

const cacheKey = (url, options = {}) => `${options.follow === false ? "manual" : "follow"} ${url}`;

/*
 * The run is one pass, plus — only if something failed at the transport layer
 * — a second pass a minute later in which every answer that DID arrive is
 * reused verbatim and only the failed fetches are made again. Reusing the good
 * answers is deliberate: re-fetching them would double the traffic and could
 * turn a green check red for a reason unrelated to the one being re-checked.
 *
 * The injectable parameters exist for report.test.mjs, which proves the
 * re-check logic against canned responses and a sleep that returns at once.
 */
export async function run(
  suiteName,
  { fetchImpl = fetchWithRetry, sleepImpl = sleep, confirmDelayMs = CONFIRM_DELAY_MS, log = console.log } = {},
) {
  const suite = SUITES[suiteName];
  if (!suite) throw new Error(`Unknown suite '${suiteName}'. Expected one of: ${Object.keys(SUITES).join(", ")}`);
  const allowed = new Set(suite.severities);

  const firstSeen = new Map();
  /* Hosts that failed at the connection level in this pass — see HOST_LEVEL_CODES. */
  const downFirst = new Map();
  const first = await runPass(suite, async (key, url, options = {}) => {
    const host = hostOf(url);
    let response;
    if (downFirst.has(host)) {
      response = skippedResponse(host, downFirst.get(host));
      log(`  ⤼ ${key}: not attempted — ${host} already unreachable in this pass`);
    } else {
      response = await fetchImpl(url, options);
      if (response.transportError) {
        log(`  ✗ ${key}: transport failure after ${response.attempts} attempts — ${response.transportError}`);
      }
      if (hostLevelFailure(response)) downFirst.set(host, response);
    }
    firstSeen.set(cacheKey(url, options), { key, response });
    return response;
  });

  const suspects = [...firstSeen.values()].filter(({ response }) => response.status === 0);
  if (suspects.length === 0) return { ...first, allowed, recovered: [] };

  const delayS = Math.round(confirmDelayMs / 1000);
  log(
    `  ↻ ${suspects.length} target(s) failed at the transport layer — re-checking them once in ${delayS} s ` +
      `before calling it an outage: ${suspects.map((s) => s.key).join(", ")}`,
  );
  await sleepImpl(confirmDelayMs);

  const recovered = [];
  const downSecond = new Map();
  const second = await runPass(suite, async (key, url, options = {}) => {
    const seen = firstSeen.get(cacheKey(url, options));
    if (seen && seen.response.status !== 0) return seen.response;
    if (!seen) return fetchImpl(url, options);

    /*
     * The re-check short-circuits too, independently of the first pass: the
     * host gets a fresh chance, and only a fresh connection failure closes it
     * again for the rest of the re-check.
     */
    const host = hostOf(url);
    if (downSecond.has(host)) {
      const skipped = skippedResponse(host, downSecond.get(host));
      return {
        ...skipped,
        rechecked: true,
        transportError: `${skipped.transportError}; and ${delayS} s earlier: ${seen.response.transportBrief ?? seen.response.transportError}`,
      };
    }

    const response = await fetchImpl(url, { ...options, attempts: CONFIRM_ATTEMPTS });
    if (response.status !== 0) {
      /*
       * ⚠ A URL that was only SKIPPED in the first pass did not "recover" — it
       * was never tried. Recording it as a blip would invent an event.
       */
      if (!seen.response.skipped) {
        recovered.push({ key, url, status: response.status, firstError: seen.response.transportError });
        log(`  ↻ ${key}: answered HTTP ${response.status} on the re-check ${delayS} s later — first pass: ${seen.response.transportError}`);
      }
      return { ...response, rechecked: true };
    }
    if (hostLevelFailure(response)) downSecond.set(host, response);
    log(`  ✗ ${key}: STILL failing ${delayS} s later — ${response.transportError}`);
    return {
      ...response,
      rechecked: true,
      transportError: `${response.transportError}; and ${delayS} s earlier: ${seen.response.transportBrief ?? seen.response.transportError}`,
    };
  });

  return { ...second, allowed, recovered };
}

/*
 * The strike rule — see INFOMANIAK_HOSTS. Pure: it takes the outcome of a run
 * and the memory left by the previous run, and returns the outcome with held
 * failures marked plus the memory to leave for the next run. The CLI does the
 * file I/O; the tests feed it plain objects.
 *
 * ⚠⚠ MISSING MEMORY PAGES, IT NEVER HOLDS. If the previous run's state cannot
 * be read — first run after deploy, cache evicted, cache step broken — every
 * failure pages exactly as it did before this rule existed, and the log says
 * the memory was missing. The tempting default (no memory = first strike =
 * hold) has a state where caching is silently broken and NOTHING on an
 * Infomaniak host ever pages again, while every run looks green. A strike rule
 * that can only fail toward the old behaviour cannot fail silent.
 *
 * "Consecutive" means the host also failed on THE IMMEDIATELY PREVIOUS run that
 * left memory: a host that failed, recovered, and failed again starts over.
 */
export function applyStrikes(outcome, previous, { now = new Date().toISOString() } = {}) {
  const known =
    previous !== null &&
    typeof previous === "object" &&
    previous.version === 1 &&
    typeof previous.lastRunAt === "string" &&
    previous.hosts !== null &&
    typeof previous.hosts === "object";

  const holdable = (r) =>
    !r.ok && r.transport && INFOMANIAK_HOSTS.has(r.transport.host) && HOLDABLE_CLASSES.has(r.transport.klass);

  const hosts = {};
  for (const host of new Set(outcome.results.filter(holdable).map((r) => r.transport.host))) {
    const before = known ? previous.hosts[host] : undefined;
    const consecutive = Boolean(before && before.lastAt === previous.lastRunAt && Number.isInteger(before.strikes));
    hosts[host] = {
      strikes: consecutive ? before.strikes + 1 : 1,
      firstAt: consecutive ? before.firstAt : now,
      lastAt: now,
    };
  }

  const results = outcome.results.map((r) => {
    if (!holdable(r)) return r;
    const { strikes, firstAt } = hosts[r.transport.host];
    const need = STRIKES_TO_PAGE[r.severity] ?? STRIKES_TO_PAGE[PAGE];
    if (known && strikes < need) return { ...r, held: true, strikes, need };
    return {
      ...r,
      strikes,
      need,
      observed: known
        ? `${r.observed} · unreachable on ${strikes} consecutive runs since ${firstAt}`
        : `${r.observed} · (strike memory missing, so paging at once as before the two-strike rule)`,
    };
  });

  return {
    ...outcome,
    results,
    strikeMemory: known ? "loaded" : "missing",
    nextStrikeState: { version: 1, lastRunAt: now, hosts },
  };
}

/* Held failures the suite would otherwise act on. Shared by report, alert and clear bodies. */
const heldOf = ({ results, allowed }) => results.filter((r) => !r.ok && r.held && allowed.has(r.severity));

const heldLine = (r) =>
  `${r.severity === PAGE ? "PAGE" : "WARN"}  ${r.id}: ${r.note} — held, strike ${r.strikes} of ${r.need} ` +
  `(${r.transport.host} unreachable from the runner; pages if still unreachable on run ${r.need})`;

/* ------------------------------------------------------------------------ *
 * Annotations — getting the diagnosis into the alert itself
 * ------------------------------------------------------------------------ */

/*
 * ⚠⚠ THE FAILURE MAIL DOES NOT CARRY THE DIAGNOSIS, AND THAT WAS FOUND BY
 * RUNNING A DELIBERATE FAILURE RATHER THAN BY READING THE CODE.
 *
 * On 2026-08-16 the sitemap floor was set to 9999 on purpose to prove the
 * alert path worked. It did: the mail arrived. But all it said was "All jobs
 * have failed" and "Failed in 7 seconds". The actual answer —
 *
 *     Sitemap has LOST pages — 44 URLs, floor is 9999
 *
 * — was one click away, in the run log, behind a login, on a phone, at night.
 * Every failure line in checks.mjs was written to name expected-vs-observed
 * precisely so an alert would not cost a debugging session to interpret, and
 * the notification dropped exactly that part.
 *
 * GitHub *does* surface workflow annotations in the failure notification. So
 * the same three facts are emitted a second time as `::error::` / `::warning::`
 * workflow commands. The console lines above are for a human reading the log;
 * these are for the mail.
 *
 * ⚠ EMITTED UNCONDITIONALLY, NOT GATED ON `GITHUB_ACTIONS`. The tidier version
 * checks the environment and stays quiet locally. That version has a state in
 * which the annotations are silently off — a mistyped env name, a `act` run, a
 * future workflow that clears the environment — and it reports exactly like the
 * working one, which is this repository's signature bug. Outside Actions these
 * lines are merely two extra lines of text; inside it there is no branch that
 * can be wrong. Local noise is a cheaper price than a silent fallback.
 */

/*
 * Escaping is not decoration: an unescaped newline TRUNCATES the annotation at
 * that point, so the observed value — the whole reason for this — is the part
 * that would go missing. Data and properties escape differently; `:` and `,`
 * matter only inside the property list, where they are the delimiters.
 */
const escapeData = (value) =>
  String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

const escapeProperty = (value) =>
  escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");

/*
 * ⚠ A MISSING `observed` IS NAMED, NEVER RENDERED AS "undefined". Both the
 * annotation and the healthchecks body exist to carry the observed value; a
 * check that forgot to record one is a defect in that check, and the alert
 * should say so rather than print a word that reads like a value.
 *
 * Shared by both paths deliberately — two copies of this rule would drift, and
 * the one that drifted would be the one nobody was reading at the time.
 */
export const observedOf = (failure) =>
  failure.observed === undefined || failure.observed === null || failure.observed === ""
    ? "(NOT RECORDED — this check failed without an observed value, which is a defect in the check)"
    : failure.observed;

export function annotation(failure, suiteName) {
  const isPage = failure.severity === PAGE;
  const observed = observedOf(failure);

  const title = escapeProperty(`${isPage ? "PAGE" : "WARN"} ${failure.id} · suite ${suiteName}`);
  const message = escapeData(`${failure.note}\nobserved: ${observed}`);
  return `::${isPage ? "error" : "warning"} title=${title}::${message}`;
}

/* ------------------------------------------------------------------------ *
 * Reporting
 * ------------------------------------------------------------------------ */

/*
 * ⚠ EVERY FAILURE LINE NAMES THREE THINGS: what was checked, what was
 * expected, and WHAT WAS ACTUALLY OBSERVED. An alert that says "check failed"
 * costs a debugging session per fire, and the observed value is usually the
 * whole diagnosis — `ticket=off` is not a symptom to investigate, it is the
 * answer.
 */
export function report({ results, timings, allowed, recovered = [], strikeMemory }, suiteName) {
  /* ⚠ A HELD failure is not a failure for the exit code — see applyStrikes. It is printed below, never dropped. */
  const failures = results.filter((r) => !r.ok && !r.held && allowed.has(r.severity));
  const held = heldOf({ results, allowed });
  const pages = failures.filter((r) => r.severity === PAGE);
  const warns = failures.filter((r) => r.severity === WARN);
  const passes = results.filter((r) => r.ok);

  console.log(`\nstandpoint-monitors · suite=${suiteName} · ${new Date().toISOString()}\n`);

  /*
   * ⚠ "EVERYTHING IS DOWN" ALMOST ALWAYS MEANS THE PROBE IS DOWN.
   *
   * Found while verifying this script rather than reasoned about in advance:
   * the first live run reported six simultaneous PAGE failures, and the estate
   * was entirely healthy — the runner simply had no direct egress. Six red
   * lines is a convincing picture of a catastrophe, and it was wrong.
   *
   * The tell is that standpoint.ch is on Infomaniak and scan.standpoint.ch is
   * on Vercel. Two unrelated providers failing in the same second is far less
   * likely than one runner losing its network. So when EVERY target fails at
   * the transport layer, the alert says so instead of letting the reader spend
   * the first ten minutes of an incident on the wrong system.
   *
   * ⚠ It still exits non-zero. "Probably our end" is not "ignore it" — a probe
   * that cannot reach anything is a probe that is not monitoring anything, and
   * that is exactly the silent state this repository exists to prevent.
   */
  const fetched = timings.length;
  const transportFailures = timings.filter((t) => t.status === 0).length;
  if (fetched > 1 && transportFailures === fetched) {
    console.log(
      `  ⚠ ALL ${fetched} TARGETS FAILED AT THE TRANSPORT LAYER — read this as the probe's own\n` +
        `    network before reading it as an outage. standpoint.ch (Infomaniak) and\n` +
        `    scan.standpoint.ch (Vercel) are different providers; simultaneous failure is\n` +
        `    implausible. Check the runner's egress, then confirm by hand:\n` +
        `      curl -sS -o /dev/null -w '%{http_code}\\n' https://standpoint.ch/\n`,
    );
    /*
     * ⚠ ANNOTATED FIRST, DELIBERATELY, BECAUSE IT CHANGES WHAT THE OTHER SIX
     * ANNOTATIONS MEAN. Without it the mail shows six red lines against six
     * different hosts — a convincing picture of a catastrophe, and wrong the one
     * time it actually happened. The reader spends the first ten minutes on the
     * wrong system, which is the exact cost these annotations exist to remove.
     *
     * ⚠ It is also the only annotation that does not correspond to a check, so
     * it is the first thing to delete if this ever needs trimming. Named here so
     * that deleting it is a decision rather than a discovery.
     */
    console.log(
      annotation(
        {
          id: "probe-egress",
          severity: PAGE,
          note: "ALL targets failed at the transport layer — read this as the probe's own network before reading it as an outage",
          observed:
            `${transportFailures} of ${fetched} targets unreachable. standpoint.ch (Infomaniak) and ` +
            `scan.standpoint.ch (Vercel) are different providers, so simultaneous failure is implausible. ` +
            `Check the runner's egress first.`,
        },
        suiteName,
      ),
    );
  }

  for (const pass of passes) console.log(`  ✓ ${pass.id}: ${pass.note}`);
  /*
   * A recovery is not a pass and not a failure, and it is printed as neither.
   * It is the record of a blip that the re-check absorbed — kept visible so
   * that a host which blips every night is noticed as a pattern long before
   * it becomes an outage.
   */
  for (const r of recovered) {
    console.log(`  ↻ ${r.key}: failed at the transport layer, then answered HTTP ${r.status} on the re-check`);
    console.log(`          first pass: ${r.firstError}`);
  }
  if (strikeMemory === "missing") {
    console.log(
      `  ⚠ STRIKE MEMORY MISSING — the previous run's state could not be read, so Infomaniak connection\n` +
        `    failures page at once this run, as they did before the two-strike rule. Expected on the first\n` +
        `    run after a deploy; on every run it means the cache step is broken.`,
    );
  }
  for (const r of held) {
    console.log(`  ⏸ ${heldLine(r)}`);
    console.log(`          observed: ${r.observed}`);
  }
  for (const failure of warns) {
    console.log(`  ⚠ WARN  ${failure.id}: ${failure.note}`);
    console.log(`          observed: ${failure.observed}`);
  }
  for (const failure of pages) {
    console.log(`  ✗ PAGE  ${failure.id}: ${failure.note}`);
    console.log(`          observed: ${failure.observed}`);
  }

  /*
   * ⚠ EMITTED AFTER the human-readable block and never instead of it. The two
   * audiences are different — the log is read by someone already looking, the
   * annotation reaches someone who is not — and collapsing them would mean
   * losing one to tidy up the other.
   *
   * ⚠ Only failures the suite actually ALLOWS are annotated, so `fast` cannot
   * annotate a warning it deliberately ignores. An annotation on a green run
   * would be a red mark on a passing job: the cadence rule that keeps `ticket:
   * off` from paging ninety-six times a day has to hold here too, or it is
   * defeated through the mail instead of through the exit code.
   */
  for (const failure of [...pages, ...warns]) console.log(annotation(failure, suiteName));
  /*
   * A held failure is annotated as a NOTICE: visible on the run page, not red,
   * so a green run that absorbed a strike still shows that it did.
   */
  for (const r of held) {
    console.log(
      `::notice title=${escapeProperty(`HELD ${r.id} · strike ${r.strikes} of ${r.need} · suite ${suiteName}`)}::` +
        escapeData(`${r.note}\nobserved: ${observedOf(r)}`),
    );
  }

  console.log(
    `\n  timings (recorded, NOT asserted on — no threshold until a week of warm samples exists):`,
  );
  for (const t of timings) {
    console.log(`    ${t.key}: HTTP ${t.status} in ${t.ms} ms, ${t.attempts} attempt(s)${t.rechecked ? " — on the re-check" : ""}`);
  }

  if (pages.length) {
    console.log(`\n✗ ${pages.length} PAGE failure(s), ${warns.length} warning(s).\n`);
    return 1;
  }
  if (warns.length) {
    console.log(`\n⚠ ${warns.length} warning(s), nothing broken for a visitor.\n`);
    return 2;
  }
  console.log(`\n✓ All ${passes.length} checks passed.\n`);
  return 0;
}

/* ------------------------------------------------------------------------ *
 * The alert channel — the only path proven to put the diagnosis in an inbox
 * ------------------------------------------------------------------------ */

/*
 * ⚠⚠ THIS EXISTS BECAUSE GITHUB'S MAIL CARRIES A COUNT, NOT THE TEXT.
 *
 * Measured 2026-08-20, twice, and the two results are the whole design:
 *
 *   GitHub failure mail    "All jobs have failed" · "Annotations 💬 3"
 *                          — the number of annotations. Not one word of them.
 *   healthchecks.io mail   a "Last Ping Body" heading with the POST body
 *                          printed verbatim underneath.
 *
 * ⚠ The healthchecks DOCS do not promise the second one. "Attaching Logs" says
 * the body is stored and points at the web UI's Events section; nothing in it
 * mentions notifications. It was tested against a throwaway check before any of
 * this was written, because the previous remedy in this file was believed on the
 * strength of a plausible sentence and turned out to be false. THE TEST IS THE
 * REASON THIS IS HERE, not the documentation.
 *
 * ⚠ PER-SUITE CHECKS, VIA SLUG URLS, AND THAT IS NOT AN AESTHETIC CHOICE.
 * With a single shared check, a weekly sitemap failure would alert — and then
 * the next fast run, up to an hour later, would post success and healthchecks
 * would mail "UP" while the sitemap was still short 25 pages. A recovery notice
 * for something that has not recovered is worse than no notice: it is the
 * green-while-blind shape, delivered by mail. Per-suite, a weekly failure stays
 * down until a WEEKLY run passes.
 *
 * Slug URLs mean one secret instead of three, and `create=1` means the checks
 * provision themselves on first ping. ⚠ Their PERIOD must then be set long by
 * hand — an auto-provisioned check defaults to one day, so the weekly one would
 * go down every day for the crime of being weekly. SETUP.md step 9 covers it.
 */
const ALERT_SLUG = (suiteName) => `standpoint-probe-${suiteName}`;

/*
 * The body is plain text on purpose. It is read in a mail client, on a phone,
 * by someone who was doing something else — not parsed.
 */
export function alertBody({ results, allowed }, suiteName, env = process.env) {
  const failures = results.filter((r) => !r.ok && !r.held && allowed.has(r.severity));
  const held = heldOf({ results, allowed });
  const lines = [];

  lines.push(`standpoint-monitors · suite ${suiteName} · ${failures.length} failure(s)`);
  lines.push("");

  for (const failure of failures) {
    lines.push(`${failure.severity === PAGE ? "PAGE" : "WARN"}  ${failure.id}: ${failure.note}`);
    lines.push(`      observed: ${observedOf(failure)}`);
  }
  /* Context, not the alert: what else this run saw but is still holding. */
  if (held.length) {
    lines.push("");
    lines.push(`also held (not yet paging):`);
    for (const r of held) lines.push(heldLine(r));
  }

  /*
   * The run URL earns its place: it turns "something is wrong" into one tap.
   * Built from the environment rather than hard-coded, and simply omitted when
   * absent — a local run has no run to link to, and inventing one would be worse
   * than saying nothing.
   */
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = env;
  if (GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID) {
    lines.push("");
    lines.push(`${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`);
  }

  return lines.join("\n");
}

/*
 * The body of a CLEAR ping. Empty when nothing happened, which is most runs;
 * otherwise one line per target that failed at the transport layer and then
 * answered on the re-check. healthchecks stores it against the OK event and
 * sends no mail for it — which is exactly the weight a blip deserves.
 */
export function clearBody({ recovered = [], results = [], allowed = new Set() }, suiteName) {
  /*
   * Since 2026-12-31 a clean run can also carry HELD failures (first strike on
   * an Infomaniak host). They go here so healthchecks' event list keeps a
   * record of every strike without anybody being mailed.
   */
  const held = heldOf({ results, allowed });
  if (recovered.length === 0 && held.length === 0) return "";
  const parts = [];
  if (recovered.length) parts.push(`after ${recovered.length} re-check(s)`);
  if (held.length) parts.push(`${held.length} failure(s) held`);
  const lines = [`standpoint-monitors · suite ${suiteName} · clean, ${parts.join(", ")}`, ""];
  for (const r of recovered) {
    lines.push(`RECOVERED  ${r.key}: answered HTTP ${r.status} on the re-check`);
    lines.push(`      first pass: ${r.firstError}`);
  }
  for (const r of held) {
    lines.push(`HELD  ${heldLine(r)}`);
    lines.push(`      observed: ${observedOf(r)}`);
  }
  return lines.join("\n");
}

/*
 * ⚠⚠ WHETHER A PING WAS ACCEPTED IS ITS OWN FUNCTION, AND THIS IS WHY.
 *
 * The first version of this rule read: "the body must start with OK". It was
 * written by applying this repository's founding principle — READ THE BODY, NOT
 * THE STATUS — and it was wrong, and it took all three suites down on their
 * first live run. The auto-provisioning ping that CREATES each check answers
 * `HTTP 201` with the body `Created`, so the guard rejected the one response
 * that meant everything had worked.
 *
 * ⚠ THE PRINCIPLE IS A STATEMENT ABOUT A PARTICULAR SERVICE, NOT A LAW OF HTTP.
 * It holds for `scan.standpoint.ch/api/health`, which answers 200 while broken.
 * It holds for healthchecks' UUID endpoints, which answer `200 OK (not found)`
 * for a check that does not exist. It does NOT hold for healthchecks' SLUG
 * endpoints, which return real status codes — 200, 201, 404, 409, 429 — where
 * the body adds nothing the status has not already said. Applying it as a law
 * produced a check that failed a correct response, which is the failure mode
 * that teaches people to work around checks.
 *
 * So: status decides, and the known lying bodies are rejected explicitly. Pure,
 * exported, and tested — the previous version could not be tested at all,
 * because it was buried inside a function that makes a network call.
 */
export function alertPingAccepted(status, body) {
  const text = String(body ?? "").trim();

  /*
   * The three phrases healthchecks returns behind a 200 when it has in fact
   * ignored the ping. Rejected by name rather than by pattern-guessing.
   */
  if (/not found/i.test(text)) return false;
  if (/rate limit/i.test(text)) return false;
  if (/ambiguous/i.test(text)) return false;

  /* 200 OK on an existing check, 201 Created on first contact. Both are real. */
  return status >= 200 && status < 300;
}

/*
 * ⚠ ASKED FOR AND MISSING IS A HARD FAILURE, exactly as with DEADMAN_URL and
 * for the same reason: a silent skip here means the diagnosis goes nowhere while
 * every run looks identical to one where it arrived.
 */
async function pingAlert(outcome, suiteName, code) {
  const key = process.env.HC_PING_KEY;
  if (!key) {
    console.error(
      "\n✗ --alert was requested but HC_PING_KEY is not set.\n" +
        "  Refusing to exit 0 on a probe whose diagnosis goes nowhere.\n" +
        "  Set the HC_PING_KEY repository secret, or drop the --alert flag deliberately.\n",
    );
    return false;
  }

  const base = `https://hc-ping.com/${key}/${ALERT_SLUG(suiteName)}`;
  const url = code === 0 ? `${base}?create=1` : `${base}/fail?create=1`;

  try {
    const response = await fetch(url, {
      method: "POST",
      /*
       * A failing run carries its diagnosis. A clean one clears the state —
       * and, since 2026-09-11, names any blip the re-check absorbed, so the
       * healthchecks events list keeps a record of transients with no mail.
       */
      body: code === 0 ? clearBody(outcome, suiteName) : alertBody(outcome, suiteName),
      signal: AbortSignal.timeout(10_000),
    });
    const text = (await response.text()).trim();
    console.log(`  alert channel (${code === 0 ? "clear" : "FAIL"}): HTTP ${response.status} ${text}`);
    if (!alertPingAccepted(response.status, text)) {
      console.error(
        `  ✗ alert channel did not accept the ping — HTTP ${response.status}, body: ${text.slice(0, 120)}\n` +
          `    404 means the ping key is wrong. 400 means the slug is malformed.\n` +
          `    A 200 saying "not found" means the key is valid but the check is not.`,
      );
      return false;
    }
    return true;
  } catch (error) {
    console.error(`  ✗ alert channel ping failed: ${error.message}`);
    return false;
  }
}

/* ------------------------------------------------------------------------ *
 * The dead-man's switch
 * ------------------------------------------------------------------------ */

/*
 * ⚠⚠ THE MISSING-SECRET CASE MUST BE LOUD, AND HERE IS WHY THAT IS THE WHOLE
 * POINT OF THE FEATURE.
 *
 * The natural way to write this is `if (!url) return;` — ping when configured,
 * skip quietly when not. That would reproduce, inside the very tool built to
 * prevent it, the exact bug that cost this estate nine days of a dead Bright
 * Data leg and nineteen days of a dead audit registry: A SILENT FALLBACK READS
 * EXACTLY LIKE A PASSING CHECK.
 *
 * Worse here than anywhere else, because the dead-man's switch is the thing
 * that notices when everything else stops. If the secret were absent, no ping
 * would ever be sent, healthchecks.io would alert once, and after that a
 * disabled or deleted workflow would be invisible forever while every run that
 * did happen looked green.
 *
 * So: asked for and missing is a hard failure with its own exit code.
 */
/*
 * ⚠⚠ ONE SWITCH PER SUITE, AND THE FALLBACK IS DELIBERATELY NOT GENERIC.
 *
 * Until 2026-08-31 this read a single hardcoded `DEADMAN_URL`, because only the
 * fast suite pinged. That stopped being adequate when GitHub's scheduler broke:
 * `probe-daily` ran 5–12 HOURS LATE on five consecutive days and NOTHING COULD
 * HAVE REPORTED IT. A suite that does not run emits no red run, no mail and no
 * missing ping — from outside, LATE and HEALTHY and DEAD are one observation.
 *
 * ⚠ The obvious implementation is a per-suite variable falling back to the old
 * `DEADMAN_URL` for any suite. THAT WOULD BE THE MASKING BUG, REINTRODUCED BY
 * THE FIX: a daily run with only `DEADMAN_URL` set would ping the FAST suite's
 * switch, keeping it green while the fast probe was dead — the precise failure
 * `probe-fast.yml`'s header forbids two suites from causing.
 *
 * So the fallback is scoped to `fast` ALONE, purely so the existing repository
 * secret keeps working. Every other suite must name its own variable or fail
 * hard, exactly as a missing secret has always failed here.
 */
export const deadmanEnvName = (suiteName) => `DEADMAN_URL_${suiteName.toUpperCase()}`;

export function resolveDeadmanUrl(suiteName, env = process.env) {
  const name = deadmanEnvName(suiteName);
  if (env[name]) return { url: env[name], name };
  /* Legacy compatibility, fast only — see the block above for why not all suites. */
  if (suiteName === "fast" && env.DEADMAN_URL) return { url: env.DEADMAN_URL, name: "DEADMAN_URL" };
  return { url: undefined, name };
}

async function pingDeadman(suiteName) {
  const { url, name } = resolveDeadmanUrl(suiteName);
  if (!url) {
    console.error(
      `\n✗ --deadman was requested for the ${suiteName} suite but ${name} is not set.\n` +
        "  Refusing to exit 0 on a probe whose liveness signal goes nowhere.\n" +
        `  Set the ${name} repository secret, or drop the --deadman flag deliberately.\n` +
        (suiteName === "fast"
          ? "  (The legacy DEADMAN_URL is still accepted for this suite only.)\n"
          : "  ⚠ DEADMAN_URL is NOT accepted here: it belongs to the fast suite, and pinging\n" +
            "     it from this one would keep that switch green while the fast probe was dead.\n"),
    );
    return false;
  }
  try {
    const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(10_000) });
    console.log(`  dead-man's switch pinged: HTTP ${response.status}`);
    return response.ok;
  } catch (error) {
    console.error(`  ✗ dead-man's switch ping failed: ${error.message}`);
    return false;
  }
}

/* ------------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------------ */

/*
 * ⚠ THE CLI IS GUARDED SO THAT IMPORTING THIS FILE DOES NOT FIRE A PROBE.
 *
 * Without the guard, `report` could not be unit-tested — importing the module
 * to reach it would run a live probe as a side effect — and an untestable
 * severity-to-exit-code mapping is exactly the kind of thing that silently
 * inverts. The same pattern, for the same reason, is used by
 * standpoint-website's scripts/assert-live-build.mjs.
 *
 * ⚠ This is NOT an escape hatch. There is no flag that makes a failing probe
 * exit 0, and none should ever be added: the publish gate next door records
 * why ("NO ESCAPE HATCH, DELIBERATELY"), and a monitor with an off switch is
 * a monitor that will be found switched off.
 */
const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCli) {
  const args = process.argv.slice(2);
  const suiteName = args.includes("--suite") ? args[args.indexOf("--suite") + 1] : "fast";
  const wantsDeadman = args.includes("--deadman");

  const wantsAlert = args.includes("--alert");

  /*
   * --strikes turns the two-strike rule on (fast and daily workflows). The
   * memory file is restored and saved by actions/cache around this step; see
   * the workflow. Without the flag the rule is OFF and nothing is held — the
   * weekly suite runs as it always did.
   */
  const wantsStrikes = args.includes("--strikes");
  const strikeFile = process.env.STRIKE_STATE_FILE || path.join(".state", `strikes-${suiteName}.json`);
  let previousStrikes = null;
  if (wantsStrikes) {
    try {
      previousStrikes = JSON.parse(fs.readFileSync(strikeFile, "utf8"));
    } catch (error) {
      console.log(`  strike memory: none read from ${strikeFile} (${error.code ?? error.name}: ${error.message.split("\n")[0]})`);
    }
  }

  let outcome = await run(suiteName);
  if (wantsStrikes) {
    outcome = applyStrikes(outcome, previousStrikes);
    /*
     * Written BEFORE the report and the pings, so no early exit added later can
     * skip it. A write failure is loud but changes nothing else: the next run
     * then finds no memory and pages as before, which is the safe side.
     */
    try {
      fs.mkdirSync(path.dirname(strikeFile), { recursive: true });
      fs.writeFileSync(strikeFile, `${JSON.stringify(outcome.nextStrikeState, null, 2)}\n`);
      console.log(`  strike memory: written to ${strikeFile} — ${Object.keys(outcome.nextStrikeState.hosts).length} host(s) on a strike`);
    } catch (error) {
      console.error(`  ✗ strike memory could NOT be written to ${strikeFile}: ${error.message} — the next run will page at once`);
    }
  }
  const code = report(outcome, suiteName);

  /*
   * ⚠ THE ALERT GOES FIRST, BEFORE THE DEAD-MAN'S SWITCH AND BEFORE THE EXIT.
   * It is the only leg that carries the diagnosis, so it is the one that must
   * not be skipped by an early return added later in a hurry.
   *
   * ⚠ A failed ALERT does not change the exit code on a FAILING run — the run is
   * already red and already mailing through GitHub. Overwriting a real code 1
   * with a delivery-plumbing 3 would hide which of the two things is broken.
   * On a CLEAN run there is nothing else to notice it, so it exits 3.
   */
  let alertDelivered = true;
  if (wantsAlert) {
    alertDelivered = await pingAlert(outcome, suiteName, code);
    if (!alertDelivered && code !== 0) {
      console.error("  ✗ …and the run itself failed. Two separate problems; fix the delivery one too.");
    }
  }

  /*
   * ⚠ PING ONLY ON A CLEAN RUN. A probe that pings while failing tells the
   * dead-man's switch it is healthy, which is the one lie that would make the
   * switch worse than absent.
   *
   * The consequence is deliberate and worth stating: a sustained failure will
   * ALSO trip the dead-man's switch once its grace period expires, on top of
   * the GitHub failure mail. That duplicate is accepted on purpose — it is the
   * only path that still alerts if GitHub's own notification mail is what is
   * broken.
   */
  if (wantsDeadman) {
    if (code === 0) {
      const pinged = await pingDeadman(suiteName);
      if (!pinged) process.exit(3);
    } else {
      console.log("  dead-man's switch NOT pinged — the run was not clean, and saying otherwise would be a lie.");
      /* Still surface a missing secret, so a misconfiguration cannot hide behind an unrelated failure. */
      if (!resolveDeadmanUrl(suiteName).url) {
        console.error(
          `  ✗ …and ${deadmanEnvName(suiteName)} is not set either. Fix that separately; it is not caused by the failure above.`,
        );
      }
    }
  }

  /*
   * ⚠ A CLEAN RUN WHOSE ALERT CHANNEL IS BROKEN EXITS 3. Nothing else would
   * ever notice: the probe is green, GitHub is quiet, and the one path that
   * carries a diagnosis is dead — which is only discovered on the day it is
   * needed. Same reasoning as the missing DEADMAN_URL, one layer out.
   *
   * ⚠⚠ THIS BRANCH HAS NEVER EXECUTED. It needs a run that is simultaneously
   * green and unable to reach hc-ping.com, which no environment available on
   * 2026-08-20 could produce — the container that could break the network could
   * not produce a green run, for the same reason. It is written to the same rule
   * as everything around it and is UNPROVEN, which is not the same as working.
   * The honest way to exercise it is to point HC_PING_KEY at a deliberately
   * wrong key on a healthy day and confirm the run goes red.
   */
  if (code === 0 && !alertDelivered) process.exit(3);

  process.exit(code);
}
