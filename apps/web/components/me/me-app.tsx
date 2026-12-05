"use client";
// "Runway for your wallet" (single-user mode, no multisig). Everything is signed in the user's own EVM wallet
// (MetaMask, or HashPack connected over WalletConnect's EVM namespace): Hedera EVM (chain 296/295) for the plan and
// the DCA vault, the ENS chain (Sepolia) for <label>.users.<root>. The server only reads chains and builds deploy
// calldata; it never holds a key.
import { useAppKit, useAppKitAccount } from "@reown/appkit/react";
import { estimateGas, getAccount, getBalance, getGasPrice, sendTransaction, switchChain, waitForTransactionReceipt } from "@wagmi/core";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { encodeFunctionData, type Address, type Hex } from "viem";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ensureWallet } from "@/components/wallet/wallet-connect";
import { hashscan, type HashscanKind } from "@/lib/links";

type Cfg = {
  network: "testnet" | "mainnet";
  hederaChainId: number;
  ensChainId: number;
  usersName: string;
  runwayUsers: string | null;
  dcaVault: string | null;
  planFactory: string | null;
  stable: { id: string; evm: string; label: string };
  hashscan: string;
  mirrorUrl: string;
  ensChainName: string;
  ready: boolean;
};

const WEIBAR = 10_000_000_000n; // the JSON-RPC relay shows HBAR with 18 decimals; contracts see tinybar (8)
const ABI = {
  users: [
    { type: "function", name: "claim", stateMutability: "nonpayable", inputs: [{ name: "label", type: "string" }], outputs: [{ type: "bytes32" }] },
    { type: "function", name: "setText", stateMutability: "nonpayable", inputs: [{ name: "node", type: "bytes32" }, { name: "key", type: "string" }, { name: "value", type: "string" }], outputs: [] },
  ],
  factory: [{ type: "function", name: "register", stateMutability: "nonpayable", inputs: [{ name: "plan", type: "address" }], outputs: [] }],
  plan: [
    { type: "function", name: "activatePlan", stateMutability: "nonpayable", inputs: [{ name: "expectedHash", type: "bytes32" }], outputs: [] },
    { type: "function", name: "check", stateMutability: "nonpayable", inputs: [], outputs: [] },
    { type: "function", name: "fundEscrow", stateMutability: "payable", inputs: [], outputs: [] },
    { type: "function", name: "setPaused", stateMutability: "nonpayable", inputs: [{ name: "p", type: "bool" }], outputs: [] },
  ],
  vault: [
    { type: "function", name: "configure", stateMutability: "nonpayable", inputs: [{ name: "direction", type: "uint8" }, { name: "weeklyBudget", type: "uint64" }, { name: "maxPerBuy", type: "uint64" }, { name: "maxSlippageBps", type: "uint16" }], outputs: [] },
    { type: "function", name: "stop", stateMutability: "nonpayable", inputs: [], outputs: [] },
  ],
  // HIP-906: an account calls hbarApprove(spender, amount) on ITS OWN address to grant an HBAR allowance
  hbarFacade: [{ type: "function", name: "hbarApprove", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "int256" }], outputs: [{ type: "int64" }] }],
  erc20: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] }],
} as const;

