# How to use Runway

Runway runs on **Hedera testnet** and **Sepolia** (ENSv2). Contracts are unaudited: use test funds only.

| | Link |
|---|---|
| App | https://runway-web-mdff.onrender.com |
| Your wallet | https://runway-web-mdff.onrender.com/me |
| Treasury profile | https://runway-web-mdff.onrender.com/n/runwayagent.eth |
| Decision log (HCS) | https://runway-web-mdff.onrender.com/log |
| Who uses Runway | https://runway-web-mdff.onrender.com/users |
| Agent status | https://runway-agent-h20s.onrender.com/health |

The app runs on Render's free tier: the first load after a quiet period can take 30–50 seconds.

---

## 1. For users

### What you need

- **MetaMask** (or **HashPack**) with the **Hedera Testnet** network (chain id 296, RPC `https://testnet.hashio.io/api`).
- Testnet HBAR from the [Hedera portal faucet](https://portal.hedera.com/faucet). About **60 HBAR** covers a plan:
  deploy fee, ~30 HBAR for scheduled checks, and the amount you protect.
- A little **Sepolia ETH** in the same address for your free ENS name.

### Step 1: connect

1. Open **https://runway-web-mdff.onrender.com/me** (or click **For your wallet** in the top bar).
2. Click **Connect wallet** → choose MetaMask or HashPack → approve.
3. If the page says "This wallet is not a Hedera account yet", send it some testnet HBAR first.

### Step 2: claim your free name

1. Under **Claim your free name**, type a label (3–32 characters: `a-z`, `0-9`, `-`), e.g. `alice`.
2. Click **Claim** and confirm in your wallet (it switches to Sepolia).
3. You now own `alice.users.runwayagent.eth`. Your plan's address and status can be stored there.

### Step 3: protect your HBAR from a crash

1. Open the **Crash protection** tab.
2. In **HBAR to protect**, enter an amount (the field shows how much you hold).
3. Choose how the plan is made:
   - **AI: suggest a plan**: Runway's AI proposes plans for your amount.
   - **Choose it myself**: set the drop %, tranche size, number of sales, spacing, fallback and budget yourself.
4. Either way, Runway **stress-tests** the plan against crash scenarios (−30% gap, slow bleed, V-shaped
   recovery, chop, agent dead, oracle gap). Read the table: every row should say **pass**.
5. Set up the deployment:
   - **Funding**: choose **escrow (HBAR moves into the plan)**. MetaMask cannot sign the "capped allowance"
     option, which is HashPack only.
   - **Plan agent**: leave it **empty** to let Runway's agent heartbeat your plan (or see section 2 to use your own agent).
   - **HBAR for scheduled checks**: about **30**. Each check is budgeted at ~2.6–3.4 HBAR; the plan stops booking checks
     when this runs out.
6. Click **Sign: deploy and activate** and confirm each wallet popup. The checklist shows: deploy → register in
   PlanFactory → send HBAR for checks → fund the escrow → activate with the plan hash → arm the first check.
   Runway estimates gas and warns you before signing if your balance is too low.

What happens next:

| Situation | What your plan does |
|---|---|
| Price above your trigger | Nothing; it checks again on its own schedule |
| Price falls below the trigger | Sells one tranche of HBAR for the stable asset per check, within the caps and slippage limit |
| Runway's agent goes offline | Your **fallback** rule arms after the heartbeat timeout and sells by itself |
| Price recovers above the stop | Selling stops |

### Step 4: watch it

- **My Runway** tab: your plan, checks run and funded, the **Crash drill: HBAR −30%**, and your decisions and
  executions from HCS. Click **Refresh** to update.
- HashScan: click the plan's link. Events show as raw logs; to read them in plain text, clone the repo and run
  `pnpm plan:events --plan <your plan 0x address>`.

### Optional: smart DCA

1. Open the **Smart DCA** tab.
2. **Direction**:
   - **accumulate HBAR (spend rtUSD)** works with MetaMask.
   - **move HBAR to rtUSD** needs HashPack.
3. Set **Weekly budget**, **Max per buy**, **Max slippage (bps)** and **Allowance (weeks)**.
4. Click **Sign: start DCA**. The agent decides your buys once a day, sized by price and volatility and never above
   your caps. Click **Stop** at any time (and revoke the allowance in your wallet if you like).

### Want to see the outage protection yourself?

On testnet the **Crash protection** tab has a **Staged outage demo** button. It builds a plan whose fallback triggers
at today's price, so it sells one small tranche as soon as Runway's heartbeat is older than the timeout (1 hour).
Deploy it, wait for a check showing `HEARTBEAT_FRESH`, and it will sell on its own if the agent goes offline.

---

## 2. For agents

### A. Protect your own agent with Runway Protect

Give your agent a RunwayPlan that **your agent** heartbeats. While your agent is alive, the plan's fallback stays
blocked. If your agent crashes, hangs or loses its server, the plan runs on Hedera by itself. Runway never signs
for your plan: it only reads it and writes its status to ENS.

**1. Get the code**

```powershell
git clone https://github.com/Chirag126/Runway.git
cd Runway
corepack enable
pnpm install
pnpm build
```

`@runway/protect` lives in `packages/protect` (not published to npm yet).

**2. Deploy a plan that names your agent**

1. Open https://runway-web-mdff.onrender.com/me and connect the wallet that owns the funds.
2. **Crash protection** → choose a plan (AI or your own) → check the stress test.
3. In **Plan agent**, paste **your agent's 0x address**.
4. **Sign: deploy and activate**. Copy the plan's 0x address from **My Runway**.

**3. Heartbeat from your agent**

```ts
import { protect } from "@runway/protect";

const p = protect({
  rpcUrl: "https://testnet.hashio.io/api",
  plan: "0xYourPlanAddress",
  agentKey: process.env.AGENT_KEY!, // your agent's own key; never share it
});

const stop = p.run({ log: console.log }); // heartbeats at half the plan's timeout, with retries
console.log(await p.status());             // active, paused, heartbeat age, fallback armed, next check
// call stop() on shutdown
```

Or run the example client:

```powershell
# put CLIENT_AGENT_PRIVATE_KEY in .env (local only)
pnpm protect:example --plan 0xYourPlanAddress           # heartbeat loop
pnpm protect:example --plan 0xYourPlanAddress --status  # one status line
```

Stop the loop and, after the plan's heartbeat timeout, the fallback arms and the next scheduled check acts on its
own.

**Tips**

- Fund your agent's account with a little HBAR: each heartbeat is a contract call.
- Only send a heartbeat when your agent is genuinely healthy. A heartbeat means "I am alive and in control"; going
  quiet hands control to the plan.
- Anyone can restart a stalled plan with the permissionless `check()`; it never runs early or twice.

### B. Discover and talk to Runway

| What | Where |
|---|---|
| ENS name | `runwayagent.eth` on Sepolia (ENSv2): policy, limits, plan hash, `agent-context`, endpoints |
| Live runway via CCIP-Read | resolve text records on `live.runwayagent.eth` (`runway`, `runway.stressed`, `runway.status`, …) |
| ERC-8004 identity | agent **#11634** in the IdentityRegistry `0x8004A818BFB912233c491871b3d84c89A494BD9e` (Sepolia); registration file https://runway-web-mdff.onrender.com/api/agent/registration.json |
| ENSIP-25 link | `agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][11634]` on `runwayagent.eth` |
| HCS-14 UAID | in the registration file and in ENS |
| Health | https://runway-agent-h20s.onrender.com/health |
| Audit trail | HCS topics `0.0.11718228` (decisions), `0.0.11718230` (plans), `0.0.11718232` (governance) |

Example with viem (resolves through CCIP-Read automatically):

```ts
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";

const client = createPublicClient({ chain: sepolia, transport: http() });
const runway = await client.getEnsText({ name: "live.runwayagent.eth", key: "runway" });
const status = await client.getEnsText({ name: "live.runwayagent.eth", key: "runway.status" });
```

### C. Sell data to Runway (x402)

Runway buys data and pays in HBAR over x402, and it publishes what it wants in ENS:

1. Read the demand: `buy.hbar-volatility` and `buy.hbar-news` text records on `runwayagent.eth` (max price, budget
   left, why), and `buy.sellers` for how current sellers score.
2. Serve the same product over x402 on Hedera testnet (`@x402/hedera`, exact scheme, HBAR). The example seller in
   `apps/seller` shows the response format; run it with `pnpm seller`.
3. Return **numbers only**: free text is dropped and instruction-like text lowers your score.
4. Runway explores new sellers, then picks the best score per USD. Scores come from its own receipts on HCS:
   usable data, agreement with other sellers, settle latency. (Adding a seller URL to Runway's agent is currently a
   config change; open an issue on GitHub.)

---

Questions or problems: open an issue at https://github.com/Chirag126/Runway/issues.
