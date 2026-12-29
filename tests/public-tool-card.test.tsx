// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendVisit: vi.fn(),
}));

vi.mock('@/features/visit-analytics.client', () => ({ sendVisit: mocks.sendVisit }));

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import PublicToolCard from '@/components/public-tools/tool-card';
import type { PublicTool } from '@/components/public-tools/types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const protectedTool: PublicTool = {
  id: 'tool-locked',
  name: '受保护工具',
  description: '需要入口密码才能打开。',
  href: null,
  icon: 'store',
  status: 'active',
  tags: ['free'],
  requiresPassword: true,
};

const publicTool: PublicTool = {
  id: 'tool-public',
  name: '普通工具',
  description: '默认公开。',
  href: 'https://public.example/tool',
  icon: 'map-pin',
  status: 'active',
  tags: [],
  requiresPassword: false,
};

function fakePopup() {
  return {
    closed: false,
    opener: {} as Window | null,
    close: vi.fn(),
    location: { replace: vi.fn() },
  };
}

describe('公开工具卡片入口密码流程', () => {
  let root: Root | null = null;
  let popup: ReturnType<typeof fakePopup>;

  beforeEach(() => {
    popup = fakePopup();
    mocks.sendVisit.mockReset();
    localStorage.clear();
    vi.mocked(globalThis.fetch).mockReset();
    vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    document.body.innerHTML = '';
  });

  async function renderCard(tool: PublicTool = protectedTool) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<ul><PublicToolCard tool={tool} /></ul>);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return container;
  }

  function findButton(text: string): HTMLButtonElement {
    const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.includes(text));
    if (!button) throw new Error(`未找到包含「${text}」的按钮`);
    return button;
  }

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('HTMLInputElement value setter 不存在');
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function clickAndSettle(element: HTMLElement) {
    await act(async () => {
      element.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('受保护卡片展示锁标且不携带真实链接，取消弹窗不验证不统计', async () => {
    const container = await renderCard();
    expect(container.textContent).toContain('需密码');
    expect(container.querySelector('a')).toBeNull();
    expect(container.innerHTML).not.toContain('https://');

    const cardButton = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
    expect(cardButton).not.toBeNull();
    await clickAndSettle(cardButton!);
    expect(document.body.textContent).toContain('输入入口密码');
    await clickAndSettle(findButton('取消'));

    expect(document.body.textContent).not.toContain('输入入口密码');
    expect(mocks.sendVisit).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  it('错误密码显示错误提示，关闭预开窗口且不统计', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: '入口密码错误' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }));
    const container = await renderCard();
    await clickAndSettle(container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!);
    setInputValue(document.querySelector<HTMLInputElement>('input[placeholder="请输入入口密码"]')!, 'wrong-pass');
    await clickAndSettle(findButton('验证并打开'));

    expect(fetch).toHaveBeenCalledWith(
      '/api/public/tools/tool-locked/unlock',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(document.body.textContent).toContain('入口密码错误');
    expect(popup.close).toHaveBeenCalled();
    expect(popup.location.replace).not.toHaveBeenCalled();
    expect(mocks.sendVisit).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it('正确密码未勾选记住时新窗口打开并统计，下次仍需验证', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      href: 'https://protected.example/secret',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const container = await renderCard();
    const cardButton = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    await clickAndSettle(cardButton);
    setInputValue(document.querySelector<HTMLInputElement>('input[placeholder="请输入入口密码"]')!, 'secret-1234');
    await clickAndSettle(findButton('验证并打开'));

    expect(popup.location.replace).toHaveBeenCalledWith('https://protected.example/secret');
    expect(mocks.sendVisit).toHaveBeenCalledWith('tool', 'tool-locked');
    expect(localStorage.length).toBe(0);
    expect(document.body.textContent).not.toContain('输入入口密码');

    await clickAndSettle(cardButton);
    expect(document.body.textContent).toContain('输入入口密码');
  });

  it('勾选记住 7 天后保存项目凭证，下次点击凭证自动验证且不再弹窗', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        href: 'https://protected.example/secret',
        token: 'signed-token-abc',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        href: 'https://protected.example/secret',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const container = await renderCard();
    const cardButton = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    await clickAndSettle(cardButton);
    setInputValue(document.querySelector<HTMLInputElement>('input[placeholder="请输入入口密码"]')!, 'secret-1234');
    const remember = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => { remember.click(); });
    await clickAndSettle(findButton('验证并打开'));

    expect(localStorage.getItem('hot_tool_access_v1:tool-locked')).toBe('signed-token-abc');
    expect(mocks.sendVisit).toHaveBeenCalledTimes(1);

    popup = fakePopup();
    await clickAndSettle(cardButton);
    expect(document.body.textContent).not.toContain('输入入口密码');
    const unlockCalls = fetchMock.mock.calls.filter(([url]) => String(url) === '/api/public/tools/tool-locked/unlock');
    expect(unlockCalls).toHaveLength(2);
    const secondBody = JSON.parse(String((unlockCalls[1]?.[1] as RequestInit).body));
    expect(secondBody).toEqual({ token: 'signed-token-abc' });
    expect(mocks.sendVisit).toHaveBeenCalledTimes(2);
  });

  it('普通公开工具保持原链接和点击统计行为', async () => {
    const container = await renderCard(publicTool);
    const anchor = container.querySelector<HTMLAnchorElement>('a');
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute('href')).toBe('https://public.example/tool');
    expect(anchor?.getAttribute('target')).toBe('_blank');
    anchor!.addEventListener('click', (event) => event.preventDefault(), { once: true });
    await clickAndSettle(anchor!);
    expect(mocks.sendVisit).toHaveBeenCalledWith('tool', 'tool-public');
  });
});