const hbar = (t: string | bigint) => `${(Number(t) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 2 })} HBAR`;
const usd6 = (u: string | bigint) => `$${(Number(u) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const short = (s: string) => (s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s);
const rawMsg = (e: unknown) => (e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message.split("\n")[0]! : String(e));
const msg = (e: unknown) => {
  const m = rawMsg(e);
  const full = e instanceof Error ? e.message : m;
  return /internal accounts cannot include data|Invalid parameters were provided/i.test(full)
    ? `${m} (MetaMask blocks the HIP-906 approve on your own address: choose "escrow" funding, or use HashPack)`
    : m;
};

type Step = { label: string; state: "todo" | "run" | "ok" | "err"; note?: string; href?: string };

function Steps({ steps }: { steps: Step[] }) {
  if (!steps.length) return null;
  return (
    <ol className="mt-3 space-y-1 text-sm">
      {steps.map((s, i) => (
        <li key={i} className="flex items-baseline gap-2">
          <span className={s.state === "ok" ? "text-primary" : s.state === "err" ? "text-destructive" : s.state === "run" ? "text-warning" : "text-muted-foreground"}>
            {s.state === "ok" ? "✓" : s.state === "err" ? "✗" : s.state === "run" ? "…" : "○"}
          </span>
          <span>
            {s.label}
            {s.note ? <span className="text-xs text-muted-foreground"> {s.note}</span> : null}
            {s.href ? (
              <a className="ml-2 text-xs text-primary underline-offset-4 hover:underline" href={s.href} target="_blank" rel="noreferrer">
                view
              </a>
            ) : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      {label}
      {children}
    </label>
  );
}
const input = "h-9 rounded-md border bg-transparent px-2 text-sm text-foreground";

/** AppKit's hooks need createAppKit first: start the wallet, then render the app. */
export default function MeApp({ projectId, network }: { projectId: string | null; network: "testnet" | "mainnet" }) {
  const [ready, setReady] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (projectId) ensureWallet(projectId, network).then(() => setReady(true), (e: unknown) => setErr(msg(e)));
  }, [projectId, network]);
  if (!projectId) return <p className="text-sm text-muted-foreground">Wallet connect is not configured on this deployment (NEXT_PUBLIC_REOWN_PROJECT_ID).</p>;
  if (err) return <p className="text-sm text-destructive">Wallet unavailable: {err}</p>;
  if (!ready) return <p className="text-sm text-muted-foreground">Starting wallet…</p>;
  return <MeInner projectId={projectId} network={network} />;
}

function MeInner({ projectId, network }: { projectId: string; network: "testnet" | "mainnet" }) {
  const { open } = useAppKit();
  const { address, isConnected } = useAppKitAccount();
  const [cfg, setCfg] = useState<Cfg | null>(null);
  const [me, setMe] = useState<Record<string, unknown> | null>(null);
  const [tab, setTab] = useState<"protect" | "dca" | "mine">("mine");
  const evm = address && /^0x[0-9a-fA-F]{40}$/.test(address) ? (address as Address) : null;

  useEffect(() => {
    fetch("/api/me/config").then((r) => r.json()).then(setCfg, () => setCfg(null));
  }, []);
  const refresh = useCallback(() => {
    if (evm) fetch(`/api/me/${evm}`).then((r) => r.json()).then(setMe, () => setMe(null));
  }, [evm]);
  useEffect(refresh, [refresh]);

  /**
   * Sign and wait, on a given chain, through AppKit's wagmi config. `gas` is a ceiling: the limit sent is the
   * node's estimate + 25% (Hedera bills at least 80% of the limit, so a loose fixed limit costs real HBAR).
   * `fixedGas` skips the estimate (precompile calls such as HTS approve, which relays under-estimate).
   * Before sending, the worst-case fee + value is checked against the wallet balance with a readable error.
   */
  const tx = useCallback(
    async (chainId: number, req: { to: Address; data?: Hex; value?: bigint; gas?: bigint; fixedGas?: boolean }) => {
      const config = await ensureWallet(projectId, network);
      if (!config) throw new Error("wallet not ready");
      if (getAccount(config).chainId !== chainId) await switchChain(config, { chainId });
      const from = getAccount(config).address;
      let gas = req.gas;
      if (!req.fixedGas && from) {
        try {
          const est = await estimateGas(config, { account: from, to: req.to, data: req.data, value: req.value, chainId });
          const padded = (est * 125n) / 100n;
          gas = req.gas && padded > req.gas ? req.gas : padded;
        } catch {
          /* keep the ceiling: the node could not estimate (e.g. it would revert); the wallet shows the error */
        }
      }
      if (from && gas) {
        try {
          const [bal, price] = await Promise.all([getBalance(config, { address: from, chainId }), getGasPrice(config, { chainId })]);
          const need = gas * price + (req.value ?? 0n);
          if (bal.value < need) {
            const f = (v: bigint) => (Number(v / 10n ** 12n) / 1e6).toFixed(2);
            throw new Error(`not enough ${bal.symbol}: this step can cost up to ${f(need)}, the wallet holds ${f(bal.value)}. Top up and retry.`);
          }
        } catch (e) {
          if (e instanceof Error && e.message.startsWith("not enough")) throw e;
        }
      }
      const hash = await sendTransaction(config, { to: req.to, data: req.data, value: req.value, gas, chainId });
      const r = await waitForTransactionReceipt(config, { hash, chainId, timeout: 180_000 });
      if (r.status !== "success") throw new Error(`transaction reverted: ${hash}`);
      return { hash, receipt: r };
    },
    [projectId, network],
  );

  if (!isConnected || !address) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Connect your wallet</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p>Runway works with any EVM wallet on Hedera testnet (chain 296) and Sepolia: MetaMask, or HashPack connected over WalletConnect.</p>
          <Button onClick={() => open({ view: "Connect", namespace: "eip155" })}>Connect wallet</Button>
        </CardContent>
      </Card>
    );
  }
  if (!evm) {
    return (
      <p className="text-sm text-muted-foreground">
        Connected with a native Hedera account ({address}). Signing here uses Hedera&apos;s EVM: reconnect with &quot;Connect wallet&quot; (EVM), choosing MetaMask or HashPack&apos;s EVM account.
      </p>
    );
  }
  if (!cfg) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (!cfg.ready) return <p className="text-sm text-muted-foreground">Runway for your wallet is not set up on {cfg.network} yet (pnpm wallet:setup).</p>;

  return (
    <div className="space-y-4">
      <div className="rounded-md border border-warning/30 bg-warning/10 p-3 text-xs text-warning">
        Testnet first. UNAUDITED contracts. You pay your own network fees and the HBAR your plan uses for its scheduled checks. Every step below is a transaction you sign in your wallet.
      </div>
      <div className="flex gap-2">
        {(["mine", "protect", "dca"] as const).map((t) => (
          <Button key={t} size="sm" variant={tab === t ? "default" : "outline"} onClick={() => setTab(t)}>
            {t === "mine" ? "My Runway" : t === "protect" ? "Crash protection" : "Smart DCA"}
          </Button>
        ))}
      </div>
      <NameCard cfg={cfg} me={me} evm={evm} tx={tx} onDone={refresh} />
      {tab === "mine" ? <Mine cfg={cfg} me={me} onRefresh={refresh} /> : null}
      {tab === "protect" ? <Protect cfg={cfg} me={me} evm={evm} tx={tx} onDone={refresh} /> : null}
      {tab === "dca" ? <Dca cfg={cfg} me={me} evm={evm} tx={tx} onDone={refresh} /> : null}
    </div>
  );
}

type Tx = (chainId: number, req: { to: Address; data?: Hex; value?: bigint; gas?: bigint; fixedGas?: boolean }) => Promise<{ hash: Hex; receipt: { contractAddress?: Address | null } }>;
type Me = { account?: { id: string; tinybar: string; stable6: string } | null; name?: { label: string; full: string; node: Hex; records: Record<string, string> } | null; plan?: Record<string, unknown> | null; dca?: Record<string, string | number | boolean> | null; executions?: { topic: string; topicId: string; sequence: number; type: string; at: string; summary: string; refs: { kind: string; id: string }[] }[]; drill?: Record<string, string | number> | null; priceE8?: string | null };

function NameCard({ cfg, me, evm, tx, onDone }: { cfg: Cfg; me: Record<string, unknown> | null; evm: Address; tx: Tx; onDone: () => void }) {
  const m = me as Me | null;
  const [label, setLabel] = useState("");
  const [steps, setSteps] = useState<Step[]>([]);
  // While /api/me loads, `me` is null: show nothing rather than offering a claim for a name the wallet may own.
  if (!m) return <p className="text-sm text-muted-foreground">Checking your name…</p>;
  if (m.name) {
    return (
      <p className="text-sm">
        Your name: <span className="font-mono">{m.name.full}</span> <Badge variant="outline">owned by {short(evm)}</Badge>
      </p>
    );
  }
  const valid = /^[a-z0-9]([a-z0-9-]{1,30}[a-z0-9])$/.test(label);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Claim your free name</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <p className="text-muted-foreground">
          <span className="font-mono">&lt;you&gt;.{cfg.usersName}</span>: your plan hash and status are committed there. You own the records; Runway&apos;s agent may only write your status.
        </p>
        <div className="flex items-end gap-2">
          <Field label="Label (3-32: a-z, 0-9, -)">
            <input className={input} value={label} onChange={(e) => setLabel(e.target.value.toLowerCase())} placeholder="alice" />
          </Field>
          <Button
            disabled={!valid || !cfg.runwayUsers}
            onClick={async () => {
              setSteps([{ label: `claim ${label}.${cfg.usersName} on ${cfg.ensChainName}`, state: "run" }]);
              try {
                const r = await tx(cfg.ensChainId, { to: cfg.runwayUsers as Address, data: encodeFunctionData({ abi: ABI.users, functionName: "claim", args: [label] }), gas: 1_200_000n }); // ~722k used on Sepolia (registry mint + label store)
                setSteps([{ label: `claimed ${label}.${cfg.usersName}`, state: "ok", href: `https://${cfg.ensChainName === "mainnet" ? "" : `${cfg.ensChainName}.`}etherscan.io/tx/${r.hash}` }]);
                onDone();
              } catch (e) {
                setSteps([{ label: "claim failed", state: "err", note: msg(e) }]);
              }
            }}
          >
            Claim
          </Button>
        </div>
        <Steps steps={steps} />
      </CardContent>
    </Card>
  );
}

