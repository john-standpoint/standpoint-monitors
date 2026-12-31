/*
 * strikes.test.mjs — the host short-circuit and the two-strike rule, added
 * 2026-12-31 [claim-9d1f] after Infomaniak confirmed it temporarily blocks
 * shared Azure addresses (GitHub's runners) and cannot whitelist on shared
 * hosting.
 *
 * ⚠ THE TWO PROPERTIES THAT MATTER MOST, AND WHY THEY ARE TESTED FIRST:
 *   1. Missing memory PAGES. A strike rule that holds when it cannot remember
 *      would go permanently silent the day the cache step breaks.
 *   2. Only connection failures on Infomaniak hosts are ever held. An HTTP
 *      status, a wrong body, DNS, TLS, or anything on Vercel pages at once.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { PAGE, WARN } from "./checks.mjs";
import {
  REDIRECT_RULES,
  STRIKES_TO_PAGE,
  TARGETS,
  alertBody,
  applyStrikes,
  clearBody,
  hostLevelFailure,
  report,
  run,
} from "./probe.mjs";

/*
 * A HEALTHY ESTATE, so that "nothing pages" means nothing pages — not "nothing
 * we looked at pages". The bodies are copied from checks.test.mjs's GOOD
 * fixtures (production bytes, trimmed); ⚠ if a check gains a marker, update
 * both. Availability is dated NOW so the staleness rule cannot drift into it.
 */
const page = (canonical, plausible) =>
  `<!DOCTYPE html><html lang="en"><head><link rel="canonical" href="${canonical}">` +
  `<meta name="robots" content="index, follow">${plausible}</head><body>${"x".repeat(20_000)}</body></html>`;
const BODIES = {
  [TARGETS.home]: page("https://standpoint.ch/", `<script defer src="https://plausible.io/js/pa-ErC926G8tXfQpneI8tW7R.js"></script>`),
  [TARGETS.robots]:
    "# Standpoint - live site\n\nUser-agent: *\nAllow: /\n\nUser-agent: GPTBot\nUser-agent: ClaudeBot\nUser-agent: Claude-SearchBot\n" +
    "User-agent: PerplexityBot\nUser-agent: Google-Extended\nUser-agent: Applebot-Extended\nAllow: /\n\nSitemap: https://standpoint.ch/sitemap.xml\n",
  [TARGETS.scanHealth]: JSON.stringify({ ok: true, db: "ok", ticket: "enforce", register: "on", ms: 466 }),
  [TARGETS.cyrjHome]: page(
    "https://chartingyourretirementjourney.com/",
    `<script defer data-domain="chartingyourretirementjourney.com" src="https://plausible.io/js/script.js"></script>`,
  ),
  [TARGETS.cyrjWorksheet]: "%PDF-1.4\n" + "%".repeat(20_000),
};
const availabilityBody = () =>
  JSON.stringify({ ok: true, generated_at: new Date().toISOString(), stale: false, drawable: true, future_slots: 147, slots: ["2027-01-05T12:30:00Z"] });
const NOT_FOUND = {
  [TARGETS.notFoundEn]:
    '<!DOCTYPE html><html lang="en"><head><title>This isn’t what you came here for — Standpoint</title></head><body><h1>This isn’t what you came here for.</h1></body></html>',
  [TARGETS.notFoundFr]:
    '<!DOCTYPE html><html lang="fr-CH"><head><title>Ce n’est pas ce que vous cherchiez — Standpoint</title></head><body><h1>Ce n’est pas ce que vous cherchiez.</h1></body></html>',
};
const ruleFor = (url) => REDIRECT_RULES.find((r) => `${r.origin ?? "https://standpoint.ch"}${r.from}` === url);

function healthy(url, options = {}) {
  const answer = (status, body = "", location = null) => ({ status, body, location, ms: 5, attempts: 1 });
  if (NOT_FOUND[url]) return answer(404, NOT_FOUND[url]);
  if (url === TARGETS.availability) return answer(200, availabilityBody());
  if (BODIES[url]) return answer(200, BODIES[url]);
  const rule = ruleFor(url);
  if (rule) return options.follow === false ? answer(301, "", `https://standpoint.ch${rule.want}`) : answer(200, "ok");
  return answer(200, "ok");
}

