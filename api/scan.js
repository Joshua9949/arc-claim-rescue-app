import { runScan, validateScanAddress, makeReceiptToken } from "../lib/scan.js";

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const check = validateScanAddress(req.body?.address);
  if (!check.ok) return res.status(400).json({ error: check.error });
  try {
    const { result, payload, hash } = await runScan(check.address);
    const secret = process.env.RELAYER_PRIVATE_KEY;
    const receiptToken = secret ? makeReceiptToken(payload, secret) : null;
    return res.status(200).json({ result, payload, hash, receiptToken });
  } catch (e) {
    console.error("[api/scan]", e instanceof Error ? e.message : e);
    return res.status(502).json({ error: "Scan sources unreachable right now. Try again shortly." });
  }
}
