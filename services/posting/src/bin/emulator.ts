// QBO emulator as a process (compose / local demo): `tsx services/posting/src/bin/emulator.ts`.
// Listens on EMU_HOST:EMU_PORT and stores a fresh token set in the posting database (DATABASE_URL, owner role) so the
// API and worker can authenticate against it. Simulated: no Intuit service is involved.
import { QboEmulator } from "@ipa/qbo";
import { connect } from "../db.ts";
import { SIM_VENDOR } from "../harness.ts";
import { PgTokenStore } from "../tokens.ts";

const emu = new QboEmulator({ port: Number(process.env.EMU_PORT ?? 4010), host: process.env.EMU_HOST ?? "127.0.0.1", realmId: process.env.QBO_REALM_ID ?? "9341450000000001", clientId: process.env.QBO_CLIENT_ID ?? "emulator-client", clientSecret: process.env.QBO_CLIENT_SECRET ?? "emulator-secret", vendors: [{ id: SIM_VENDOR.qboVendorId, name: SIM_VENDOR.name, currency: "USD" }] });
const url = await emu.start();
const db = connect(process.env.DATABASE_URL);
const store = new PgTokenStore(db);
const t = emu.issueTokens();
const cur = await store.load();
await store.swap({ accessToken: t.accessToken, refreshToken: t.refreshToken, accessExpiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 8e9, realmId: emu.realmId }, cur?.version ?? 0);
await db.end();
process.stdout.write(JSON.stringify({ level: "info", msg: "emulator ready", url, realmId: emu.realmId }) + "\n");
process.on("SIGTERM", () => void emu.stop().then(() => process.exit(0)));
