ALTER TABLE "articles" ADD COLUMN "technicalIgnoredStages" TEXT NOT NULL DEFAULT '';
UPDATE "articles" SET "technicalIgnoredStages" = '|process|ai|cluster|push|'
  WHERE "technicalIgnoredAt" IS NOT NULL;
