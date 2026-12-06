import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "../db.ts";
import type { InvestigationSource } from "./source.ts";
import { Proposal, validateProposal } from "./proposal.ts";
import { TOOLS, runTool } from "./tools.ts";

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v ?? null) }] });

/**
 * MCP server over the recovery queue: the investigator's read-only tools (each scoped by item_id), a list of open
 * items, and the deterministic proposal check. Nothing here changes state; resolutions go through RecoveryDesk.
 */
export function buildMcpServer(db: Db, sourceFor: (itemId: number) => InvestigationSource): McpServer {
  const server = new McpServer({ name: "ipa-recovery", version: "0.1.0" });
  const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  server.registerTool("list_open_items", { description: "Open recovery-queue items (id, kind, invoice, bill, opened_at).", inputSchema: {}, annotations: ro }, async () =>
    text((await db.query("select id, kind, invoice_id, outbox_id, bill_id, opened_at from recovery_queue where resolved_at is null order by id")).rows));
  for (const t of TOOLS) {
    server.registerTool(t.name, { description: `${t.description} Scoped to one recovery item.`, inputSchema: { item_id: z.number().int(), ...t.args.shape }, annotations: ro }, async (a: Record<string, unknown>) => {
      const { item_id, ...rest } = a;
      return text(await runTool(sourceFor(item_id as number), t.name, rest));
    });
  }
  server.registerTool("validate_proposal", { description: "Check a proposed remediation against the deterministic preconditions (no state change). Returns ok and violations.", inputSchema: { item_id: z.number().int(), proposal: Proposal }, annotations: ro }, async (a) =>
    text(await validateProposal(sourceFor(a.item_id), a.proposal)));
  return server;
}
