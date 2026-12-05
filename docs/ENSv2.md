# Runway on ENSv2

ENS is where the board's rules live, where the agent reports, and where anyone (people, other agents, ENS clients)
can check what Runway is allowed to do and what it is doing. Everything here runs on **Sepolia ENSv2** (mainnet
ENSv2 contracts are deployed but not live yet, per docs.ens.domains; see [EVIDENCE.md](EVIDENCE.md)).

All addresses: [`packages/config/deployments/testnet.json`](../packages/config/deployments/testnet.json) → `ens`.

## 1. The name tree

| Name | Resolver | Purpose |
|---|---|---|
| `runwayagent.eth` | PermissionedResolver `0x4C0f…C956` | Board policy, plan hash, board identity, agent records, data market |
| `agent.runwayagent.eth` | same | Resolves to the agent's address |
| `live.runwayagent.eth` | `RunwayOffchainResolver 0x0f44…35f5` (CCIP-Read) | Live runway computed from chain data |
| `users.runwayagent.eth` → `<label>.users.runwayagent.eth` | `RunwayUsers 0xbae0…fa4` | Free names for wallet users, holding their plan |

The name is owned by the board **Safe** `0x6E91…9bc2`; ownership roles moved with the token. All board writes are
batched into single Safe transactions (`pnpm ens:setup`).

## 2. Policy as records, committed by hash

Policy keys (`packages/core/src/policy.ts`): `runway-target`, `monthly-burn`, `upcoming-payments`,
`min-cash-reserve`, `max-trade`, `auto-approve-limit`, `max-slippage`, `allowed-protocols`, `heartbeat-timeout`,
`data-budget`, `policy-version`.

`policy-hash` = the single hash function over the canonical JSON of those records (`packages/core/src/hash.ts`).
The agent refuses to act (and **withholds its heartbeat**) if the records do not match `policy-hash`. The board
approves a plan by writing `plan.approved-hash` and `plan.approved-version` through the Safe (board-only keys: the
agent has no role for them); `pnpm plan:deploy` refuses to deploy a plan whose hash differs, and the Hedera contract
can only be activated with that exact hash.

## 3. Per-key roles: the agent can report but not change its limits

ENSv2's PermissionedResolver supports roles per record key. The Safe holds every role; the agent key gets
`ROLE_SET_TEXT` **only** for its own keys:

| Group | Keys |
|---|---|
| Reports | `report.status`, `report.runway`, `report.last-check`, `report.last-action`, `report.updated` |
| Data market | `buy.hbar-volatility`, `buy.hbar-news`, `buy.sellers` |
| Planner drafts | `plan.draft-hash`, `plan.draft`, `plan.stress`, `plan.diff` |

Role test on Sepolia: the agent wrote `report.status` (tx `0x01fe31fa…6e4e`), and writing `max-trade` reverted with
`EACUnauthorizedAccountRoles`. So even a compromised agent key cannot raise `max-trade` or `auto-approve-limit`.

## 4. Board identity across chains (ENSIP-28)

Each board member signs a consent that binds their **Hedera** account (chain id 296) to `runwayagent.eth`. The agent
recovers each signer and checks that the set matches the treasury's 2-of-3 threshold key on Hedera.

- Match: the agent proceeds.
- Mismatch (someone changed the treasury key without the ENS-approved board): the agent refuses to trade,
  withholds its heartbeat, and logs `signer-mismatch` to the HCS governance topic. We simulated this on testnet
  (HCS governance sequence 1).
- The dashboard shows "3 of 3 consents verified · signers match".

## 5. Live data with CCIP-Read

`live.runwayagent.eth` uses `RunwayOffchainResolver` (ENSIP-10 + EIP-3668):

1. `resolve()` reverts with `OffchainLookup` pointing to `https://runway-web-mdff.onrender.com/api/ccip/{sender}/{data}.json`.
2. The gateway reads Hedera (treasury balances, guarded price) and ENS (burn, payments, reserve) and computes the
   runway with **the agent's own engine** (`liveRunway()` from `@runway/core`). It does not ask the agent.
3. It signs `(resolver, request, expiry, result)`; `resolveWithProof` accepts only the current signer's signature.
   The signer and URLs can be changed only by the Safe.

Served records: `runway`, `runway.stressed` (−30% HBAR), `runway.target`, `runway.inputs`, `runway.asof`,
`runway.status` (the agent's status or "agent unreachable"), `runway.updated`, `url`, `description`.

Because the figure is computed from chain data, it **stays correct while the agent is down**. Check it yourself:
`pnpm ens:live --check` resolves through the Universal Resolver and verifies the signature.

## 6. Agent discovery: ENSIP-26, ENSIP-25, ENSIP-31

| Record | Content |
|---|---|
| `agent-context` (ENSIP-26) | What Runway does, in Markdown |
| `agent-endpoint[...]` (ENSIP-26) | The agent's endpoints |
| `agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][11634]` (ENSIP-25) | Links the name to ERC-8004 agent #11634 on Sepolia (the registry encoded as ERC-7930). Tx `0x1a1c63d9…c97b` |
| payment preference (ENSIP-31, ENSIP-24 data) | ERC-7930 entries for how to pay the agent |

The ERC-8004 registration file (`/api/agent/registration.json`) also carries the agent's HCS-14 UAID, so the same
identity resolves from ENS, Ethereum and Hedera.

## 7. A data market on ENS

The agent publishes its demand and its view of sellers:

- `buy.hbar-volatility`, `buy.hbar-news`: what it wants, its max price and budget left, and why.
- `buy.sellers`: each competing seller's score, buys and latest reading.

Sellers (or anyone) can read demand and reputation from the name; no marketplace server is involved. The Log page
shows this as "Demand board (ENS buy.*)".

## 8. Names for every wallet

`RunwayUsers` is a registrar and resolver in one contract under `users.runwayagent.eth` (its UserRegistry proxy
`0xd206…bf70` was created with ENSv2's VerifiableFactory and attached by a Safe transaction):

- Anyone claims `<label>.users.runwayagent.eth` for free, owned by their EVM address.
- Only the owner can set records. The Runway agent may write only status keys for that name.
- `/me` writes the user's plan contract and plan hash there, so a wallet's crash plan has a readable, verifiable home.

## 9. Scripts

| Command | What it does |
|---|---|
| `pnpm ens:setup` | Resolver + subregistry, policy records, per-key agent roles, one Safe batch, role test |
| `pnpm ens:identity` | ENSIP-28 consents, signer match, simulated mismatch logged to HCS |
| `pnpm plan:approve` | Board approves a drafted plan: re-checks draft hash = ENS `plan.draft-hash` = stress report, then writes `plan.approved-hash` via the Safe |
| `pnpm ens:policy-record --clear <key>` | Test: blank one policy record; the agent must stop heartbeating (restore with `pnpm ens:setup`) |
| `pnpm ens:live --check` | Resolve `live.runwayagent.eth` through CCIP-Read and verify |
| `pnpm agent:id` | ERC-8004 registration + ENSIP-25 link |
| `pnpm wallet:setup` | `RunwayUsers` + `users.runwayagent.eth` |
| `pnpm ens:check` | Read and verify everything above |
