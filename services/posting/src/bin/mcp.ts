// MCP stdio server over the recovery queue (read-only): `tsx services/posting/src/bin/mcp.ts`.
// Config from env: DATABASE_URL and the QBO_* variables (see src/config.ts). Logs go to stderr; stdout is the protocol.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { connect } from "../db.ts";
import { qboFromEnv } from "../config.ts";
import { LiveSource } from "../investigator/source.ts";
import { buildMcpServer } from "../investigator/mcp.ts";

const db = connect(process.env.DATABASE_URL);
const qbo = qboFromEnv(db);
const server = buildMcpServer(db, (id) => new LiveSource(db, qbo, id));
await server.connect(new StdioServerTransport());
process.stderr.write("ipa-recovery MCP server ready\n");
