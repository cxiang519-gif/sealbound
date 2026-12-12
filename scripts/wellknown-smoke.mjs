// One-shot Wellknown smoke check: is the real resolve endpoint reachable,
// what shape does it return, and does the extracted trust signal light up
// (status other than "unknown")?
//
//   node scripts/wellknown-smoke.mjs                 # default need
//   node scripts/wellknown-smoke.mjs "payments refunds billing"
//   WELLKNOWN_BASE=https://wellknown.network node scripts/wellknown-smoke.mjs
//
// Exactly ONE request, no retries. Network failure is reported, not thrown.
// Exit codes: 0 = signal lit, 2 = reachable but signal unknown,
//             3 = unreachable / HTTP error. JSON report on stdout.
import { extractSignal, WELLKNOWN_BASE } from "../src/wellknown.js";

export async function runSmoke({
  need = "payments refunds billing",
  baseUrl = WELLKNOWN_BASE,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
} = {}) {
  const report = { need, base: baseUrl, reachable: false, http_status: null, top_level_keys: null, candidate_count: null, signal: null, verdict: "unreachable" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl}/api/v1/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ need, protocols: ["mcp"] }),
      signal: controller.signal,
    });
    report.http_status = res.status;
    if (!res.ok) {
      report.detail = `resolve returned HTTP ${res.status}`;
      return report;
    }
    report.reachable = true;
    const data = await res.json();
    report.top_level_keys = Array.isArray(data) ? ["<array>"] : Object.keys(data ?? {});
    const list = Array.isArray(data) ? data
      : data?.candidates || data?.results || data?.agents || data?.items || data?.data?.candidates || data?.data?.results || data?.data;
    report.candidate_count = Array.isArray(list) ? list.length : null;
    report.signal = extractSignal(data, need, new Date().toISOString());
    report.verdict = report.signal.status !== "unknown" ? "lit" : "unknown";
    return report;
  } catch (err) {
    report.detail = err?.name === "AbortError"
      ? `timed out after ${timeoutMs}ms — network unreachable from here; run again after deployment`
      : `network unreachable (${String(err?.message || err)}); run again after deployment`;
    return report;
  } finally {
    clearTimeout(timer);
  }
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const need = process.argv[2] || undefined;
  const report = await runSmoke({ need, baseUrl: process.env.WELLKNOWN_BASE || WELLKNOWN_BASE });
  console.log(JSON.stringify(report, null, 2));
  console.log(
    report.verdict === "lit" ? "SMOKE OK: real Wellknown signal lights up."
    : report.verdict === "unknown" ? "SMOKE PARTIAL: endpoint reachable but signal stayed unknown — inspect top_level_keys/shape above."
    : "SMOKE UNREACHABLE: could not reach Wellknown from here (expected offline); approval flow still degrades to unknown.",
  );
  process.exit(report.verdict === "lit" ? 0 : report.verdict === "unknown" ? 2 : 3);
}
