'use client'

import { useState, useCallback, useMemo } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Loader2,
  Send,
  Plus,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import { Settings, WebhookConfig, WebhookTestResult } from './types'
import {
  WEBHOOK_MAX_COUNT,
  parseWebhookConfigs,
  serializeWebhookConfigsForEditor,
} from '@/contracts/webhook'
import { previewPushSettings, testWebhook as testWebhookApi, type PushPreviewResult } from '@/features/settings-api.client'


interface Props {
  settings: Settings
  setSettings: React.Dispatch<React.SetStateAction<Settings>>
  sensitiveStatus: 'idle' | 'loading' | 'ready' | 'error'
  onRetrySensitive: () => void
}

interface WebhookTestState {
  testing: boolean
  result: WebhookTestResult | null
  url: string
}

/** 编辑态序列化：保留空输入条目，便于用户继续填写 */
const serializeWebhooks = serializeWebhookConfigsForEditor

export default function PushTab({ settings, setSettings, sensitiveStatus, onRetrySensitive }: Props) {
  // 从 settings JSON 字符串派生 webhook 列表
  const webhooks = useMemo(() => parseWebhookConfigs(settings.feishu_webhook_url), [settings.feishu_webhook_url])

  // 各 webhook 的测试状态
  const [testStates, setTestStates] = useState<Record<number, WebhookTestState>>({})
  const [preview, setPreview] = useState<PushPreviewResult | null>(null)
  const [previewing, setPreviewing] = useState(false)

  const updateSetting = useCallback((key: keyof Settings, value: string) => {
    setSettings(prev => ({ ...prev, [key]: value }))
  }, [setSettings])

  /** 更新单个 webhook 字段 */
  const updateWebhook = useCallback((index: number, field: keyof WebhookConfig, value: string | boolean) => {
    const next = webhooks.map((w, i) => i === index ? { ...w, [field]: value } : w)
    updateSetting('feishu_webhook_url', serializeWebhooks(next))
    // 测试结果只对测试时的 URL 有效；任何编辑都必须清除旧状态，
    // 同时让进行中的旧请求无法回写到新配置。
    setTestStates(prev => {
      if (!(index in prev)) return prev
      const nextStates = { ...prev }
      delete nextStates[index]
      return nextStates
    })
  }, [webhooks, updateSetting])

  /** 删除 webhook */
  const removeWebhook = useCallback((index: number) => {
    const next = webhooks.filter((_, i) => i !== index)
    updateSetting('feishu_webhook_url', serializeWebhooks(next))
    setTestStates(prev => {
      const next2: Record<number, WebhookTestState> = {}
      Object.entries(prev).forEach(([k, v]) => {
        const oldIdx = parseInt(k)
        if (oldIdx < index) next2[oldIdx] = v
        else if (oldIdx > index) next2[oldIdx - 1] = v
      })
      return next2
    })
  }, [webhooks, updateSetting])

  /** 添加新 webhook */
  const addWebhook = useCallback(() => {
    if (webhooks.length >= WEBHOOK_MAX_COUNT) {
      toast.warning(`最多支持 ${WEBHOOK_MAX_COUNT} 个 Webhook`)
      return
    }
    const next = [...webhooks, { url: '', remark: '', enabled: true }]
    updateSetting('feishu_webhook_url', serializeWebhooks(next))
  }, [webhooks, updateSetting])

  /** 测试单个 webhook */
  const testWebhook = useCallback(async (index: number, url: string) => {
    if (!url.trim()) {
      toast.error('请先填写 Webhook URL')
      return
    }
    const requestedUrl = url.trim()
    setTestStates(prev => ({ ...prev, [index]: { testing: true, result: null, url: requestedUrl } }))
    try {
      const result = await testWebhookApi(requestedUrl)
      setTestStates(prev => {
        const current = prev[index]
        return current?.url === requestedUrl
          ? { ...prev, [index]: { testing: false, result, url: requestedUrl } }
          : prev
      })
      if (result.success) {
        toast.success(`Webhook "${webhooks[index]?.remark || '未命名'}" 测试成功！`)
      } else {
        toast.error(result.error || 'Webhook 测试失败')
      }
    } catch {
      setTestStates(prev => {
        const current = prev[index]
        return current?.url === requestedUrl
          ? { ...prev, [index]: { testing: false, result: { success: false, error: '请求失败' }, url: requestedUrl } }
          : prev
      })
      toast.error('Webhook 测试失败')
    }
  }, [webhooks])

  const anyTesting = useMemo(
    () => Object.values(testStates).some(s => s.testing),
    [testStates]
  )

  const previewPush = useCallback(async () => {
    setPreviewing(true)
    try {
      setPreview(await previewPushSettings({ minScore: Number(settings.push_min_score) || 0, minRelevance: Number(settings.push_min_relevance) || 0, pushMode: settings.push_mode }))
    } catch { toast.error('推送规则预览失败') } finally { setPreviewing(false) }
  }, [settings.push_min_relevance, settings.push_min_score, settings.push_mode])

  return (
    <div className="space-y-4">
      {/* 飞书推送配置 */}
      <Card className="py-0">
        <CardContent className="space-y-4 p-4">
          <div className="flex items-center gap-2 border-b pb-2">
            <Send className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm font-semibold">飞书推送配置</span>
          </div>

          {/* ── Webhook URL 列表 ── */}
          <div className="space-y-1.5">
            <Label className="text-xs">Webhook 地址</Label>
            <p className="text-xs text-muted-foreground">可配置多个地址，按顺序发送；备注用于区分群聊。</p>

            {sensitiveStatus !== 'ready' && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                <span>{sensitiveStatus === 'error' ? '配置读取失败，为保护已有地址已锁定编辑。' : '正在读取已保存的配置…'}</span>
                {sensitiveStatus === 'error' && (
                  <Button type="button" size="sm" variant="outline" className="h-7 shrink-0 px-2.5 text-xs" onClick={onRetrySensitive}>
                    重试
                  </Button>
                )}
              </div>
            )}

            <div className="mt-2 space-y-2">
              {webhooks.length === 0 && (
                <div className="rounded-lg border border-dashed border-border-strong bg-muted/20 py-4 text-center text-xs text-muted-foreground">
                  还没有 Webhook，点击下方添加
                </div>
              )}

              {webhooks.map((webhook, index) => {
                const ts = testStates[index]
                return (
                  <div key={index} className={`flex flex-wrap items-center gap-2 rounded-lg border border-border p-2 ${webhook.enabled ? 'bg-card' : 'bg-muted/30 opacity-60'}`}>
                    <Switch
                      checked={webhook.enabled}
                      onCheckedChange={(checked) => updateWebhook(index, 'enabled', checked)}
                      disabled={sensitiveStatus !== 'ready'}
                      aria-label={webhook.enabled ? '禁用此 Webhook' : '启用此 Webhook'}
                      className="origin-center scale-90 shrink-0"
                    />
                    <Input
                      value={webhook.url}
                      onChange={(e) => updateWebhook(index, 'url', e.target.value)}
                      disabled={sensitiveStatus !== 'ready'}
                      className="h-8 min-w-[220px] flex-1 font-mono text-xs"
                      placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                    />
                    <Input
                      value={webhook.remark}
                      onChange={(e) => updateWebhook(index, 'remark', e.target.value)}
                      disabled={sensitiveStatus !== 'ready'}
                      className="h-8 w-24 shrink-0 text-xs"
                      placeholder="备注"
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 shrink-0 px-2"
                      disabled={sensitiveStatus !== 'ready' || ts?.testing || !webhook.url.trim()}
                      onClick={() => testWebhook(index, webhook.url)}
                    >
                      {ts?.testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 shrink-0 px-2 text-muted-foreground hover:text-destructive"
                      disabled={sensitiveStatus !== 'ready' || anyTesting}
                      onClick={() => removeWebhook(index)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                    {ts?.result && (
                      <span className={`min-w-0 flex-1 break-all text-xs ${ts.result.success ? 'text-emerald-600' : 'text-destructive'}`}>
                        {ts.result.success ? '✓' : `✕ ${ts.result.error}`}
                      </span>
                    )}
                  </div>
                )
              })}
            </div>

            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-3 text-xs"
              disabled={sensitiveStatus !== 'ready' || webhooks.length >= WEBHOOK_MAX_COUNT || anyTesting}
              onClick={addWebhook}
            >
              <Plus className="h-3.5 w-3.5" />
              添加 Webhook
              {webhooks.length > 0 && ` (${webhooks.length}/${WEBHOOK_MAX_COUNT})`}
            </Button>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">推送模式</Label>
            <RadioGroup
              value={settings.push_mode}
              onValueChange={(v) => updateSetting('push_mode', v)}
              className="flex gap-4"
            >
              <div className="flex items-center gap-1.5">
                <RadioGroupItem value="realtime" id="realtime" />
                <Label htmlFor="realtime" className="cursor-pointer text-xs font-normal">实时推送</Label>
              </div>
              <div className="flex items-center gap-1.5">
                <RadioGroupItem value="batch" id="batch" />
                <Label htmlFor="batch" className="cursor-pointer text-xs font-normal">批量推送</Label>
              </div>
              <div className="flex items-center gap-1.5">
                <RadioGroupItem value="off" id="off" />
                <Label htmlFor="off" className="cursor-pointer text-xs font-normal">关闭</Label>
              </div>
            </RadioGroup>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {settings.push_mode === 'batch' ? (
              <div className="space-y-1.5">
                <Label className="text-xs">推送时间</Label>
                {settings.push_time.startsWith('cron:') ? (
                  <>
                    <Input
                      type="text"
                      value={settings.push_time}
                      onChange={(e) => updateSetting('push_time', e.target.value)}
                      className="h-8 text-xs font-mono"
                      placeholder="cron:0 9 * * *"
                      aria-label="推送 cron 表达式"
                    />
                    <p className="text-[11px] text-muted-foreground">当前使用 cron；改回固定时间请填 HH:mm（如 09:00）。</p>
                  </>
                ) : (
                  <Input
                    type="time"
                    value={settings.push_time}
                    onChange={(e) => updateSetting('push_time', e.target.value)}
                    className="h-8 text-xs"
                  />
                )}
              </div>
            ) : (
              <div className="space-y-1.5">
                <Label className="text-xs">推送时间</Label>
                <div className="flex h-8 items-center rounded-md border border-dashed border-border bg-muted/30 px-3 text-xs text-muted-foreground">
                  {settings.push_mode === 'realtime' ? '每轮分析完成后立即推送' : '已关闭推送'}
                </div>
              </div>
            )}
            <div className="space-y-1.5">
              <Label className="text-xs">最低推送评分</Label>
              <Input
                type="number"
                value={settings.push_min_score}
                onChange={(e) => updateSetting('push_min_score', e.target.value)}
                className="h-8 text-xs"
                min="0"
                max="100"
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">最低相关度</Label>
              <Input
                type="number"
                value={settings.push_min_relevance}
                onChange={(e) => updateSetting('push_min_relevance', e.target.value)}
                className="h-8 text-xs"
                min="0"
                max="100"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
            <Button size="sm" variant="outline" className="h-8 px-3 text-xs" disabled={previewing} onClick={() => void previewPush()}>{previewing ? '预览中…' : '预览推送结果'}</Button>
            {preview && <span className="text-xs text-muted-foreground">符合阈值 {preview.pushable} 篇 · 可用 Webhook {preview.webhookCount} 个 · 预计本轮推送 {preview.willPush} 篇</span>}
          </div>

        </CardContent>
      </Card>

    </div>
  )
}
