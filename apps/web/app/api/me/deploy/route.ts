// Deploy calldata for the user's own RunwayPlan (bytecode + constructor args, the plan hash bound in). The browser
// sends it from the user's wallet; this route never signs.
import { errorText } from "@/lib/result";
import { deployData } from "@/lib/server/wallet";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const b = (await req.json().catch(() => null)) as { evm?: string; plan?: unknown; funding?: string; agent?: string } | null;
  if (!b?.evm || !/^0x[0-9a-fA-F]{40}$/.test(b.evm)) return Response.json({ error: "evm address required" }, { status: 400 });
  const funding = b.funding === "escrow" ? "escrow" : "allowance";
  try {
    return Response.json(await deployData({ evm: b.evm, plan: b.plan, funding, ...(b.agent ? { agent: b.agent } : {}) }));
  } catch (e) {
    return Response.json({ error: errorText(e) }, { status: 400 });
  }
}
