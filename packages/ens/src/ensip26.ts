// ENSIP-26 agent text records: `agent-context` (free-form, here Markdown) and `agent-endpoint[<protocol>]` URLs.
export const AGENT_CONTEXT_KEY = "agent-context";
export const agentEndpointKey = (protocol: "web" | "mcp" | "a2a" | string) => `agent-endpoint[${protocol}]`;

export function agentContextMarkdown(o: {
  name: string;
  agentName: string;
  hederaNetwork: "testnet" | "mainnet";
  hederaChainId: bigint;
  treasuryId: string;
  agentId: string;
  reportKeys: readonly string[];
  planContract?: string | null;
}): string {
  return [
    `# Runway treasury agent for ${o.name}`,
    "",
    "Runway watches this treasury's runway and executes the board-approved crisis plan. UNAUDITED.",
    "",
    `- Board policy: text records on ${o.name} (verify policy-hash before trusting them).`,
    `- Board: ENSIP-28 accounts[${o.hederaChainId}] on ${o.name}; they must equal the treasury's threshold key.`,
    `- Treasury: Hedera ${o.hederaNetwork} account ${o.treasuryId}.`,
    `- Agent: Hedera ${o.hederaNetwork} account ${o.agentId}; ENS ${o.agentName}.`,
    o.planContract ? `- Active plan contract: ${o.planContract} (runs without the agent; FALLBACK rules after heartbeat-timeout).` : "- Active plan contract: none published yet.",
    `- The agent may write only: ${o.reportKeys.join(", ")}.`,
    `- Payments: see payment-preference (ENSIP-31) on ${o.name}.`,
  ].join("\n");
}
