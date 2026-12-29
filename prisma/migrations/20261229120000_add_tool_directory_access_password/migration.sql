-- Add optional entry password verifier and token version to tool directory items.
-- Existing rows remain public (NULL hash, version 0).
ALTER TABLE "tool_directory_items" ADD COLUMN "accessPasswordHash" TEXT;
ALTER TABLE "tool_directory_items" ADD COLUMN "accessPasswordVersion" INTEGER NOT NULL DEFAULT 0;
