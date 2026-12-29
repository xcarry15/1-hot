'use client'

import { useMemo, useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { CheckCircle2, Clock3, Globe2, Loader2, Zap, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import type { ProxyCandidate } from '@/contracts/proxy'
import {
  testAllOutboundProxies,
  testOutboundProxy,
  type ProxyTestResult,
} from '@/features/settings-api.client'
import type { Settings } from './types'

interface Props {
  settings: Settings
  setSettings: React.Dispatch<React.SetStateAction<Settings>>
  sensitiveStatus: 'idle' | 'loading' | 'ready' | 'error'
  onRetrySensitive: () => void
}

export default function ProxyTab({ settings, setSettings, sensitiveStatus, onRetrySensitive }: Props) {
  const [testing, setTesting] = useState(false)
  const [testingAll, setTestingAll] = useState(false)
  const [result, setResult] = useState<ProxyTestResult | null>(null)
  const [testingCandidates, setTestingCandidates] = useState<Record<string, boolean>>({})
  const [candidateResults, setCandidateResults] = useState<Record<string, ProxyTestResult>>({})
  const [candidates, setCandidates] = useState<ProxyCandidate[]>([])
  const [sourceCount, setSourceCount] = useState(0)
  const [sourceErrors, setSourceErrors] = useState<string[]>([])
  const [fastestUrl, setFastestUrl] = useState<string | undefined>()

  const updateProxyUrl = (value: string) => {
    setSettings((current) => ({ ...current, outbound_proxy_url: value }))
    setResult(null)
  }

  const testProxy = async () => {
    const proxyUrl = settings.outbound_proxy_url.trim()
    if (!proxyUrl) {
      toast.error('请先填写代理地址')
      return
    }
    setTesting(true)
    setResult(null)
    try {
      const nextResult = await testOutboundProxy(proxyUrl)
      setResult(nextResult)
      if (nextResult.success) {
        toast.success(`代理连通成功（HTTP ${nextResult.status}，${nextResult.latencyMs}ms）`)
      } else {
        toast.error(nextResult.error || '代理测试失败')
      }
    } catch {
      const nextResult = { success: false, error: '代理测试请求失败' }
      setResult(nextResult)
      toast.error(nextResult.error)
    } finally {
      setTesting(false)
    }
  }

  const testCandidate = async (url: string) => {
    setTestingCandidates((current) => ({ ...current, [url]: true }))
    try {
      const nextResult = await testOutboundProxy(url)
      setCandidateResults((current) => ({ ...current, [url]: nextResult }))
      if (nextResult.success) toast.success(`节点测试成功（${nextResult.latencyMs}ms）`)
      else toast.error(nextResult.error || '节点测试失败')
      return nextResult
    } catch {
      const nextResult = { success: false, error: '节点测试请求失败' }
      setCandidateResults((current) => ({ ...current, [url]: nextResult }))
      toast.error(nextResult.error)
      return nextResult
    } finally {
      setTestingCandidates((current) => ({ ...current, [url]: false }))
    }
  }

  const testAllCandidates = async () => {
    setTestingAll(true)
    setCandidates([])
    setSourceCount(0)
    setCandidateResults({})
    setSourceErrors([])
    setFastestUrl(undefined)
    try {
      const batch = await testAllOutboundProxies()
      setCandidates(batch.results.map(({ url, label }) => ({ url, label })))
      setSourceCount(batch.sourceCount)
      const nextResults = Object.fromEntries(batch.results.map((item) => [item.url, item]))
      setCandidateResults(nextResults)
      setSourceErrors(batch.sourceErrors)
      setFastestUrl(batch.fastestUrl)
      const successCount = batch.results.filter((item) => item.success).length
      if (batch.fastestUrl) {
        const fastest = batch.results.find((item) => item.url === batch.fastestUrl)
        toast.success(`测试完成：${successCount}/${batch.results.length} 个可用，最快 ${fastest?.latencyMs}ms`)
      } else {
        toast.error(batch.results.length > 0
          ? `测试完成：${successCount}/${batch.results.length} 个代理可用，暂无可用节点`
          : '暂未获取到免费代理，请稍后刷新重试')
      }
    } catch {
      toast.error('批量代理测试请求失败')
    } finally {
      setTestingAll(false)
    }
  }

  const anyCandidateTesting = useMemo(
    () => Object.values(testingCandidates).some(Boolean),
    [testingCandidates],
  )

  if (sensitiveStatus !== 'ready') {
    return (
      <div className="space-y-4">
        <Card className="py-0">
          <CardContent className="space-y-3 p-4">
            <div className="flex items-center gap-2 border-b border-border pb-3">
              <Globe2 className="h-4 w-4 text-muted-foreground" />
              <span className="text-sm font-semibold">全局出站代理</span>
            </div>
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted-foreground">
                {sensitiveStatus === 'error' ? '配置读取失败，为保护已有设置已锁定编辑。' : '正在读取已保存的配置…'}
              </span>
              {sensitiveStatus === 'error' && (
                <Button type="button" size="sm" variant="outline" className="h-8 shrink-0 px-3 text-xs" onClick={onRetrySensitive}>
                  重试
                </Button>
              )}
            </div>
            <div className="h-16 animate-pulse rounded-lg bg-muted/50" aria-hidden="true" />
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <Card className="py-0">
        <CardContent className="space-y-4 p-4">
          <div className="flex items-center gap-2 border-b border-border pb-3">
            <Globe2 className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm font-semibold">全局出站代理</span>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="outbound-proxy-url" className="text-xs">代理地址</Label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id="outbound-proxy-url"
                type="url"
                value={settings.outbound_proxy_url}
                onChange={(event) => updateProxyUrl(event.target.value)}
                className="h-8 flex-1 font-mono text-xs"
                placeholder="http://用户名:密码@主机:端口"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 shrink-0 gap-1.5 px-3 text-xs"
                disabled={testing || !settings.outbound_proxy_url.trim()}
                onClick={() => void testProxy()}
              >
                {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                {testing ? '测试中...' : '测试连通性'}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">保存后用于抓取、AI、模型列表和 Webhook；留空直连，支持 HTTP/HTTPS 及认证信息。</p>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label className="text-xs">免费代理候选{sourceCount > 0 ? `（${sourceCount} 个来源）` : ''}</Label>
              <div className="flex items-center gap-1.5">
                {fastestUrl && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 gap-1 px-2.5 text-xs"
                    disabled={testingAll || anyCandidateTesting}
                    onClick={() => updateProxyUrl(fastestUrl)}
                  >
                    <Zap className="h-3 w-3" />
                    使用最快
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1 px-2.5 text-xs"
                  disabled={testingAll || anyCandidateTesting || testing}
                  onClick={() => void testAllCandidates()}
                >
                  {testingAll ? <Loader2 className="h-3 w-3 animate-spin" /> : <Zap className="h-3 w-3" />}
                  {testingAll ? '获取并测速中...' : '获取并测速全部'}
                </Button>
              </div>
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              {candidates.map((candidate) => {
                const candidateResult = candidateResults[candidate.url]
                const candidateTesting = testingCandidates[candidate.url] === true
                const isFastest = fastestUrl === candidate.url
                return (
                  <div key={candidate.url} className={`flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2 text-xs ${isFastest ? 'border-amber-300 bg-amber-50/60' : 'border-border bg-card'}`}>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium">{candidate.label}</span>
                        {isFastest && <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800">最快</span>}
                      </div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground" title={candidate.url}>{candidate.url}</div>
                      <div className="flex min-h-4 items-center gap-1 text-[11px]">
                        {candidateTesting ? (
                          <span className="text-muted-foreground"><Loader2 className="mr-1 inline h-3 w-3 animate-spin" />测试中</span>
                        ) : candidateResult?.success ? (
                          <span className="text-emerald-700"><Clock3 className="mr-1 inline h-3 w-3" />{candidateResult.latencyMs}ms · HTTP {candidateResult.status}</span>
                        ) : candidateResult ? (
                          <span className="truncate text-red-700" title={candidateResult.error}>{candidateResult.error || '不可用'}</span>
                        ) : (
                          <span className="text-muted-foreground">未测试</span>
                        )}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 shrink-0 px-1.5 text-[11px]"
                      disabled={testingAll || anyCandidateTesting || testing}
                      onClick={() => updateProxyUrl(candidate.url)}
                    >
                      使用
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 shrink-0 px-1.5 text-[11px]"
                      disabled={testingAll || anyCandidateTesting || testing}
                      onClick={() => void testCandidate(candidate.url)}
                    >
                      测试
                    </Button>
                  </div>
                )
              })}
            </div>
            {candidates.length === 0 && !testingAll && (
              <p className="rounded-lg border border-dashed border-border-strong bg-muted/20 px-3 py-3 text-xs text-muted-foreground">
                点击「获取并测速全部」获取公开候选节点。
              </p>
            )}
            {sourceErrors.length > 0 && (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer">部分列表源不可用（{sourceErrors.length} 个），已使用其他来源</summary>
                <ul className="mt-1 list-inside list-disc space-y-0.5 pl-1">
                  {sourceErrors.map((error, index) => <li key={`${error}-${index}`}>{error}</li>)}
                </ul>
              </details>
            )}
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800">
              免费节点可能随时失效或被拦截。测试后点「使用最快」再保存，勿传输敏感数据。
            </p>
          </div>

          {result && (
            <div className={`flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs ${result.success ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-red-200 bg-red-50 text-red-700'}`}>
              {result.success ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> : <XCircle className="h-3.5 w-3.5 shrink-0" />}
              <span>
                {result.success
                  ? `代理可用（HTTP ${result.status}，${result.latencyMs}ms）`
                  : result.error || '代理测试失败'}
              </span>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