const OK = { status: 200, body: "", ms: 5, attempts: 1 };
const TIMEOUT = (ip = "185.125.27.166", n = 3) => ({
  status: 0,
  body: "",
  ms: 5002,
  attempts: n,
  transportCodes: ["ETIMEDOUT", "ENETUNREACH"],
  transportError: `TIMEOUT [ETIMEDOUT, ENETUNREACH] connect ETIMEDOUT ${ip}:443 · ${n} attempt(s), failed after 5002 ms`,
  transportBrief: `TIMEOUT [ETIMEDOUT, ENETUNREACH] · ${n} attempt(s)`,
});
const DNS = () => ({
  status: 0,
  body: "",
  ms: 3,
  attempts: 3,
  transportCodes: ["ENOTFOUND"],
  transportError: "DNS [ENOTFOUND] getaddrinfo ENOTFOUND standpoint.ch · 3 attempt(s)",
});

const quiet = () => {};
const noSleep = async () => {};

/* A fetch whose answer depends only on the URL's host (and optionally a per-call override). */
function byHost(table) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const answer = table[new URL(url).hostname];
    if (typeof answer === "function") return answer(url, options, calls) ?? healthy(url, options);
    return answer ?? healthy(url, options);
  };
  return { fetchImpl, calls };
}

const silence = () => {
  const log = console.log;
  const lines = [];
  console.log = (...a) => lines.push(a.join(" "));
  return { lines, restore: () => (console.log = log) };
};

/* ------------------------------------------------------------------------ *
 * 1. The host short-circuit
 * ------------------------------------------------------------------------ */

test("hostLevelFailure: connection-level codes yes; a whole-request timeout, a reset, TLS, or an HTTP answer no", () => {
  assert.equal(hostLevelFailure(TIMEOUT()), true);
  assert.equal(hostLevelFailure(DNS()), true);
  assert.equal(hostLevelFailure({ status: 0, transportError: "REFUSED [ECONNREFUSED] connect ECONNREFUSED 1.2.3.4:443" }), true, "prose fallback for canned errors");
  assert.equal(hostLevelFailure({ status: 0, transportCodes: ["TimeoutError"], transportError: "TIMEOUT [TimeoutError]" }), false);
  assert.equal(hostLevelFailure({ status: 0, transportCodes: ["ECONNRESET"], transportError: "RESET [ECONNRESET]" }), false);
  assert.equal(hostLevelFailure({ status: 0, transportCodes: ["CERT_HAS_EXPIRED"], transportError: "TLS [CERT_HAS_EXPIRED]" }), false);
  assert.equal(hostLevelFailure({ status: 503 }), false);
});

test("⚠⚠ a server that drops the runner costs ONE fetch per pass, not one per URL — the cancelled 16+17 Dec runs", async () => {
  const { fetchImpl, calls } = byHost({ "standpoint.ch": TIMEOUT() });
  await run("daily", { fetchImpl, sleepImpl: noSleep, log: quiet });
  const toInfomaniak = calls.filter((c) => new URL(c.url).hostname === "standpoint.ch");
  assert.equal(toInfomaniak.length, 2, `one in the first pass, one on the re-check; got ${toInfomaniak.length}`);
  assert.equal(toInfomaniak[1].options.attempts, 1, "the re-check is still one attempt");
});

test("the short-circuit is per HOSTNAME: other hosts are still fetched normally", async () => {
  const { fetchImpl, calls } = byHost({ "standpoint.ch": TIMEOUT() });
  await run("daily", { fetchImpl, sleepImpl: noSleep, log: quiet });
  const hosts = new Set(calls.map((c) => new URL(c.url).hostname));
  for (const h of ["scan.standpoint.ch", "chartingyourretirementjourney.com", "storybuilding.standpoint.ch"]) {
    assert.ok(hosts.has(h), `${h} was never fetched`);
  }
});

