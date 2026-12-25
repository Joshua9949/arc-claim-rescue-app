import { createPublicClient, createWalletClient, http, keccak256, stringToBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { verifyReceiptToken } from "../lib/scan.js";

const CONTRACT = process.env.VITE_RESCUE_RECEIPT_ADDRESS ||
  "0x17dd422e2d9119490d51080377dfbe064c2b5bfa";
const RPC = process.env.ARC_TESTNET_RPC || "https://rpc.testnet.arc.io";
// Verified RescueReceipt ABI (Arc testnet explorer, 2026-12-23):
// recordScan(address scanned, bytes32 resultHash, uint32 findingCount,
//            uint128 totalUsdcMicro), onlyRecorder.
const ABI = [{
  type: "function", name: "recordScan", stateMutability: "nonpayable",
  inputs: [
    { name: "scanned", type: "address" },
    { name: "resultHash", type: "bytes32" },
    { name: "findingCount", type: "uint32" },
    { name: "totalUsdcMicro", type: "uint128" },
  ],
  outputs: [{ name: "id", type: "uint256" }],
}];

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const secret = process.env.RELAYER_PRIVATE_KEY;
  if (!secret) return res.status(503).json({ error: "Receipts are not configured on this deployment." });
  const { payload, token } = req.body ?? {};
  if (typeof payload !== "string" || !verifyReceiptToken(payload, token, secret))
    return res.status(403).json({ error: "Receipt token invalid or expired. Run the scan again." });
  let scanned, findsCount = 0, totalMicro = 0n;
  try {
    const parsed = JSON.parse(payload);
    scanned = parsed.address;
    findsCount = parsed.findings?.length ?? 0;
    totalMicro = BigInt(parsed.totalMicro ?? "0");
  } catch { return res.status(400).json({ error: "Malformed scan payload." }); }
  if (!/^0x[0-9a-fA-F]{40}$/.test(scanned ?? ""))
    return res.status(400).json({ error: "Malformed scan payload." });
  try {
    const account = privateKeyToAccount(secret.startsWith("0x") ? secret : `0x${secret}`);
    const chain = { id: 5042002, name: "Arc Testnet",
      nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
      rpcUrls: { default: { http: [RPC] } } };
    const wallet = createWalletClient({ account, chain, transport: http(RPC) });
    const pub = createPublicClient({ chain, transport: http(RPC) });
    const txHash = await wallet.writeContract({
      address: CONTRACT, abi: ABI, functionName: "recordScan",
      args: [scanned, keccak256(stringToBytes(payload)), findsCount, totalMicro],
    });
    // Bounded wait: Vercel function timeout can drop the response after the
    // tx lands (seen 2026-12-25, receipt #6). Poll briefly; if not mined yet,
    // return submitted + txHash instead of hanging until the platform kills us.
    let receipt = null;
    try {
      receipt = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 8_000, pollingInterval: 500 });
    } catch { /* not mined within budget */ }
    if (!receipt) {
      return res.status(200).json({
        status: "submitted", receiptId: null, txHash, contract: CONTRACT,
        blockTimestamp: null,
      });
    }
    const block = await pub.getBlock({ blockNumber: receipt.blockNumber });
    let receiptId = null;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== CONTRACT.toLowerCase()) continue;
      // ScanRecorded(uint256 indexed id, ...) — id is topics[1].
      if (log.topics?.[1]) receiptId = Number(BigInt(log.topics[1]));
    }
    return res.status(200).json({
      status: receipt.status === "success" ? "recorded" : "submitted",
      receiptId, txHash, contract: CONTRACT,
      blockTimestamp: Number(block.timestamp),
    });
  } catch (e) {
    const detail = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    console.error("[api/receipt]", detail);
    return res.status(502).json({ error: "Receipt recording failed on Arc Testnet. Your scan results are unaffected.", detail });
  }
}
