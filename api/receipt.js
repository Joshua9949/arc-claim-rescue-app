import { createPublicClient, createWalletClient, http, keccak256, stringToBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { verifyReceiptToken } from "../lib/scan.js";

const CONTRACT = process.env.VITE_RESCUE_RECEIPT_ADDRESS ||
  "0x17dd422e2d9119490d51080377dfbe064c2b5bfa";
const RPC = process.env.ARC_TESTNET_RPC || "https://rpc.testnet.arc.network";
const ABI = [{
  type: "function", name: "recordScan", stateMutability: "nonpayable",
  inputs: [{ name: "resultHash", type: "bytes32" }, { name: "findsCount", type: "uint32" }],
  outputs: [{ name: "index", type: "uint256" }],
}, {
  type: "event", name: "ScanRecorded",
  inputs: [
    { name: "caller", type: "address", indexed: true },
    { name: "resultHash", type: "bytes32", indexed: true },
    { name: "findsCount", type: "uint32", indexed: false },
    { name: "timestamp", type: "uint64", indexed: false },
    { name: "index", type: "uint256", indexed: false },
  ],
}];

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const secret = process.env.RELAYER_PRIVATE_KEY;
  if (!secret) return res.status(503).json({ error: "Receipts are not configured on this deployment." });
  const { payload, token } = req.body ?? {};
  if (typeof payload !== "string" || !verifyReceiptToken(payload, token, secret))
    return res.status(403).json({ error: "Receipt token invalid or expired. Run the scan again." });
  let findsCount = 0;
  try { findsCount = JSON.parse(payload).findings?.length ?? 0; }
  catch { return res.status(400).json({ error: "Malformed scan payload." }); }
  try {
    const account = privateKeyToAccount(secret.startsWith("0x") ? secret : `0x${secret}`);
    const chain = { id: 5042002, name: "Arc Testnet",
      nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
      rpcUrls: { default: { http: [RPC] } } };
    const wallet = createWalletClient({ account, chain, transport: http(RPC) });
    const pub = createPublicClient({ chain, transport: http(RPC) });
    const txHash = await wallet.writeContract({
      address: CONTRACT, abi: ABI, functionName: "recordScan",
      args: [keccak256(stringToBytes(payload)), findsCount],
    });
    const receipt = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });
    const block = await pub.getBlock({ blockNumber: receipt.blockNumber });
    let receiptId = null;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== CONTRACT.toLowerCase()) continue;
      // ScanRecorded index is the last 32-byte word of log data.
      const data = log.data.slice(2);
      if (data.length >= 192) receiptId = Number(BigInt("0x" + data.slice(128, 192)));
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
