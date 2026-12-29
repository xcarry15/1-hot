'use client'

import { Suspense, useState } from 'react'
import type { FormEvent } from 'react'
import { useSearchParams } from 'next/navigation'
import { ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

export default function AdminLoginPage() {
  return (
    <Suspense fallback={<div className="min-h-[100dvh] bg-muted/20" />}>
      <AdminLoginContent />
    </Suspense>
  )
}

function AdminLoginContent() {
  const searchParams = useSearchParams()
  const [token, setToken] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const nextPath = (() => {
    const next = searchParams.get('next') || '/admin'
    return next.startsWith('/admin') ? next : '/admin'
  })()

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = token.trim()
    if (!value) {
      setError('请输入访问令牌')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const response = await fetch('/api/admin-auth', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: value }),
      })
      const body = await response.json().catch(() => null) as { error?: string } | null
      if (!response.ok) throw new Error(body?.error || '验证失败，请重试')
      // 认证状态刚变化，必须整页导航：客户端 Router Cache 可能缓存了未登录时的
      // /admin 重定向（例如公开页预取产生），继续用 router.replace 会停留在登录页。
      window.location.replace(nextPath)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '验证失败，请重试')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="flex min-h-[100dvh] flex-col items-center justify-center bg-background px-4 py-10">
      <main className="w-full max-w-[380px]">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-card shadow-sm">
            <ShieldCheck className="h-5 w-5 text-foreground" aria-hidden="true" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight">管理后台</h1>
          <p className="mt-1 text-sm text-muted-foreground">输入访问令牌继续</p>
        </div>

        <div className="rounded-xl border border-border bg-card p-6 shadow-[0_1px_2px_rgba(16,24,40,0.04)]">
          <form onSubmit={handleSubmit} className="space-y-4">
            {searchParams.get('error') === 'config' && (
              <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                后台访问尚未开启，请联系管理员。
              </p>
            )}
            {error && (
              <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {error}
              </p>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="admin-token" className="text-xs">访问令牌</Label>
              <Input
                id="admin-token"
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder="API Token"
                autoComplete="current-password"
                disabled={submitting}
                autoFocus
                className="h-10"
              />
            </div>
            <Button type="submit" className="h-10 w-full" disabled={submitting}>
              {submitting ? '验证中…' : '进入后台'}
            </Button>
          </form>
        </div>

        <p className="mt-4 text-center text-xs text-muted-foreground">仅限授权人员使用</p>
      </main>
    </div>
  )
}
