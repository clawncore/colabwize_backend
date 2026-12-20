ALTER TABLE "pdf_documents" ADD COLUMN IF NOT EXISTS "project_id" TEXT;
ALTER TABLE "pdf_documents" ADD COLUMN IF NOT EXISTS "source_url" TEXT;
CREATE INDEX IF NOT EXISTS "pdf_documents_project_id_idx" ON "pdf_documents"("project_id");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pdf_documents_project_id_fkey') THEN
    ALTER TABLE "pdf_documents"
      ADD CONSTRAINT "pdf_documents_project_id_fkey"
      FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;