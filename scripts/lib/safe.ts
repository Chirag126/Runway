// Batched Safe transactions signed locally by board keys (the Safe's owners are the board's EOAs; the same
// secp256k1 keys as BOARDn_PRIVATE_KEY). Calls go through the canonical MultiSendCallOnly (delegatecall),
// so the batch is atomic: any failing call reverts the whole Safe transaction (safeTxGas = 0 -> GS013).
import { encodeMultiSend, SAFE_MULTISEND_CALL_ONLY } from "@runway/core";
import { encodeFunctionData, type Address, type Hex } from "viem";

export const SAFE_ABI = [
  { type: "function", name: "VERSION", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
  { type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "nonce", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "getTransactionHash",
    stateMutability: "view",
    inputs: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
      { name: "operation", type: "uint8" },
      { name: "safeTxGas", type: "uint256" },
      { name: "baseGas", type: "uint256" },
      { name: "gasPrice", type: "uint256" },
      { name: "gasToken", type: "address" },
      { name: "refundReceiver", type: "address" },
      { name: "_nonce", type: "uint256" },
    ],
    outputs: [{ type: "bytes32" }],
  },
  {
    type: "function",
    name: "execTransaction",
    stateMutability: "payable",
    inputs: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
      { name: "operation", type: "uint8" },
      { name: "safeTxGas", type: "uint256" },
      { name: "baseGas", type: "uint256" },
      { name: "gasPrice", type: "uint256" },
      { name: "gasToken", type: "address" },
      { name: "refundReceiver", type: "address" },
      { name: "signatures", type: "bytes" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

const MULTISEND_ABI = [{ type: "function", name: "multiSend", stateMutability: "payable", inputs: [{ name: "transactions", type: "bytes" }], outputs: [] }] as const;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

export interface SafeCall {
  to: Address;
  data: Hex;
  label: string;
}

interface Signer {
  address: Address;
  sign(a: { hash: Hex }): Promise<Hex>;
}

// Minimal client shapes (viem PublicClient / WalletClient) so this helper stays easy to test and type.
interface Pub {
  readContract(a: unknown): Promise<unknown>;
  getCode(a: { address: Address }): Promise<Hex | undefined>;
  simulateContract(a: unknown): Promise<unknown>;
  waitForTransactionReceipt(a: { hash: Hex; timeout?: number }): Promise<{ status: string; gasUsed: bigint }>;
}
interface Wallet {
  account: { address: Address };
  writeContract(a: unknown): Promise<Hex>;
}

export async function safeExecBatch(o: { pub: Pub; executor: Wallet; safe: Address; signers: Signer[]; calls: SafeCall[]; log?: (s: string) => void }) {
  const log = o.log ?? console.log;
  if (!o.calls.length) throw new Error("empty Safe batch");
  const read = (functionName: string, args: unknown[] = []) => o.pub.readContract({ address: o.safe, abi: SAFE_ABI, functionName, args });
  const version = String(await read("VERSION"));
  const owners = ((await read("getOwners")) as Address[]).map((a) => a.toLowerCase());
  const threshold = Number(await read("getThreshold"));
  const nonce = (await read("nonce")) as bigint;
  const signers = o.signers.filter((s) => owners.includes(s.address.toLowerCase())).slice(0, threshold);
  if (signers.length < threshold) {
    throw new Error(`Safe ${o.safe} needs ${threshold} owner signatures; only ${signers.length} of the board keys in .env are owners (${owners.join(", ")})`);
  }

  let to: Address;
  let data: Hex;
  let operation: 0 | 1;
  if (o.calls.length === 1) {
    to = o.calls[0]!.to;
    data = o.calls[0]!.data;
    operation = 0;
  } else {
    const ms = SAFE_MULTISEND_CALL_ONLY[version];
    if (!ms) throw new Error(`no MultiSendCallOnly known for Safe ${version} (known: ${Object.keys(SAFE_MULTISEND_CALL_ONLY).join(", ")})`);
    const code = await o.pub.getCode({ address: ms });
    if (!code || code === "0x") throw new Error(`MultiSendCallOnly ${ms} has no code on this chain`);
    to = ms;
    data = encodeFunctionData({ abi: MULTISEND_ABI, functionName: "multiSend", args: [encodeMultiSend(o.calls)] });
    operation = 1;
  }
  const hash = (await read("getTransactionHash", [to, 0n, data, operation, 0n, 0n, 0n, ZERO, ZERO, nonce])) as Hex;
  // Signatures sorted by owner address, each r|s|v (v = 27/28): Safe's ECDSA signature type.
  const sorted = [...signers].sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
  let sigs = "0x";
  for (const s of sorted) sigs += (await s.sign({ hash })).slice(2);
  log(`  Safe ${o.safe} (v${version}, ${threshold}-of-${owners.length}) nonce ${nonce}: ${o.calls.length} call(s)${operation ? " via MultiSendCallOnly" : ""}`);
  for (const c of o.calls) log(`    - ${c.label}`);
  const args = [to, 0n, data, operation, 0n, 0n, 0n, ZERO, ZERO, sigs as Hex];
  // Simulate first: a failing inner call shows up here (GS013 or the inner revert) before any gas is spent.
  await o.pub.simulateContract({ address: o.safe, abi: SAFE_ABI, functionName: "execTransaction", args, account: o.executor.account });
  const tx = await o.executor.writeContract({ address: o.safe, abi: SAFE_ABI, functionName: "execTransaction", args });
  const r = await o.pub.waitForTransactionReceipt({ hash: tx, timeout: 180_000 });
  if (r.status !== "success") throw new Error(`Safe execTransaction reverted: ${tx}`);
  log(`    executed  tx ${tx}  gas ${r.gasUsed}`);
  return { tx, nonce: Number(nonce), calls: o.calls.length };
}
