'use client';

import { useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { Loader2, Lock } from 'lucide-react';
import { sendVisit } from '@/features/visit-analytics.client';
import {
  clearToolAccessToken,
  readToolAccessToken,
  unlockToolDirectoryItem,
  writeToolAccessToken,
  type ToolUnlockInput,
} from '@/features/tool-access.client';
import { isToolDirectoryLinkableStatus } from '@/contracts/tool-directory';
import { isRequestJsonError } from '@/lib/request-json.client';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import PublicToolIcon from './tool-icons';
import { StatusBadge, TagBadges } from './tool-badges';
import type { PublicTool } from './types';

function ToolCardBody({ tool, disabled }: { tool: PublicTool; disabled: boolean }) {
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-start gap-2.5">
        <span className={`mt-0.5 shrink-0 ${disabled ? 'text-[var(--public-muted)]' : 'text-[var(--public-primary)]'}`}>
          <PublicToolIcon name={tool.icon} />
        </span>
        <h3 className="min-w-0 flex-1 line-clamp-1 text-base font-semibold leading-6 text-[var(--public-ink)] sm:line-clamp-2">{tool.name}</h3>
        <div className="flex shrink-0 flex-wrap justify-end gap-1">
          {tool.requiresPassword && (
            <span
              className="inline-flex h-6 items-center gap-1 whitespace-nowrap border border-amber-200 bg-amber-50 px-2 text-xs font-semibold leading-none text-amber-800"
              title="需要入口密码"
            >
              <Lock className="size-3" aria-hidden="true" />
              需密码
            </span>
          )}
          <StatusBadge status={tool.status} />
          <TagBadges tags={tool.tags} />
        </div>
      </div>
      <p className="mt-1.5 min-w-0 line-clamp-2 text-[12px] leading-5 text-[var(--public-body)] sm:text-[13px]">{tool.description}</p>
    </div>
  );
}

function openPendingWindow(): Window | null {
  try {
    const popup = window.open('', '_blank');
    if (popup) {
      try { popup.opener = null; } catch { /* ignore */ }
    }
    return popup;
  } catch {
    return null;
  }
}

function closePendingWindow(popup: Window | null): void {
  try {
    if (popup && !popup.closed) popup.close();
  } catch {
    // ignore
  }
}

