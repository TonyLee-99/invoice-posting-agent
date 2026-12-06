import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "../db.ts";
import type { InvestigationSource } from "./source.ts";
import { Proposal, validateProposal } from "./proposal.ts";
import { TOOLS, runTool } from "./tools.ts";

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v ?? null) }] });

/**
 * MCP server over the recovery queue: the investigator's read-only tools, a list of open items, and the deterministic
 * proposal check. Each tool call names an item_id; local reads are limited to that item's invoice and posting job
 * (runTool refuses others), ledger reads are realm-wide. Nothing here changes state; resolutions go through
 * RecoveryDesk. bin/mcp.ts connects as ipa_readonly so the database enforces it.
 */
export function buildMcpServer(db: Db, sourceFor: (itemId: number) => InvestigationSource): McpServer {
  const server = new McpServer({ name: "ipa-recovery", version: "0.1.0" });
  const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  server.registerTool("list_open_items", { description: "Open recovery-queue items (id, kind, invoice, bill, opened_at).", inputSchema: {}, annotations: ro }, async () =>
    text((await db.query("select id, kind, invoice_id, outbox_id, bill_id, opened_at from recovery_queue where resolved_at is null order by id")).rows));
  for (const t of TOOLS) {
    server.registerTool(t.name, { description: `${t.description} Local reads are limited to the named recovery item's invoice and job.`, inputSchema: { item_id: z.number().int(), ...t.args.shape }, annotations: ro }, async (a: Record<string, unknown>) => {
      const { item_id, ...rest } = a;
      return text(await runTool(sourceFor(item_id as number), t.name, rest));
    });
  }
  server.registerTool("validate_proposal", { description: "Check a proposed remediation against the deterministic preconditions (no state change). Returns ok and violations.", inputSchema: { item_id: z.number().int(), proposal: Proposal }, annotations: ro }, async (a) =>
    text(await validateProposal(sourceFor(a.item_id), a.proposal)));
  // No auth here: stdio only, spawned by the operator's own client. Served over HTTP it would need the API's key/role check.
  return server;
}
