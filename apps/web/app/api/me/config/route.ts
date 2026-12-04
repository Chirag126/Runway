// Public addresses the /me page needs (contracts, chains, the stable token). No secrets.
import { walletConfig } from "@/lib/server/wallet";

export const dynamic = "force-dynamic";

export function GET() {
  return Response.json(walletConfig());
}
