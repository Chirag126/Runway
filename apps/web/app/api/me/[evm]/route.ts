// My Runway: balances, personal plan state (rules and limits read from the contract), DCA settings and this
// week's remainder, the user's ENS name and records, every HCS record tagged with their address, and a crash drill
// (-30% on HBAR) on their own plan, computed here from the on-chain rules.
import { shockResponse } from "@/lib/profile";
import { errorText } from "@/lib/result";
import { getComputedRunway } from "@/lib/server/profile-data";
import { myRunway } from "@/lib/server/wallet";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ evm: string }> }) {
  const { evm } = await ctx.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(evm)) return Response.json({ error: "evm address required" }, { status: 400 });
  try {
    const [me, run] = await Promise.all([myRunway(evm), getComputedRunway(false)]);
    const priceE8 = run.state === "ok" && run.data.live.price.ok ? run.data.live.price.priceE8 : null;
    let drill = null;
    if (priceE8 && me.plan && me.account) {
      const plan = {
        budgetTinybar: me.plan.budgetRemainingTinybar,
        limits: me.plan.limits,
        rules: me.plan.rules.map((r) => ({ ...r, mode: r.mode === 1 ? "FALLBACK" : "ALWAYS", action: "SELL_HBAR_FOR_USDC" })),
      };
      const s = shockResponse(plan as never, { tinybar: BigInt(me.account.tinybar), usd6: BigInt(me.account.stable6) }, priceE8, 1_000_000n);
      drill = {
        dropPct: 30,
        priceE8: priceE8.toString(),
        shockedPriceE8: s.shockedPriceE8.toString(),
        fires: s.fires.length,
        fallbackFires: s.fallback.length,
        maxSellTinybar: s.maxSellTinybar.toString(),
        valueWithoutUsd6: s.without.valueUsd6.toString(),
        valueWithPlanUsd6: s.withPlan.valueUsd6.toString(),
      };
    }
    return Response.json({ ...me, priceE8: priceE8?.toString() ?? null, drill });
  } catch (e) {
    return Response.json({ error: errorText(e) }, { status: 502 });
  }
}