test("every skipped URL still FAILS, says it was NOT attempted, and keeps the inherited class", async () => {
  const { fetchImpl } = byHost({ "standpoint.ch": TIMEOUT() });
  const outcome = await run("daily", { fetchImpl, sleepImpl: noSleep, log: quiet });
  const robots = outcome.results.find((r) => r.id === "robots" && !r.ok);
  assert.ok(robots, "robots must fail, not pass by omission");
  assert.match(robots.observed, /^transport failure — TIMEOUT — not attempted: standpoint\.ch was already unreachable/);
  assert.deepEqual(robots.transport, { host: "standpoint.ch", klass: "TIMEOUT" });
});

test("if the host answers on the re-check, the URLs skipped in the first pass are fetched then — and are NOT reported as blips", async () => {
  let firstCall = true;
  const { fetchImpl, calls } = byHost({
    "standpoint.ch": () => {
      if (firstCall) {
        firstCall = false;
        return TIMEOUT();
      }
      return undefined;
    },
  });
  const outcome = await run("fast", { fetchImpl, sleepImpl: noSleep, log: quiet });
  const availability = calls.filter((c) => c.url === "https://standpoint.ch/api/availability.php");
  assert.equal(availability.length, 1, "skipped in pass one, fetched once on the re-check");
  assert.deepEqual(outcome.recovered.map((r) => r.key), ["home"], "only the URL that really failed is a recovery");
});

test("a per-URL failure (whole-request timeout) does NOT close the host", async () => {
  const slow = { status: 0, body: "", ms: 20000, attempts: 3, transportCodes: ["TimeoutError"], transportError: "TIMEOUT [TimeoutError] The operation was aborted due to timeout" };
  const { fetchImpl, calls } = byHost({
    "standpoint.ch": (url) => (url.endsWith("/api/availability.php") ? slow : undefined),
  });
  await run("daily", { fetchImpl, sleepImpl: noSleep, log: quiet });
  assert.ok(calls.some((c) => c.url === "https://standpoint.ch/robots.txt"), "robots must still be fetched");
});

/* ------------------------------------------------------------------------ *
 * 2. The two-strike rule
 * ------------------------------------------------------------------------ */

const T1 = "2026-12-31T10:45:00.000Z";
const T2 = "2026-12-31T11:45:00.000Z";
const T3 = "2026-12-31T12:45:00.000Z";

async function fastOutcome(table) {
  const { fetchImpl } = byHost(table);
  return run("fast", { fetchImpl, sleepImpl: noSleep, log: quiet });
}
const failed = (o) => o.results.filter((r) => !r.ok && !r.held);
const heldOnly = (o) => o.results.filter((r) => r.held);

test("⚠⚠ MISSING MEMORY PAGES AT ONCE — the rule can only fail toward the old behaviour", async () => {
  const outcome = applyStrikes(await fastOutcome({ "standpoint.ch": TIMEOUT() }), null, { now: T1 });
  assert.equal(outcome.strikeMemory, "missing");
  assert.equal(heldOnly(outcome).length, 0, "nothing may be held without memory");
  assert.ok(failed(outcome).some((r) => r.id === "home"));
  assert.match(failed(outcome).find((r) => r.id === "home").observed, /strike memory missing/);
  assert.equal(outcome.nextStrikeState.hosts["standpoint.ch"].strikes, 1, "but the strike is remembered for next time");
  const s = silence();
  try {
    assert.equal(report(outcome, "fast"), 1);
    assert.ok(s.lines.some((l) => l.includes("STRIKE MEMORY MISSING")));
  } finally {
    s.restore();
  }
});

test("corrupt or foreign memory counts as missing, never as a clean slate", async () => {
  for (const bad of [{}, { version: 2, lastRunAt: T1, hosts: {} }, { version: 1, hosts: {} }, "x", 42, []]) {
    const outcome = applyStrikes(await fastOutcome({ "standpoint.ch": TIMEOUT() }), bad, { now: T2 });
    assert.equal(outcome.strikeMemory, "missing", JSON.stringify(bad));
    assert.equal(heldOnly(outcome).length, 0, JSON.stringify(bad));
  }
});

