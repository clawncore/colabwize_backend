require("dotenv").config();
const { Client } = require("pg");

const c = new Client({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

(async () => {
  await c.connect();
  const r = await c.query(`
    select
      to_regclass('public.academic_email_verifications')::text as email_v,
      to_regclass('public.academic_document_reviews')::text as docs,
      to_regclass('public.academic_domains')::text as domains,
      to_regclass('public.academic_email_challenges')::text as challenges,
      to_regclass('public.academic_document_evidence')::text as evidence,
      to_regclass('public.academic_verification_audit')::text as audit
  `);
  console.log(r.rows[0]);

  // Try the exact status query shape
  try {
    await c.query(`
      SELECT institution_name, country_code, verified_at, expires_at
      FROM academic_email_verifications WHERE user_id = $1
    `, ["test"]);
    console.log("email_verifications query: OK");
  } catch (e) {
    console.log("email_verifications query FAIL:", e.message);
  }

  try {
    await c.query(`
      SELECT id, institution_name, document_kind, created_at, enrollment_expires_at,
        CASE WHEN (status = 'PENDING_REVIEW' AND review_deadline <= now())
          OR (status = 'VERIFIED' AND enrollment_expires_at <= now()) THEN 'EXPIRED' ELSE status END AS status
      FROM academic_document_reviews WHERE user_id = $1
      ORDER BY created_at DESC LIMIT 3
    `, ["test"]);
    console.log("document_reviews query: OK");
  } catch (e) {
    console.log("document_reviews query FAIL:", e.message);
  }

  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
