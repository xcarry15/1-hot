-- 历史 AI 失败占位符不再作为业务摘要展示/搜索/导出；仅清理未被人工覆盖的 summary。
UPDATE "articles"
SET "summary" = ''
WHERE "summary" = '[AI 处理失败]'
  AND "manualOverrides" NOT LIKE '%"summary"%';