type Suggestion = { account: string; priceE8?: string; plan: Record<string, unknown> | null; source: string | null; considered: number; passed: number; errors: string[]; error?: string; report: { planHash: string; pass: boolean; failures: string[]; scenarios: { id: string; title: string; pass: boolean; why: string | null; soldTinybar: string; deltaUsd6: string }[] } | null };
const DEFAULT_CUSTOM = { floorDropPct: 15, floorTranchePct: 10, floorTranches: 5, floorIntervalMin: 30, fallbackDropPct: 10, fallbackTranchePct: 10, fallbackTranches: 3, fallbackIntervalMin: 30, stopGapPct: 8, budgetPct: 50, note: "my plan" };

function Protect({ cfg, me, evm, tx, onDone }: { cfg: Cfg; me: Record<string, unknown> | null; evm: Address; tx: Tx; onDone: () => void }) {
  const m = me as Me | null;
  const [amount, setAmount] = useState(100);
  const [custom, setCustom] = useState<typeof DEFAULT_CUSTOM | null>(null);
  const [sug, setSug] = useState<Suggestion | null>(null);
  const [busy, setBusy] = useState(false);
  // MetaMask refuses a dapp transaction to one of its own accounts that carries data ("External transactions to
  // internal accounts cannot include data"), which is exactly the HIP-906 hbarApprove call; escrow works everywhere.
  const [funding, setFunding] = useState<"allowance" | "escrow">("escrow");
  const [gasHbar, setGasHbar] = useState(15);
  const [ownAgent, setOwnAgent] = useState("");
  const [steps, setSteps] = useState<Step[]>([]);
  const hs = (k: string, id: string) => hashscan(cfg.hashscan, k as HashscanKind, id);

  const [demo, setDemo] = useState(false);
  const suggest = async (c: typeof DEFAULT_CUSTOM | null, asDemo = false) => {
    setBusy(true);
    setSug(null);
    setDemo(asDemo);
    try {
      const r = await fetch("/api/me/suggest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ evm, protectHbar: amount, ...(c ? { custom: c } : {}), ...(asDemo ? { demo: true } : {}) }) });
      setSug((await r.json()) as Suggestion);
    } catch (e) {
      setSug({ account: "", plan: null, source: null, considered: 0, passed: 0, errors: [msg(e)], report: null });
    } finally {
      setBusy(false);
    }
  };

  const deploy = async () => {
    if (!sug?.plan || !sug.report) return;
    const list: Step[] = [
      { label: "deploy your RunwayPlan (Hedera)", state: "todo" },
      { label: "register it in PlanFactory", state: "todo" },
      { label: `send ${gasHbar} HBAR for its scheduled checks`, state: "todo" },
      { label: funding === "allowance" ? "grant the plan a capped HBAR allowance (HIP-906)" : "fund the plan's escrow", state: "todo" },
      { label: "activate with the plan hash", state: "todo" },
      { label: "arm the first check", state: "todo" },
      ...(m?.name ? [{ label: `commit plan + hash to ${m.name.full}`, state: "todo" as const }] : []),
    ];
    setSteps(list);
    const set = (i: number, s: Partial<Step>) => setSteps((prev) => prev.map((x, j) => (j === i ? { ...x, ...s } : x)));
    let i = 0;
    try {
      const d = (await (await fetch("/api/me/deploy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ evm, plan: sug.plan, funding, ...(ownAgent ? { agent: ownAgent } : {}) }) })).json()) as { data?: Hex; planHash?: Hex; budgetTinybar?: string; error?: string };
      if (!d.data || !d.planHash) throw new Error(d.error ?? "no deploy data");
      set(i, { state: "run" });
      const dep = await tx(cfg.hederaChainId, { to: undefined as unknown as Address, data: d.data, gas: 9_000_000n });
      const plan = dep.receipt.contractAddress;
      if (!plan) throw new Error("no contract address in the receipt");
      set(i++, { state: "ok", note: short(plan), href: hs("contract", plan) });
      set(i, { state: "run" });
      await tx(cfg.hederaChainId, { to: cfg.planFactory as Address, data: encodeFunctionData({ abi: ABI.factory, functionName: "register", args: [plan] }), gas: 800_000n });
      set(i++, { state: "ok" });
      set(i, { state: "run" });
      await tx(cfg.hederaChainId, { to: plan, value: BigInt(Math.round(gasHbar * 1e8)) * WEIBAR, gas: 100_000n, fixedGas: true });
      set(i++, { state: "ok" });
      set(i, { state: "run" });
      const budget = BigInt(d.budgetTinybar ?? "0");
      if (funding === "allowance") await tx(cfg.hederaChainId, { to: evm, data: encodeFunctionData({ abi: ABI.hbarFacade, functionName: "hbarApprove", args: [plan, budget] }), gas: 400_000n, fixedGas: true });
      else await tx(cfg.hederaChainId, { to: plan, data: encodeFunctionData({ abi: ABI.plan, functionName: "fundEscrow" }), value: budget * WEIBAR, gas: 200_000n });
      set(i++, { state: "ok", note: hbar(budget) });
      set(i, { state: "run" });
      await tx(cfg.hederaChainId, { to: plan, data: encodeFunctionData({ abi: ABI.plan, functionName: "activatePlan", args: [d.planHash] }), gas: 300_000n });
      set(i++, { state: "ok", note: short(d.planHash) });
      set(i, { state: "run" });
      await tx(cfg.hederaChainId, { to: plan, data: encodeFunctionData({ abi: ABI.plan, functionName: "check" }), gas: 4_000_000n });
      set(i++, { state: "ok" });
      if (m?.name && cfg.runwayUsers) {
        set(i, { state: "run" });
        await tx(cfg.ensChainId, { to: cfg.runwayUsers as Address, data: encodeFunctionData({ abi: ABI.users, functionName: "setText", args: [m.name.node, "runway.plan-hash", d.planHash] }), gas: 400_000n });
        await tx(cfg.ensChainId, { to: cfg.runwayUsers as Address, data: encodeFunctionData({ abi: ABI.users, functionName: "setText", args: [m.name.node, "runway.plan", plan] }), gas: 400_000n });
        set(i++, { state: "ok" });
      }
      onDone();
    } catch (e) {
      set(i, { state: "err", note: msg(e) });
    }
  };

  const bal = m?.account ? Number(m.account.tinybar) / 1e8 : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Personal crash protection</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          Pick how much HBAR to protect. Runway&apos;s AI proposes a plan (when to sell, how much per step, when to stop), or you set it yourself; either way it is stress-tested on your amount
          (crashes, V-shaped recoveries, chop) with the contract&apos;s own rules. Then you deploy your own RunwayPlan: it runs on Hedera&apos;s schedule service even when Runway is offline.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <Field label={`HBAR to protect${bal !== null ? ` (you hold ${bal.toFixed(2)})` : ""}`}>
            <input className={input} type="number" min={1} value={amount} onChange={(e) => setAmount(Number(e.target.value))} />
          </Field>
          <Button disabled={busy || !(amount > 0)} onClick={() => suggest(null)}>
            {busy ? "Testing…" : "AI: suggest a plan"}
          </Button>
          <Button variant="outline" onClick={() => setCustom(custom ? null : DEFAULT_CUSTOM)}>
            {custom ? "Hide my own plan" : "Choose it myself"}
          </Button>
          {cfg.network === "testnet" ? (
            <Button variant="outline" disabled={busy || !(amount > 0)} onClick={() => suggest(null, true)} title="Fallback rule triggers at today's price: it sells one small tranche once Runway's heartbeat is older than the timeout">
              Staged outage demo
            </Button>
          ) : null}
        </div>
        {demo ? (
          <p className="rounded-md border border-dashed p-2 text-xs text-muted-foreground">
            Staged demo: the fallback rule fires at any price once Runway&apos;s heartbeat is older than the policy timeout. Deploy it, let a check show HEARTBEAT_FRESH, then stop the agent: after the
            timeout the next scheduled check sells one small tranche (Executed on HashScan) with no agent online.
          </p>
        ) : null}
        {custom ? (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {(Object.keys(DEFAULT_CUSTOM) as (keyof typeof DEFAULT_CUSTOM)[])
              .filter((k) => k !== "note")
              .map((k) => (
                <Field key={k} label={k}>
                  <input className={input} type="number" value={custom[k] as number} onChange={(e) => setCustom({ ...custom, [k]: Number(e.target.value) })} />
                </Field>
              ))}
            <Button className="self-end" disabled={busy} onClick={() => suggest(custom)}>
              Stress-test my plan
            </Button>
          </div>
        ) : null}
        {sug ? (
          <div className="space-y-2 rounded-md border p-3">
            {sug.error ? <p className="text-destructive">{sug.error}</p> : null}
            {sug.errors?.length ? <p className="text-xs text-muted-foreground">{sug.errors.slice(0, 3).join(" · ")}</p> : null}
            {sug.plan && sug.report ? (
              <>
                <p>
                  <Badge variant={sug.report.pass ? "default" : "destructive"}>{sug.report.pass ? "stress test passed" : "stress test failed"}</Badge>{" "}
                  <span className="text-xs text-muted-foreground">
                    {sug.source} plan · {sug.passed}/{sug.considered} candidates passed · hash {short(sug.report.planHash)}
                  </span>
                </p>
                <p className="text-xs italic">{String((sug.plan as { summary?: string }).summary ?? "")}</p>
                <table className="w-full text-xs">
                  <thead className="text-muted-foreground">
                    <tr>
                      <th className="text-left">scenario</th>
                      <th className="text-right">sold</th>
                      <th className="text-right">vs holding</th>
                      <th className="text-right">result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sug.report.scenarios.map((s) => (
                      <tr key={s.id}>
                        <td title={s.title}>{s.id}</td>
                        <td className="text-right font-mono">{hbar(s.soldTinybar)}</td>
                        <td className="text-right font-mono">{usd6(s.deltaUsd6)}</td>
                        <td className={`text-right ${s.pass ? "text-primary" : "text-destructive"}`}>{s.pass ? "pass" : (s.why ?? "fail")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {sug.report.pass || demo ? (
                  <div className="flex flex-wrap items-end gap-3 pt-2">
                    <Field label="Funding">
                      <select className={input} value={funding} onChange={(e) => setFunding(e.target.value as "allowance" | "escrow")}>
                        <option value="allowance">capped allowance (HashPack only: MetaMask blocks HIP-906)</option>
                        <option value="escrow">escrow (HBAR moves into the plan)</option>
                      </select>
                    </Field>
                    <Field label="Plan agent (Runway Protect: your own agent's 0x address; empty = Runway)">
                      <input className={input} value={ownAgent} onChange={(e) => setOwnAgent(e.target.value.trim())} placeholder="0x… (optional)" />
                    </Field>
                    <Field label="HBAR for scheduled checks">
                      <input className={input} type="number" min={5} value={gasHbar} onChange={(e) => setGasHbar(Number(e.target.value))} />
                    </Field>
                    <Button disabled={!!ownAgent && !/^0x[0-9a-fA-F]{40}$/.test(ownAgent)} onClick={deploy}>
                      Sign: deploy and activate
                    </Button>
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
        <Steps steps={steps} />
      </CardContent>
    </Card>
  );
}

function Dca({ cfg, me, evm, tx, onDone }: { cfg: Cfg; me: Record<string, unknown> | null; evm: Address; tx: Tx; onDone: () => void }) {
  const m = me as Me | null;
  const [direction, setDirection] = useState<0 | 1>(1);
  const [weekly, setWeekly] = useState(10);
  const [maxPer, setMaxPer] = useState(3);
  const [slip, setSlip] = useState(100);
  const [weeks, setWeeks] = useState(4);
  const [steps, setSteps] = useState<Step[]>([]);
  const unit = direction === 0 ? "HBAR" : cfg.stable.label;
  const scale = direction === 0 ? 1e8 : 1e6;
  const go = async () => {
    const wk = BigInt(Math.round(weekly * scale));
    const mp = BigInt(Math.round(maxPer * scale));
    const allowance = wk * BigInt(weeks);
    const list: Step[] = [
      { label: `set DCA: ${direction === 0 ? "move HBAR to " + cfg.stable.label : "accumulate HBAR"}, ${weekly} ${unit}/week, max ${maxPer} per buy`, state: "run" },
      { label: `grant the vault a capped allowance: ${weeks} weeks = ${Number(allowance) / scale} ${unit}`, state: "todo" },
    ];
    setSteps(list);
    const set = (i: number, s: Partial<Step>) => setSteps((prev) => prev.map((x, j) => (j === i ? { ...x, ...s } : x)));
    let i = 0;
    try {
      await tx(cfg.hederaChainId, { to: cfg.dcaVault as Address, data: encodeFunctionData({ abi: ABI.vault, functionName: "configure", args: [direction, wk, mp, slip] }), gas: 300_000n });
      set(i++, { state: "ok" });
      set(i, { state: "run" });
      if (direction === 0) await tx(cfg.hederaChainId, { to: evm, data: encodeFunctionData({ abi: ABI.hbarFacade, functionName: "hbarApprove", args: [cfg.dcaVault as Address, allowance] }), gas: 400_000n, fixedGas: true });
      else await tx(cfg.hederaChainId, { to: cfg.stable.evm as Address, data: encodeFunctionData({ abi: ABI.erc20, functionName: "approve", args: [cfg.dcaVault as Address, allowance] }), gas: 1_000_000n, fixedGas: true }); // HTS facade approve: 200k ran out (INSUFFICIENT_GAS)
      set(i++, { state: "ok" });
      onDone();
    } catch (e) {
      set(i, { state: "err", note: msg(e) });
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Smart DCA</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          Runway&apos;s agent sizes one buy a day from your weekly budget: more when HBAR is cheap versus its recent average (or rich, when moving to {cfg.stable.label}), half size when volatility is high.
          The vault enforces your max per buy and weekly budget on-chain, checks the oracle price, and pays the output straight to you. Each decision is logged to HCS with your address.
        </p>
        {m?.dca ? (
          <p>
            Current: <Badge variant={m.dca.active ? "default" : "outline"}>{m.dca.active ? "active" : "stopped"}</Badge> {Number(m.dca.direction) === 0 ? "to " + cfg.stable.label : "into HBAR"}, {String(m.dca.weeklyBudget)} per week, left this week{" "}
            {String(m.dca.remaining)}
          </p>
        ) : null}
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Direction">
            <select className={input} value={direction} onChange={(e) => setDirection(Number(e.target.value) as 0 | 1)}>
              <option value={1}>accumulate HBAR (spend {cfg.stable.label})</option>
              <option value={0}>move HBAR to {cfg.stable.label} (HashPack only: MetaMask blocks HIP-906)</option>
            </select>
          </Field>
          <Field label={`Weekly budget (${unit})`}>
            <input className={input} type="number" value={weekly} onChange={(e) => setWeekly(Number(e.target.value))} />
          </Field>
          <Field label={`Max per buy (${unit})`}>
            <input className={input} type="number" value={maxPer} onChange={(e) => setMaxPer(Number(e.target.value))} />
          </Field>
          <Field label="Max slippage (bps)">
            <input className={input} type="number" value={slip} onChange={(e) => setSlip(Number(e.target.value))} />
          </Field>
          <Field label="Allowance (weeks)">
            <input className={input} type="number" value={weeks} onChange={(e) => setWeeks(Number(e.target.value))} />
          </Field>
          <Button disabled={!(weekly > 0 && maxPer > 0 && maxPer <= weekly)} onClick={go}>
            Sign: start DCA
          </Button>
          {m?.dca?.active ? (
            <Button
              variant="outline"
              onClick={async () => {
                setSteps([{ label: "stop DCA", state: "run" }]);
                try {
                  await tx(cfg.hederaChainId, { to: cfg.dcaVault as Address, data: encodeFunctionData({ abi: ABI.vault, functionName: "stop" }), gas: 100_000n });
                  setSteps([{ label: "DCA stopped (revoke the allowance in your wallet if you like)", state: "ok" }]);
                  onDone();
                } catch (e) {
                  setSteps([{ label: "stop failed", state: "err", note: msg(e) }]);
                }
              }}
            >
              Stop
            </Button>
          ) : null}
        </div>
        <Steps steps={steps} />
      </CardContent>
    </Card>
  );
}

function Mine({ cfg, me, onRefresh }: { cfg: Cfg; me: Record<string, unknown> | null; onRefresh: () => void }) {
  const m = me as (Me & { error?: string }) | null;
  if (!m) return <p className="text-sm text-muted-foreground">Loading your Runway…</p>;
  if (m.error) return <p className="text-sm text-destructive">{m.error}</p>;
  const p = m.plan as null | { address: string; id: string | null; planHash: string; active: boolean; paused: boolean; nextCheckAt: number; checks: number; checksFunded: string; intervalSec: number; gasTinybar: string; budgetRemainingTinybar: string };
  const now = Math.floor(Date.now() / 1000);
  const d = m.drill;
  const hs = (k: string, id: string) => hashscan(cfg.hashscan, k as HashscanKind, id);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader className="flex-row items-center justify-between">
          <CardTitle>My Runway</CardTitle>
          <Button size="sm" variant="outline" onClick={onRefresh}>
            Refresh
          </Button>
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          {m.account ? (
            <>
              <p>
                Account{" "}
                <a className="font-mono text-primary underline-offset-4 hover:underline" href={hs("account", m.account.id)} target="_blank" rel="noreferrer">
                  {m.account.id}
                </a>
              </p>
              <p>
                {hbar(m.account.tinybar)} · {usd6(m.account.stable6)} {cfg.stable.label}
              </p>
            </>
          ) : (
            <p className="text-muted-foreground">This wallet is not a Hedera account yet: send it some testnet HBAR.</p>
          )}
          {p ? (
            <div className="mt-2 space-y-1 border-t pt-2">
              <p>
                Plan{" "}
                <a className="font-mono text-primary underline-offset-4 hover:underline" href={hs("contract", p.id ?? p.address)} target="_blank" rel="noreferrer">
                  {p.id ?? short(p.address)}
                </a>{" "}
                <Badge variant={p.active && !p.paused ? "default" : "outline"}>{!p.active ? "not active" : p.paused ? "paused" : "self-scheduling"}</Badge>
              </p>
              <p className="text-xs text-muted-foreground">hash {short(p.planHash)} · checks run {p.checks} · funded for {p.checksFunded} more (every {Math.round(p.intervalSec / 60)} min now)</p>
              <p className="text-xs text-muted-foreground">
                next check {p.nextCheckAt > now ? `in ${Math.round((p.nextCheckAt - now) / 60)} min` : "due"} · gas {hbar(p.gasTinybar)} · sell budget left {hbar(p.budgetRemainingTinybar)}
              </p>
            </div>
          ) : (
            <p className="mt-2 text-muted-foreground">No personal plan yet (Crash protection tab).</p>
          )}
          {m.name ? <p className="mt-2 text-xs text-muted-foreground">ENS {m.name.full}: status &quot;{m.name.records["runway.status"] || "—"}&quot;</p> : null}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Crash drill: HBAR −30%</CardTitle>
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          {d ? (
            <>
              <p>
                Price ${(Number(d.priceE8) / 1e8).toFixed(5)} → ${(Number(d.shockedPriceE8) / 1e8).toFixed(5)}
              </p>
              <p>Without the plan: {usd6(String(d.valueWithoutUsd6))}</p>
              <p>With your plan (up to {hbar(String(d.maxSellTinybar))} sold): {usd6(String(d.valueWithPlanUsd6))}</p>
              <p className="text-xs text-muted-foreground">
                {Number(d.fires)} rule(s) fire at −30%{Number(d.fallbackFires) ? `; ${d.fallbackFires} fallback rule(s) would too if Runway went silent` : ""}. Upper bound at the shocked price minus max slippage; your plan sells in tranches as the price falls.
              </p>
            </>
          ) : (
            <p className="text-muted-foreground">Deploy a plan to run the drill on it.</p>
          )}
        </CardContent>
      </Card>
      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle>My decisions and executions (HCS)</CardTitle>
        </CardHeader>
        <CardContent>
          {m.executions?.length ? (
            <ul className="divide-y text-sm">
              {m.executions.slice(0, 20).map((x) => (
                <li key={`${x.topicId}-${x.sequence}`} className="py-2">
                  <span className="font-medium">{x.type}</span> <span className="text-xs text-muted-foreground">{new Date(x.at).toLocaleString()}</span>
                  {x.summary ? <p className="text-xs text-muted-foreground">{x.summary}</p> : null}
                  <p className="flex flex-wrap gap-x-3 text-xs">
                    <a className="font-mono text-primary" href={`${cfg.mirrorUrl}/api/v1/topics/${x.topicId}/messages/${x.sequence}`} target="_blank" rel="noreferrer">{`${x.topic} #${x.sequence}`}</a>
                    {x.refs.map((r) => (
                      <a key={`${r.kind}${r.id}`} className="font-mono text-primary" href={hs(r.kind, r.id)} target="_blank" rel="noreferrer">{`${r.kind} ${short(r.id)}`}</a>
                    ))}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">Nothing logged for this wallet yet. The agent decides your DCA once a day.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
