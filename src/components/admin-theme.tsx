'use client'

import { useEffect } from 'react'

/** 管理后台主题作用域：让 Portal 弹层也继承后台配色与控件规范。 */
export default function AdminTheme({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    document.body.classList.add('admin')
    return () => document.body.classList.remove('admin')
  }, [])
  return <>{children}</>
}