function parseHttpsHref(href: string): string | null {
  try {
    const parsed = new URL(href);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function navigateToHref(popup: Window | null, href: string): void {
  if (popup && !popup.closed) {
    try { popup.opener = null; } catch { /* ignore */ }
    popup.location.replace(href);
    return;
  }
  // 移动端拦截新窗口时退化为当前页跳转，避免验证成功后无响应。
  window.location.assign(href);
}

export default function PublicToolCard({
  tool,
  revealIndex = 0,
}: {
  tool: PublicTool;
  revealIndex?: number;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const disabled = !isToolDirectoryLinkableStatus(tool.status) || (!tool.requiresPassword && !tool.href);
  const cardSurfaceClassName = disabled
    ? 'cursor-not-allowed border-[var(--public-hairline)] bg-[var(--public-surface-soft)] opacity-60 shadow-[0_1px_2px_rgb(20_20_19_/_0.05)] grayscale-[0.7]'
    : 'public-pressable border-[var(--public-hairline-soft)] bg-gradient-to-br from-[var(--public-surface-soft)] via-[var(--public-surface-strong)] to-[color:rgb(20_20_19_/_0.04)] shadow-[0_1px_2px_rgb(20_20_19_/_0.08),0_2px_4px_rgb(20_20_19_/_0.06)] transition-[transform,box-shadow,border-color] duration-300 ease-out hover:-translate-y-0.5 hover:border-[color:rgb(204_120_92_/_0.3)] hover:shadow-[0_4px_8px_rgb(20_20_19_/_0.1),0_8px_16px_rgb(20_20_19_/_0.08)]';
  const cardClassName = `group relative flex min-h-[88px] min-w-0 flex-col overflow-hidden border px-3.5 py-3 sm:min-h-[100px] sm:px-4 sm:py-3.5 ${cardSurfaceClassName} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--public-primary)] focus-visible:ring-offset-4 focus-visible:ring-offset-[var(--public-canvas)]`;
  const style = { '--public-reveal-delay': `${Math.min(revealIndex, 7) * 35}ms` } as CSSProperties;
  const passwordInputId = `tool-access-password-${tool.id}`;
  const errorId = `tool-access-error-${tool.id}`;

  const resetDialogState = () => {
    setPassword('');
    setError(null);
    setRemember(false);
  };

  const closeDialog = () => {
    if (inFlightRef.current) return;
    setDialogOpen(false);
    resetDialogState();
  };

  const submitUnlock = async (
    request: ToolUnlockInput,
    popup: Window | null,
    mode: 'password' | 'token',
  ) => {
    inFlightRef.current = true;
    setSubmitting(true);
    if (mode === 'password') setError(null);
    try {
      const result = await unlockToolDirectoryItem(tool.id, request);
      const safeHref = parseHttpsHref(result.href);
      if (!safeHref) throw new Error('工具链接无效');
      if (mode === 'password') {
        if (request.remember && result.token) writeToolAccessToken(tool.id, result.token);
        else clearToolAccessToken(tool.id);
      } else if (request.remember && result.token) {
        writeToolAccessToken(tool.id, result.token);
      }
      sendVisit('tool', tool.id);
      navigateToHref(popup, safeHref);
      if (mode === 'password') {
        setDialogOpen(false);
        resetDialogState();
      }
    } catch (caughtError) {
      closePendingWindow(popup);
      if (mode === 'token') {
        if (isRequestJsonError(caughtError, 401) || isRequestJsonError(caughtError, 404)) {
          clearToolAccessToken(tool.id);
        }
        setPassword('');
        setRemember(false);
        setError(
          isRequestJsonError(caughtError, 401) || isRequestJsonError(caughtError, 404)
            ? '验证已过期或失效，请重新输入入口密码'
            : caughtError instanceof Error ? caughtError.message : '验证失败，请重试',
        );
        setDialogOpen(true);
      } else {
        setError(caughtError instanceof Error ? caughtError.message : '验证失败，请重试');
      }
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const handleProtectedActivate = () => {
    if (inFlightRef.current) return;
    const savedToken = readToolAccessToken(tool.id);
    if (!savedToken) {
      resetDialogState();
      setDialogOpen(true);
      return;
    }
    const popup = openPendingWindow();
    void submitUnlock({ token: savedToken }, popup, 'token');
  };

  const handlePasswordSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlightRef.current) return;
    const trimmed = password.trim();
    if (!trimmed) {
      setError('请输入入口密码');
      return;
    }
    const popup = openPendingWindow();
    void submitUnlock({ password: trimmed, remember }, popup, 'password');
  };

  return (
    <li className="h-full min-w-0 public-article-motion" style={style}>
      {disabled ? (
        <div className={cardClassName} aria-disabled="true">
          <ToolCardBody tool={tool} disabled={disabled} />
        </div>
      ) : tool.requiresPassword ? (
        <>
          <button
            type="button"
            onClick={handleProtectedActivate}
            disabled={submitting}
            className={`${cardClassName} w-full text-left`}
            aria-label={`打开${tool.name}（需输入入口密码）`}
            aria-haspopup="dialog"
          >
            <ToolCardBody tool={tool} disabled={disabled} />
          </button>
          <Dialog
            open={dialogOpen}
            onOpenChange={(open) => {
              if (!open) {
                if (submitting) return;
                setDialogOpen(false);
                resetDialogState();
              } else {
                setDialogOpen(true);
              }
            }}
          >
            <DialogContent
              className="public-site border border-[var(--public-hairline)] bg-[var(--public-surface)] p-5 text-[var(--public-ink)] shadow-xl sm:max-w-sm"
              onEscapeKeyDown={(event) => { if (submitting) event.preventDefault(); }}
              onInteractOutside={(event) => { if (submitting) event.preventDefault(); }}
            >
              <DialogHeader>
                <DialogTitle className="text-base">输入入口密码</DialogTitle>
                <DialogDescription className="text-xs leading-5 text-[var(--public-body)]">
                  「{tool.name}」为受保护工具，验证通过后将在新窗口打开。
                </DialogDescription>
              </DialogHeader>
              <form onSubmit={handlePasswordSubmit} className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor={passwordInputId} className="text-xs">入口密码</Label>
                  <Input
                    id={passwordInputId}
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    autoComplete="off"
                    disabled={submitting}
                    aria-invalid={Boolean(error)}
                    aria-describedby={error ? errorId : undefined}
                    className="h-9 text-xs"
                    placeholder="请输入入口密码"
                  />
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--public-body)]">
                  <input
                    type="checkbox"
                    checked={remember}
                    onChange={(event) => setRemember(event.target.checked)}
                    disabled={submitting}
                    className="h-4 w-4 accent-[var(--public-primary)]"
                  />
                  记住验证 7 天（公共设备请勿勾选）
                </label>
                {error && <p id={errorId} role="alert" className="text-xs text-red-600">{error}</p>}
                <DialogFooter className="gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={submitting}
                    onClick={closeDialog}
                    className="h-9 text-xs"
                  >
                    取消
                  </Button>
                  <Button type="submit" size="sm" disabled={submitting} className="h-9 text-xs">
                    {submitting && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
                    {submitting ? '验证中...' : '验证并打开'}
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        </>
      ) : (
        <a
          onClick={() => sendVisit('tool', tool.id)}
          onAuxClick={(event) => { if (event.button === 1) sendVisit('tool', tool.id); }}
          href={tool.href ?? undefined}
          target="_blank"
          rel="noopener noreferrer"
          className={cardClassName}
          aria-label={`打开${tool.name}（外部工具）`}
        >
          <ToolCardBody tool={tool} disabled={disabled} />
        </a>
      )}
    </li>
  );
}
