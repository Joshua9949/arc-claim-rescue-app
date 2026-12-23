// Server-side Rescue Scan: Merkl + Polymarket, ported from the app's
// in-browser scan so /api/scan returns the identical result shape.
// Read-only: no wallet connect, no signing, claim only via official links.
import { createHmac, timingSafeEqual } from "node:crypto";
import { keccak256, stringToBytes } from "viem";

const TIMEOUT = 12_000, MAX_NOT_COUNTED = 10, MAX_PAGES = 5, RETRIES = 3;
const MIN_COUNTED_MICRO = 10_000n; // $0.01
const ZERO = "0x0000000000000000000000000000000000000000";

export function validateScanAddress(raw) {
  const address = String(raw ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(address))
    return { ok: false, error: "Enter a valid EVM address (0x + 40 hex characters)." };
  if (address.toLowerCase() === ZERO)
    return { ok: false, error: "The zero address cannot hold claims. Paste a real wallet address." };
  return { ok: true, address };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchJson(url) {
  const host = new URL(url).host;
  let last = new Error(`${host} unreachable`);
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT),
        headers: { accept: "application/json" } });
      if (res.ok) return await res.json();
      last = new Error(`${host} responded ${res.status}`);
      if (res.status !== 429 && res.status < 500) throw Object.assign(last, { fatal: true });
    } catch (e) {
      if (e && e.fatal) throw e;
      last = e instanceof Error ? e : last;
    }
    if (attempt < RETRIES) await sleep(500 * 2 ** (attempt - 1));
  }
  throw last;
}

const micro = (usd) => Number.isFinite(usd) && usd > 0 ? BigInt(Math.floor(usd * 1e6)) : 0n;
function trimAmount(value, decimals) {
  const [whole, frac = ""] = (Number(value) / 10 ** decimals).toFixed(8).split(".");
  if (!frac) return whole;
  const cut = (whole === "0" ? frac.slice(0, 8) : frac.slice(0, 4)).replace(/0+$/, "");
  return cut ? `${whole}.${cut}` : whole;
}
function counted({ verified, value }) {
  if (!verified) return { verified, counted: false, notCountedReason: "Token not verified by the provider" };
  if (value === null) return { verified, counted: false, notCountedReason: "No market price available" };
  if (value < MIN_COUNTED_MICRO) return { verified, counted: false, notCountedReason: "Worth less than $0.01" };
  return { verified, counted: true, notCountedReason: null };
}

async function merkl(address) {
  const data = await fetchJson(`https://api.merkl.xyz/v4/users/${address}/rewards/summary`);
  if (!Array.isArray(data)) throw new Error("Unexpected Merkl response");
  const out = [];
  for (const entry of data) for (const reward of entry.rewards ?? []) {
    const token = reward.token;
    if (!token || typeof token.decimals !== "number" || !reward.amount || !reward.claimed) continue;
    let unclaimed;
    try { unclaimed = BigInt(reward.amount) - BigInt(reward.claimed); } catch { continue; }
    if (unclaimed <= 0n || !(reward.proofs?.length)) continue;
    const price = typeof token.price === "number" && token.price > 0 ? token.price : null;
    const value = price === null ? null : micro(Number(unclaimed) / 10 ** token.decimals * price);
    const symbol = (token.symbol ?? "token").slice(0, 12);
    const chainName = entry.chain?.name ?? `Chain ${entry.chain?.id ?? "?"}`;
    out.push({
      id: `merkl:${entry.chain?.id}:${(token.address ?? "").toLowerCase()}`,
      source: "merkl", title: `${symbol} rewards`, subtitle: `Merkl on ${chainName}`,
      amountMicro: value === null ? null : value.toString(),
      tokenAmount: `${trimAmount(unclaimed, token.decimals)} ${symbol}`,
      ...counted({ verified: token.verified === true && token.isTest !== true, value }),
      claimUrl: `https://app.merkl.xyz/users/${address}`, claimHost: "app.merkl.xyz",
    });
  }
  return out;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,200}$/i;
async function polymarket(address) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({ user: address, status: "REDEEMABLE", limit: "100" });
    if (cursor) params.set("cursor", cursor);
    const data = await fetchJson(`https://data-api.polymarket.com/v2/positions?${params}`);
    for (const pos of data.data ?? []) {
      if (!pos.redeemable || !(typeof pos.current_value === "number" && pos.current_value > 0)) continue;
      const value = micro(pos.current_value);
      if (value === 0n) continue;
      const path = pos.event_slug && SLUG.test(pos.event_slug) ? `/event/${pos.event_slug}` : "/portfolio";
      out.push({
        id: `polymarket:${pos.condition_id ?? ""}:${pos.token_id ?? ""}`,
        source: "polymarket", title: (pos.title ?? "Resolved market").slice(0, 140),
        subtitle: `Polymarket, winning outcome: ${(pos.outcome ?? "n/a").slice(0, 40)}`,
        amountMicro: value.toString(),
        tokenAmount: `${(pos.current_size ?? 0).toLocaleString("en-US", { maximumFractionDigits: 2 })} shares`,
        ...counted({ verified: true, value }),
        claimUrl: `https://polymarket.com${path}`, claimHost: "polymarket.com",
      });
    }
    if (!data.pagination?.has_more || !data.pagination.next_cursor) break;
    cursor = data.pagination.next_cursor;
  }
  return out;
}

const byValue = (a, b) => {
  if (a.counted !== b.counted) return a.counted ? -1 : 1;
  const av = BigInt(a.amountMicro ?? "0"), bv = BigInt(b.amountMicro ?? "0");
  return av === bv ? a.id.localeCompare(b.id) : av > bv ? -1 : 1;
};

export async function runScan(address) {
  const sources = { merkl: "ok", polymarket: "ok" };
  let omittedNotCounted = 0;
  const settle = async (name, promise) => {
    try {
      const findings = (await promise).sort(byValue);
      const kept = findings.filter((f) => f.counted);
      const rest = findings.filter((f) => !f.counted);
      omittedNotCounted += Math.max(0, rest.length - MAX_NOT_COUNTED);
      return [...kept, ...rest.slice(0, MAX_NOT_COUNTED)];
    } catch (e) {
      console.error(`[scan] ${name} failed:`, e instanceof Error ? e.message : e);
      sources[name] = "error";
      return [];
    }
  };
  const [m, p] = await Promise.all([settle("merkl", merkl(address)), settle("polymarket", polymarket(address))]);
  const findings = [...m, ...p].sort(byValue);
  const totalMicro = findings.reduce((sum, f) => f.counted ? sum + BigInt(f.amountMicro ?? "0") : sum, 0n);
  const result = {
    version: 2, address,
    scannedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    findings, totalMicro: totalMicro.toString(), omittedNotCounted, sources,
  };
  const payload = JSON.stringify(result);
  return { result, payload, hash: keccak256(stringToBytes(payload)) };
}

// Receipt token: proves this server produced the payload, short-lived.
// Keyed by the relayer key server-side only; never leaves the server raw.
export function makeReceiptToken(payload, secret) {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const body = `${keccak256(stringToBytes(payload))}.${exp}`;
  const sig = createHmac("sha256", secret).update(body).digest("hex");
  return `${body}.${sig}`;
}
export function verifyReceiptToken(payload, token, secret) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return false;
  const [hash, exp, sig] = parts;
  if (hash !== keccak256(stringToBytes(payload))) return false;
  if (!/^\d+$/.test(exp) || Number(exp) < Math.floor(Date.now() / 1000)) return false;
  const expected = createHmac("sha256", secret).update(`${hash}.${exp}`).digest("hex");
  const a = Buffer.from(sig), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
