require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { Client } = require("pg");

const migrations = [
  "20261207000000_academic_email_verification/migration.sql",
  "20261207010000_academic_document_verification/migration.sql",
];

const seedDomains = `
INSERT INTO academic_domains (domain, institution_name, country_code) VALUES
  ('vignan.ac.in', 'Vignan University', 'IN'),
  ('vignanuniversity.org', 'Vignan University', 'IN'),
  ('vfstr.ac.in', 'Vignan''s Foundation for Science, Technology & Research', 'IN'),
  ('mit.edu', 'Massachusetts Institute of Technology', 'US'),
  ('stanford.edu', 'Stanford University', 'US'),
  ('ox.ac.uk', 'University of Oxford', 'GB'),
  ('iitb.ac.in', 'Indian Institute of Technology Bombay', 'IN'),
  ('iitd.ac.in', 'Indian Institute of Technology Delhi', 'IN'),
  ('iitm.ac.in', 'Indian Institute of Technology Madras', 'IN'),
  ('nitw.ac.in', 'National Institute of Technology Warangal', 'IN'),
  ('jntuh.ac.in', 'Jawaharlal Nehru Technological University Hyderabad', 'IN'),
  ('andhrauniversity.edu.in', 'Andhra University', 'IN')
ON CONFLICT (domain) DO NOTHING;
`;

(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();
  try {
    for (const rel of migrations) {
      const file = path.join(__dirname, "..", "prisma", "migrations", rel);
      const sql = fs.readFileSync(file, "utf8");
      console.log("Applying", rel);
      await c.query(sql);
      console.log("OK", rel);
    }
    console.log("Seeding academic_domains…");
    await c.query(seedDomains);
    const count = await c.query("SELECT count(*)::int AS c FROM academic_domains");
    console.log("domains count:", count.rows[0].c);
  } finally {
    await c.end();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
