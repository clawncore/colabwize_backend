import { readFile } from "node:fs/promises";
import dotenv from "dotenv";
import pg from "pg";

dotenv.config({ path: new URL("../.env", import.meta.url) });
const file = process.argv[2];
const connectionString = process.env.DIRECT_URL || process.env.DATABASE_URL;
if (!file || !connectionString) {
  throw new Error("Supply the local Hipo JSON file and configure DIRECT_URL or DATABASE_URL.");
}

const registry = JSON.parse(await readFile(file, "utf8"));
if (!Array.isArray(registry)) throw new Error("Expected an array of university records.");
const domains = new Map();
const ambiguous = new Set();
for (const school of registry) {
  const name = typeof school?.name === "string" ? school.name.trim() : "";
  const country = school?.alpha_two_code;
  if (!name || typeof country !== "string" || !/^[A-Z]{2}$/.test(country) || !Array.isArray(school.domains)) continue;
  for (const value of school.domains) {
    const domain = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) continue;
    const existing = domains.get(domain);
    if (existing && (existing.institution_name !== name || existing.country_code !== country)) ambiguous.add(domain);
    domains.set(domain, { domain, institution_name: name, country_code: country });
  }
}
for (const domain of ambiguous) domains.delete(domain);
if (!domains.size) throw new Error("No unambiguous academic domains found.");

const client = new pg.Client({ connectionString });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("LOCK TABLE academic_domains IN SHARE ROW EXCLUSIVE MODE");
  await client.query("DELETE FROM academic_domains");
  await client.query(`
    INSERT INTO academic_domains (domain, institution_name, country_code)
    SELECT domain, institution_name, country_code
    FROM jsonb_to_recordset($1::jsonb) AS entry(domain text, institution_name text, country_code text)
  `, [JSON.stringify([...domains.values()])]);
  await client.query("COMMIT");
  console.log(`Imported ${domains.size} domains. Skipped ${ambiguous.size} conflicting domains.`);
} finally {
  await client.end();
}
