// Apply migrations as the schema owner: `tsx services/posting/src/bin/migrate.ts`.
// IPA_APP_LOGIN=<role> also grants the least-privilege ipa_app role (migration 004) to that login role.
import { connect, migrate } from "../db.ts";

const db = connect(process.env.DATABASE_URL);
await migrate(db);
const login = process.env.IPA_APP_LOGIN;
if (login) {
  if (!/^[a-z_][a-z0-9_]*$/.test(login)) throw new Error("IPA_APP_LOGIN must be a plain role name");
  await db.query(`grant ipa_app to ${login}`);
}
const n = (await db.query("select count(*)::int as n from schema_migrations")).rows[0].n;
process.stdout.write(JSON.stringify({ level: "info", msg: "migrations applied", migrations: n, grantedTo: login ?? null }) + "\n");
await db.end();
