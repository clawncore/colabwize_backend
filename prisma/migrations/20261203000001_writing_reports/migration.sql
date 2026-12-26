-- Writing Reports table for authorship evidence storage
-- Run this in Supabase SQL Editor to create the table

CREATE TABLE IF NOT EXISTS writing_reports (
    shared_id TEXT PRIMARY KEY,
    storage_path TEXT NOT NULL,
    salt TEXT NOT NULL,
    iv TEXT NOT NULL,
    document_name TEXT,
    owner_id TEXT,
    project_id TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_writing_reports_project_id ON writing_reports(project_id);
CREATE INDEX IF NOT EXISTS idx_writing_reports_owner_id ON writing_reports(owner_id);
CREATE INDEX IF NOT EXISTS idx_writing_reports_created_at ON writing_reports(created_at DESC);
