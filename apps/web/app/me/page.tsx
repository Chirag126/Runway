// "Runway for your wallet": single-user mode (no multisig) on the same contracts and agent. Personal crash protection
// (your own RunwayPlan), smart DCA (the shared DcaVault, within your caps), and My Runway with a crash drill.
import type { Metadata } from "next";
import { MeLoader } from "@/components/me/me-loader";
import { webConfig } from "@/lib/server/config";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Runway for your wallet" };

export default function MePage() {
  const c = webConfig();
  return (
    <main className="mx-auto max-w-6xl px-6 pb-16">
      <section className="py-10">
        <p className="text-sm text-primary">Runway for your wallet</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Crash protection and smart DCA for your own HBAR</h1>
        <p className="mt-3 max-w-2xl text-muted-foreground">
          The same AI planner, stress test and self-scheduling plan contract the treasury uses, for one wallet. You sign everything; your plan keeps running on Hedera even if Runway is down.
        </p>
      </section>
      <MeLoader projectId={c.reownProjectId} network={c.network} />
    </main>
  );
}