test("⚠⚠ first strike on Infomaniak is HELD: the run exits 0, the dead-man's switch stays honest", async () => {
  const outcome = applyStrikes(await fastOutcome({ "standpoint.ch": TIMEOUT() }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  assert.equal(outcome.strikeMemory, "loaded");
  assert.deepEqual(failed(outcome).map((r) => r.id), [], JSON.stringify(failed(outcome)));
  assert.ok(heldOnly(outcome).some((r) => r.id === "home" && r.strikes === 1 && r.need === 2));
  const s = silence();
  try {
    assert.equal(report(outcome, "fast"), 0);
    assert.ok(s.lines.some((l) => l.startsWith("  ⏸ PAGE  home:")), "held failures are printed, not dropped");
    assert.ok(s.lines.some((l) => l.startsWith("::notice title=HELD home")), "and annotated as a notice");
    assert.ok(!s.lines.some((l) => l.startsWith("::error")), "but not as an error");
  } finally {
    s.restore();
  }
});

test("⚠⚠ second CONSECUTIVE strike PAGES, and says how long", async () => {
  const one = applyStrikes(await fastOutcome({ "standpoint.ch": TIMEOUT() }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  const two = applyStrikes(await fastOutcome({ "standpoint.ch": TIMEOUT() }), one.nextStrikeState, { now: T3 });
  const home = failed(two).find((r) => r.id === "home");
  assert.ok(home, "home must page on the second strike");
  assert.match(home.observed, new RegExp(`unreachable on 2 consecutive runs since ${T2}`));
  const s = silence();
  try {
    assert.equal(report(two, "fast"), 1);
  } finally {
    s.restore();
  }
});

test("a host that failed, RECOVERED, then failed again starts over at strike one", async () => {
  const one = applyStrikes(await fastOutcome({ "standpoint.ch": TIMEOUT() }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T1 });
  const clean = applyStrikes(await fastOutcome({}), one.nextStrikeState, { now: T2 });
  assert.deepEqual(clean.nextStrikeState.hosts, {}, "a clean run clears the host");
  const again = applyStrikes(await fastOutcome({ "standpoint.ch": TIMEOUT() }), clean.nextStrikeState, { now: T3 });
  assert.ok(heldOnly(again).some((r) => r.id === "home" && r.strikes === 1));
});

test("a strike left over from an OLDER run (not the immediately previous one) does not count", async () => {
  const stale = { version: 1, lastRunAt: T2, hosts: { "standpoint.ch": { strikes: 1, firstAt: T1, lastAt: T1 } } };
  const outcome = applyStrikes(await fastOutcome({ "standpoint.ch": TIMEOUT() }), stale, { now: T3 });
  assert.ok(heldOnly(outcome).some((r) => r.id === "home" && r.strikes === 1), "must restart at strike one, not page");
});

test("⚠ scan.standpoint.ch (Vercel) is NEVER held — it pages on the first failure exactly as before", async () => {
  const outcome = applyStrikes(await fastOutcome({ "scan.standpoint.ch": TIMEOUT("76.76.21.21") }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  assert.ok(failed(outcome).some((r) => r.id.startsWith("scan")), JSON.stringify(outcome.results.filter((r) => !r.ok)));
  assert.equal(heldOnly(outcome).length, 0);
});

test("⚠ DNS is configuration, not a firewall — never held, even on Infomaniak", async () => {
  const outcome = applyStrikes(await fastOutcome({ "standpoint.ch": DNS() }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  assert.equal(heldOnly(outcome).length, 0);
  assert.ok(failed(outcome).some((r) => r.id === "home"));
});

test("⚠ an HTTP answer is never held — a 503 from Infomaniak pages on the first run", async () => {
  const outcome = applyStrikes(await fastOutcome({ "standpoint.ch": { status: 503, body: "", ms: 5, attempts: 1 } }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  assert.equal(heldOnly(outcome).length, 0);
  assert.equal(failed(outcome).find((r) => r.id === "home")?.observed, "HTTP 503");
});

test("chartingyourretirementjourney.com is an Infomaniak host too", async () => {
  const outcome = applyStrikes(await fastOutcome({ "chartingyourretirementjourney.com": TIMEOUT() }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  assert.ok(heldOnly(outcome).some((r) => r.transport.host === "chartingyourretirementjourney.com"));
  assert.equal(failed(outcome).length, 0);
});

/* ------------------------------------------------------------------------ *
 * 3. Warnings wait a week
 * ------------------------------------------------------------------------ */

test("the thresholds are 2 for a page and 7 for a warning", () => {
  assert.deepEqual(STRIKES_TO_PAGE, { [PAGE]: 2, [WARN]: 7 });
});

test("⚠⚠ an unreachable storybuilding redirect is HELD on the daily run, which therefore stays green", async () => {
  const { fetchImpl } = byHost({ "storybuilding.standpoint.ch": TIMEOUT("84.16.66.164") });
  const outcome = applyStrikes(await run("daily", { fetchImpl, sleepImpl: noSleep, log: quiet }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  const held = heldOnly(outcome).find((r) => r.id === "redirects");
  assert.ok(held, "the redirect warning must be tagged and held — if this fails, check the note matching in runPass");
  assert.equal(held.need, 7);
  assert.equal(held.transport.host, "storybuilding.standpoint.ch");
  const s = silence();
  try {
    assert.equal(report(outcome, "daily"), 0);
  } finally {
    s.restore();
  }
});

test("the storybuilding warning turns the daily run red on the SEVENTH consecutive run, not before", async () => {
  const { fetchImpl } = byHost({ "storybuilding.standpoint.ch": TIMEOUT("84.16.66.164") });
  let memory = { version: 1, lastRunAt: "2026-12-01T06:15:00.000Z", hosts: {} };
  const codes = [];
  for (let day = 1; day <= 7; day += 1) {
    const now = `2026-12-${String(day + 1).padStart(2, "0")}T06:15:00.000Z`;
    const outcome = applyStrikes(await run("daily", { fetchImpl, sleepImpl: noSleep, log: quiet }), memory, { now });
    memory = outcome.nextStrikeState;
    const s = silence();
    try {
      codes.push(report(outcome, "daily"));
    } finally {
      s.restore();
    }
  }
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0, 2], "six quiet days, then the warning exit code");
});

test("a real redirect WARN (wrong answer, not unreachable) still turns the daily run red at once", async () => {
  const { fetchImpl } = byHost({ "storybuilding.standpoint.ch": { status: 404, body: "", ms: 5, attempts: 1 } });
  const outcome = applyStrikes(await run("daily", { fetchImpl, sleepImpl: noSleep, log: quiet }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  assert.equal(heldOnly(outcome).length, 0);
  const s = silence();
  try {
    assert.equal(report(outcome, "daily"), 2);
  } finally {
    s.restore();
  }
});

test("the fast suite does not even hold a warning it ignores — held lines respect the severity filter", async () => {
  const outcome = applyStrikes(await fastOutcome({ "standpoint.ch": TIMEOUT() }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  const body = clearBody(outcome, "fast");
  assert.ok(!/WARN/.test(body), body);
});

/* ------------------------------------------------------------------------ *
 * 4. Where a held failure goes
 * ------------------------------------------------------------------------ */

test("a held failure is recorded on the CLEAR ping body — event log, no mail", async () => {
  const outcome = applyStrikes(await fastOutcome({ "standpoint.ch": TIMEOUT() }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  const body = clearBody(outcome, "fast");
  assert.match(body, /clean, 2 failure\(s\) held/);
  assert.match(body, /HELD {2}PAGE {2}home: .* strike 1 of 2/);
  assert.match(body, /observed: transport failure — TIMEOUT/);
});

test("a FAILING alert counts only what pages, and lists held ones separately as context", async () => {
  const { fetchImpl } = byHost({ "standpoint.ch": TIMEOUT(), "scan.standpoint.ch": { status: 503, body: "", ms: 5, attempts: 1 } });
  const outcome = applyStrikes(await run("fast", { fetchImpl, sleepImpl: noSleep, log: quiet }), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  const body = alertBody(outcome, "fast", {});
  assert.match(body, /^standpoint-monitors · suite fast · 1 failure\(s\)/);
  assert.match(body, /also held \(not yet paging\):/);
});

test("the clear body is still empty on an ordinary clean run", async () => {
  const outcome = applyStrikes(await fastOutcome({}), { version: 1, lastRunAt: T1, hosts: {} }, { now: T2 });
  assert.equal(clearBody(outcome, "fast"), "");
});
