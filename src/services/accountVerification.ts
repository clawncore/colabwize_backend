import { prisma } from "../lib/prisma";

export type AccountVerification = {
  status: "VERIFIED" | "PENDING" | "EXPIRED" | "UNVERIFIED";
  method: "ENROLLMENT" | "ACADEMIC_EMAIL" | "ORCID" | "RESEARCHER_PAPER" | null;
};

/** Single source of truth for whether an account is academically verified. */
export async function getAccountVerification(id: string): Promise<AccountVerification> {
  const [data] = await prisma.$queryRaw<AccountVerification[]>`
    WITH evidence AS (
      SELECT
        EXISTS (SELECT 1 FROM academic_document_reviews WHERE user_id = ${id}
          AND document_kind <> 'RESEARCHER_PAPER'
          AND status = 'VERIFIED' AND enrollment_expires_at > now()) AS enrollment,
        EXISTS (SELECT 1 FROM academic_document_reviews WHERE user_id = ${id}
          AND document_kind = 'RESEARCHER_PAPER'
          AND status = 'VERIFIED' AND enrollment_expires_at > now()) AS researcher_paper,
        EXISTS (SELECT 1 FROM academic_email_verifications WHERE user_id = ${id} AND expires_at > now()) AS academic_email,
        EXISTS (SELECT 1 FROM orcid_connections c JOIN user_surveys survey ON survey.user_id = c.user_id
          WHERE c.user_id = ${id} AND c.environment = 'member'
            AND survey.role IN ('Supervisor', 'Professor/Faculty')) AS orcid,
        EXISTS (SELECT 1 FROM academic_document_reviews WHERE user_id = ${id}
          AND status = 'PENDING_REVIEW' AND review_deadline > now()) AS pending,
        (EXISTS (SELECT 1 FROM academic_email_verifications WHERE user_id = ${id} AND expires_at <= now())
          OR EXISTS (SELECT 1 FROM academic_document_reviews WHERE user_id = ${id} AND
            ((status = 'VERIFIED' AND enrollment_expires_at <= now())
              OR (status = 'PENDING_REVIEW' AND review_deadline <= now()) OR status = 'EXPIRED'))) AS expired
    )
    -- Student badge needs BOTH school email + approved enrollment doc (GitHub-style).
    -- ORCID alone still verifies researcher / faculty accounts.
    SELECT CASE
        WHEN enrollment AND academic_email THEN 'VERIFIED'
        WHEN researcher_paper THEN 'VERIFIED'
        WHEN orcid THEN 'VERIFIED'
        WHEN academic_email AND pending THEN 'PENDING'
        WHEN expired THEN 'EXPIRED'
        ELSE 'UNVERIFIED'
      END AS status,
      CASE
        WHEN enrollment AND academic_email THEN 'ENROLLMENT'
        WHEN researcher_paper THEN 'RESEARCHER_PAPER'
        WHEN orcid THEN 'ORCID'
        ELSE NULL
      END AS method
    FROM evidence
  `;
  return data ?? { status: "UNVERIFIED", method: null };
}