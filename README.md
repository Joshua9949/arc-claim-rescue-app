# Claim Rescue — Unclaimed Funds Finder (Arc Testnet)

Read-only finder for unclaimed airdrops and winnings. Paste an address,
never connect a wallet, never sign. Claim only through verified official
links. After a scan, the app records a non-custodial RescueReceipt
(hash + finds count + timestamp) on Arc Testnet.

- Live: https://arc-studio-fea1f8fd6f3b4fc89ce6b4f2.vercel.app
- RescueReceipt: 0x17dd422e2d9119490d51080377dfbe064c2b5bfa (Arc testnet, chain 5042002)
- `api/scan.js` — server-side Merkl + Polymarket scan, identical result shape to the in-browser scan
- `api/receipt.js` — verifies a short-lived server receipt token, records the receipt via the relayer

Server env (Vercel, server-side only, never in frontend or chat):
`RELAYER_PRIVATE_KEY`, `VITE_RESCUE_RECEIPT_ADDRESS`.

Built by Joshua.
Receipts enabled 2026-12-23.
