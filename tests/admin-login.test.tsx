// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const searchParams = new URLSearchParams('next=%2Fadmin%3Ftab%3Dsettings');

vi.mock('next/navigation', () => ({
  useSearchParams: () => searchParams,
}));

import AdminLoginPage from '@/app/admin/login/page';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('管理后台登录页', () => {
  let root: Root | null = null;

  beforeEach(() => {
    searchParams.set('next', '/admin?tab=settings');
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  function renderLogin() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(<AdminLoginPage />);
    });
    return container;
  }

 function fillToken(container: HTMLElement, value: string) {
    const input = container.querySelector('#admin-token') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function submit(container: HTMLElement) {
    await act(async () => {
      container.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('验证成功后整页跳转，绕开未登录时预取留下的客户端缓存', async () => {
    const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => undefined);
    vi.mocked(global.fetch).mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    const container = renderLogin();

    fillToken(container, 'valid-token');
    await submit(container);

    expect(global.fetch).toHaveBeenCalledWith('/api/admin-auth', expect.objectContaining({ method: 'POST' }));
    expect(replace).toHaveBeenCalledWith('/admin?tab=settings');
  });

  it('令牌错误时留在登录页并提示，不跳转', async () => {
    const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => undefined);
    vi.mocked(global.fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: 'API Token 无效' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }));
    const container = renderLogin();

    fillToken(container, 'wrong-token');
    await submit(container);

    expect(replace).not.toHaveBeenCalled();
    expect(container.textContent).toContain('API Token 无效');
  });

  it('仅允许站内 /admin 路径作为登录后跳转目标', async () => {
    const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => undefined);
    searchParams.set('next', 'https://evil.example/');
    vi.mocked(global.fetch).mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    const container = renderLogin();

    fillToken(container, 'valid-token');
    await submit(container);

    expect(replace).toHaveBeenCalledWith('/admin');
  });
});
