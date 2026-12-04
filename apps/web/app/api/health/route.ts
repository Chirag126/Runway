// Liveness for Render's health check and the external pinger. Does not touch the chains, so it answers even
// when RPCs are slow; chain status is on the page itself.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({
    status: "ok",
    service: "runway-web",
    network: process.env.NETWORK ?? null,
    commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null,
    time: new Date().toISOString(),
  });
}
