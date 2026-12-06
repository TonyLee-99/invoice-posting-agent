// MCP stdio server over the recovery queue (read-only): `tsx services/posting/src/bin/mcp.ts`.
// Config from env: DATABASE_URL and the QBO_* variables (see src/config.ts). Logs go to stderr; stdout is the protocol.
// Every DB session runs as ipa_readonly, so "read-only" is enforced by Postgres, not by the tool annotations.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { connectReadOnly } from "../db.ts";
import { qboFromEnv } from "../config.ts";
import { LiveSource } from "../investigator/source.ts";
import { buildMcpServer } from "../investigator/mcp.ts";

const db = connectReadOnly(process.env.DATABASE_URL);
const role = (await db.query("select current_user as r, has_table_privilege('invoices', 'INSERT') as w")).rows[0];
if (role.w) {
  process.stderr.write(`refusing to start: session role ${role.r} can write invoices (is the login a member of ipa_readonly?)\n`);
  process.exit(2);
}
const qbo = qboFromEnv(db);
const server = buildMcpServer(db, (id) => new LiveSource(db, qbo, id));
await server.connect(new StdioServerTransport());
process.stderr.write("ipa-recovery MCP server ready\n");
