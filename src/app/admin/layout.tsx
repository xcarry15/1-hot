import type { Metadata } from 'next'
import AdminTheme from '@/components/admin-theme'

export const metadata: Metadata = {
  robots: { index: false, follow: false },
}

export default function AdminLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <AdminTheme>{children}</AdminTheme>
}
