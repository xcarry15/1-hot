import type { Metadata } from 'next';
import { Suspense } from 'react';
import PublicToolsPage from '@/components/public-tools/public-tools-page';
import PublicToolsSkeleton from '@/components/public-tools/public-tools-skeleton';
import { PUBLIC_BROWSER_SITE_NAME } from '@/lib/public-brand';
import { getPublicToolCategories } from '@/lib/tool-directory-service';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: `工具 · ${PUBLIC_BROWSER_SITE_NAME}`,
  description: '开发选址助手工具中心：按当前启用的分类展示选址、点位、地图与数据分析工具入口。',
  alternates: { canonical: '/tools' },
  robots: { index: true, follow: true },
};

export default function ToolsRoute() {
  return (
    <Suspense fallback={<PublicToolsSkeleton />}>
      <ToolsContent />
    </Suspense>
  );
}

async function ToolsContent() {
  let categories;
  let hasError = false;
  try {
    categories = await getPublicToolCategories();
  } catch (caughtError) {
    console.error('[tools] failed to load tool directory:', caughtError);
    hasError = true;
  }
  return <PublicToolsPage categories={categories ?? []} error={hasError} />;
}
