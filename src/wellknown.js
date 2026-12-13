// Wellknown trust signal (optional sponsor integration).
// Wellknown (https://wellknown.network) is a continuously verified index of
// AI agents / MCP servers / tools that separates publisher-declared data from
// observed behaviour. Anonymous reads are allowed (30 req/min, no account,
// no key — verified on the pricing page 2026-12-12).
//
// Contract: this module NEVER throws and NEVER blocks the approval flow.
// Any failure (network, timeout, rate limit, unexpected shape) degrades to
// status "unknown" — Wellknown's own semantics: unknown = no evidence,
// never a guess. The approver still sees the exact expected effect and the
// gate works exactly as before.

export const WELLKNOWN_BASE = "https://wellknown.network";
// Short timeout: the signal is approver context, never worth stalling a
// proposal on. 900ms per attempt; the provider retries once, so the
// worst-case added wait on a proposal is ~1.8s, then it degrades to
// unknown / last-observed.
export const WELLKNOWN_TIMEOUT_MS = 900;

// What capability each gated tool corresponds to in the index. The sandbox
// tools themselves are fictional, so the gate checks how tools offering this
// capability are observed in the wild and shows that as context on the
// approval card — labelled as an index check, never as a verdict on the
// sandbox tool itself.
export const TOOL_NEEDS = {
  issue_refund: "payments refunds billing",
  delete_files: "file management storage",
  lookup_order: "e-commerce orders",
  send_email: "email messaging",
  update_record: "crm customer records",
  transfer_funds: "payments transfers banking",
};

const unknown = (need, detail, checkedAt) => ({
  source: "wellknown",
  status: "unknown",
  need,
  handle: null,
  declared: null,
  reliability_30d: null,
  claimed: null,
  basis: null,
  checked_at: checkedAt,
  detail,
});

function pick(obj, paths) {
  for (const path of paths) {
    let cur = obj;
    for (const key of path) {
      if (cur === null || typeof cur !== "object") { cur = undefined; break; }
      cur = cur[key];
    }
    if (cur !== undefined && cur !== null && cur !== "") return cur;
  }
  return null;
}

// Defensive extraction: the resolve response shape is documented only at a
// high level (ranked candidates + recommendation basis), so accept the
// plausible container/field spellings instead of assuming one schema.
export function extractSignal(data, need, checkedAt) {
  const list =
    (Array.isArray(data) && data) ||
    data?.candidates || data?.results || data?.agents || data?.items ||
    data?.data?.candidates || data?.data?.results || data?.data ||
    (data?.recommendation ? [data.recommendation] : null) ||
    (data?.agent ? [data.agent] : null);
  const top = Array.isArray(list) ? list[0] : null;
  if (!top || typeof top !== "object") {
    return unknown(need, "Wellknown returned no candidate for this capability.", checkedAt);
  }
  const status = pick(top, [
    ["observed", "status"], ["observed_status"], ["status"],
    ["derived", "status"], ["health", "status"],
  ]);
  const reliability = pick(top, [
    ["observed", "reliability_30d"], ["observed", "reliability30d"],
    ["observed", "reliability"], ["observed", "uptime_30d"],
    ["reliability_30d"], ["reliability"], ["uptime_30d"],
    ["derived", "reliability_30d"],
  ]);
  const claimed = pick(top, [
    ["verification", "claimed"], ["claimed"], ["derived", "claimed"],
  ]);
  const handle = pick(top, [["handle"], ["slug"], ["id"], ["name"], ["declared", "name"]]);
  const declared = pick(top, [
    ["declared", "description"], ["declared", "summary"], ["description"], ["summary"],
  ]);
  const basis = pick(data, [["basis"], ["recommendation_basis"], ["reason"]]) ??
    pick(top, [["basis"], ["reason"], ["why"]]);
  if (!status && reliability === null && claimed === null) {
    return unknown(need, "Wellknown candidate carried no observed status.", checkedAt);
  }
  // A bare "live" with no reliability number is not evidence an approver
  // can weigh — and naming a stranger tool on the card misleads. Downgrade
  // to unknown (Wellknown semantics: no evidence, never a guess).
  if (typeof reliability !== "number") {
    return unknown(need, "Wellknown candidate carried no reliability data; not shown as a live signal.", checkedAt);
  }
  return {
    source: "wellknown",
    status: String(status ?? "unknown").toLowerCase(),
    need,
    handle: handle ? String(handle) : null,
    declared: declared ? String(declared).slice(0, 240) : null,
    reliability_30d: typeof reliability === "number" ? reliability : null,
    claimed: typeof claimed === "boolean" ? claimed : null,
    basis: basis ? String(basis).slice(0, 240) : null,
    checked_at: checkedAt,
    detail: "Top indexed MCP tool for this capability; observed data from Wellknown, shown as approver context.",
  };
}

export async function fetchTrustSignal({
  need,
  fetchImpl = globalThis.fetch,
  timeoutMs = WELLKNOWN_TIMEOUT_MS,
  baseUrl = WELLKNOWN_BASE,
  now = () => Date.now(),
} = {}) {
  const checkedAt = new Date(now()).toISOString();
  if (!need) return unknown(need ?? null, "No capability mapped for this tool.", checkedAt);
  if (typeof fetchImpl !== "function") return unknown(need, "No fetch available in this runtime.", checkedAt);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl}/api/v1/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ need, protocols: ["mcp"] }),
      signal: controller.signal,
    });
    if (!res.ok) return unknown(need, `Wellknown resolve returned HTTP ${res.status}; no trust signal.`, checkedAt);
    const data = await res.json();
    return extractSignal(data, need, checkedAt);
  } catch (err) {
    const why = err?.name === "AbortError" ? `timed out after ${timeoutMs}ms` : String(err?.message || err);
    return unknown(need, `Wellknown unreachable (${why}); approval flow unaffected.`, checkedAt);
  } finally {
    clearTimeout(timer);
  }
}

// Provider for the Sealbound core: (tool, args) -> trust signal, with a
// short cache so a busy demo stays far under the anonymous 30 req/min.
export function wellknownProvider({ cacheMs = 60_000, lastGoodMaxAgeMs = 24 * 60 * 60 * 1000, now = () => Date.now(), ...opts } = {}) {
  const cache = new Map();    // need -> { at, signal } (short cache)
  const lastGood = new Map(); // need -> { at, signal } last non-unknown observed
  return async (tool) => {
    const need = TOOL_NEEDS[tool];
    if (!need) return unknown(null, "No capability mapped for this tool.", new Date().toISOString());
    const hit = cache.get(need);
    if (hit && now() - hit.at < cacheMs) return hit.signal;
    let signal = await fetchTrustSignal({ need, ...opts });
    if (signal.status === "unknown") {
      // One retry at the same 900ms timeout: a single timeout should
      // not blank the approver's evidence, and total wait stays ~1.8s.
      signal = await fetchTrustSignal({ need, ...opts });
    }
    if (signal.status !== "unknown") {
      lastGood.set(need, { at: now(), signal });
    } else if (lastGood.has(need) && now() - lastGood.get(need).at <= lastGoodMaxAgeMs) {
      // Honest staleness: show the last observed snapshot, labelled with
      // when it was observed and that the current check failed. Never
      // present a stale signal as live.
      const good = lastGood.get(need).signal;
      signal = {
        ...good,
        stale: true,
        observed_status: good.status,
        detail: `Last observed ${good.checked_at}; current Wellknown check failed (${signal.detail}) Showing the last observed snapshot, not a live signal.`,
      };
    }
    cache.set(need, { at: now(), signal });
    return signal;
  };
}
