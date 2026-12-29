// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchToolDirectory: vi.fn(),
  fetchToolDirectoryCategories: vi.fn(),
  updateToolDirectoryCategory: vi.fn(),
  moveToolDirectoryCategory: vi.fn(),
  createToolDirectoryCategory: vi.fn(),
  createToolDirectoryItem: vi.fn(),
  deleteToolDirectoryCategory: vi.fn(),
  deleteToolDirectoryItem: vi.fn(),
  updateToolDirectoryItem: vi.fn(),
  archiveToolDirectoryItem: vi.fn(),
  restoreToolDirectoryItem: vi.fn(),
  moveToolDirectoryItem: vi.fn(),
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock('@/features/tool-directory-api.client', () => ({
  fetchToolDirectory: mocks.fetchToolDirectory,
  fetchToolDirectoryCategories: mocks.fetchToolDirectoryCategories,
  updateToolDirectoryCategory: mocks.updateToolDirectoryCategory,
  moveToolDirectoryCategory: mocks.moveToolDirectoryCategory,
  createToolDirectoryCategory: mocks.createToolDirectoryCategory,
  createToolDirectoryItem: mocks.createToolDirectoryItem,
  deleteToolDirectoryCategory: mocks.deleteToolDirectoryCategory,
  deleteToolDirectoryItem: mocks.deleteToolDirectoryItem,
  updateToolDirectoryItem: mocks.updateToolDirectoryItem,
  archiveToolDirectoryItem: mocks.archiveToolDirectoryItem,
  restoreToolDirectoryItem: mocks.restoreToolDirectoryItem,
  moveToolDirectoryItem: mocks.moveToolDirectoryItem,
}));

vi.mock('sonner', () => ({ toast: mocks.toast }));

import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ToolDirectoryManagement from '@/components/settings/tool-directory';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const tool = {
  id: 'tool-1',
  name: '测试工具',
  description: '用于验证首次进入工具中心时的读取流程。',
  category: 'business-support' as const,
  href: 'https://example.com',
  icon: 'store' as const,
  status: 'active' as const,
  tags: [],
  sortOrder: 0,
  archivedAt: null,
  hasPassword: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const categories = [
  { id: 'business-support' as const, name: '业务支持', sortOrder: 0, hidden: false },
  { id: 'geo-location' as const, name: '地理位置', sortOrder: 1, hidden: true },
  { id: 'data-analysis' as const, name: '数据分析', sortOrder: 2, hidden: false },
  { id: 'network-planning' as const, name: '点位分析', sortOrder: 3, hidden: false },
  { id: 'other-tools' as const, name: '其他工具', sortOrder: 4, hidden: false },
];

function requestAbortedError(): Error & { status: number } {
  const error = new Error('请求已取消') as Error & { status: number };
  error.name = 'RequestJsonError';
  error.status = 499;
  return error;
}

describe('工具目录首次加载', () => {
  let root: Root | null = null;

  beforeEach(() => {
    mocks.fetchToolDirectory.mockReset();
    mocks.fetchToolDirectoryCategories.mockReset();
    mocks.fetchToolDirectoryCategories.mockResolvedValue(categories);
    mocks.fetchToolDirectory.mockImplementation((_includeArchived: boolean, signal?: AbortSignal) => {
      if (mocks.fetchToolDirectory.mock.calls.length === 1) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(requestAbortedError()), { once: true });
        });
      }
      return Promise.resolve([tool]);
    });
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    document.body.innerHTML = '';
  });

  it('忽略 StrictMode 首次挂载产生的 499 取消，不显示读取失败', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <StrictMode>
          <ToolDirectoryManagement />
        </StrictMode>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.fetchToolDirectory).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('测试工具');
    expect(container.textContent).not.toContain('工具目录读取失败');
    expect(mocks.toast.error).not.toHaveBeenCalledWith('获取工具目录失败');
  });
});

describe('分类维护弹窗', () => {
  let root: Root | null = null;

  beforeEach(() => {
    mocks.fetchToolDirectory.mockReset();
    mocks.fetchToolDirectoryCategories.mockReset();
    mocks.fetchToolDirectoryCategories.mockResolvedValue(categories);
    mocks.fetchToolDirectory.mockResolvedValue([tool]);
    mocks.createToolDirectoryCategory.mockReset();
    mocks.deleteToolDirectoryCategory.mockReset();
    mocks.updateToolDirectoryCategory.mockReset();
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    document.body.innerHTML = '';
  });

  async function renderManagement() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<ToolDirectoryManagement />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function findButton(text: string): HTMLButtonElement {
    const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.includes(text));
    if (!button) throw new Error(`未找到包含「${text}」的按钮`);
    return button;
  }

  async function clickAndSettle(button: HTMLButtonElement) {
    await act(async () => {
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('HTMLInputElement value setter 不存在');
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  it('新增分类表单提交会调用 createToolDirectoryCategory', async () => {
    await renderManagement();
    await clickAndSettle(findButton('分类维护'));
    await clickAndSettle(findButton('新增分类'));

    const idInput = document.querySelector<HTMLInputElement>('input[placeholder="如 store-opening"]');
    const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="如 开店选址"]');
    expect(idInput).not.toBeNull();
    expect(nameInput).not.toBeNull();

    await act(async () => {
      setInputValue(idInput!, 'store-opening');
      setInputValue(nameInput!, '开店选址');
    });

    await clickAndSettle(findButton('创建分类'));

    expect(mocks.createToolDirectoryCategory).toHaveBeenCalledWith({ id: 'store-opening', name: '开店选址' });
    expect(mocks.toast.success).toHaveBeenCalledWith('分类已创建');
  });

  it('点击隐藏开关会调用 updateToolDirectoryCategory 更新 hidden', async () => {
    await renderManagement();
    await clickAndSettle(findButton('分类维护'));

    const switchEl = document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="数据分析 显示状态"]');
    expect(switchEl).not.toBeNull();
    expect(switchEl?.getAttribute('aria-checked')).toBe('true');

    await clickAndSettle(switchEl!);

    expect(mocks.updateToolDirectoryCategory).toHaveBeenCalledWith('data-analysis', { hidden: true });
    expect(mocks.toast.success).toHaveBeenCalledWith('分类已隐藏');
  });

  it('空分类可点删除并弹确认，确认后调用 deleteToolDirectoryCategory', async () => {
    await renderManagement();
    await clickAndSettle(findButton('分类维护'));

    // geo-location 为隐藏空分类，展示「已隐藏」角标
    expect(document.body.textContent).toContain('已隐藏');

    const geoInput = document.querySelector<HTMLInputElement>('input[aria-label="地理位置分类名称"]');
    expect(geoInput).not.toBeNull();
    const geoRow = geoInput!.parentElement;
    const geoDelete = geoRow?.querySelector<HTMLButtonElement>('button[title^="删除分类"]');
    expect(geoDelete).not.toBeNull();
    expect(geoDelete!.disabled).toBe(false);

    await clickAndSettle(geoDelete!);
    expect(document.body.textContent).toContain('确认删除分类');

    await clickAndSettle(findButton('确认删除'));
    expect(mocks.deleteToolDirectoryCategory).toHaveBeenCalledWith('geo-location');
    expect(mocks.toast.success).toHaveBeenCalledWith('分类已删除');
  });

  it('非空分类的删除按钮禁用', async () => {
    await renderManagement();
    await clickAndSettle(findButton('分类维护'));

    const bizInput = document.querySelector<HTMLInputElement>('input[aria-label="业务支持分类名称"]');
    expect(bizInput).not.toBeNull();
    const bizRow = bizInput!.parentElement;
    const bizDelete = bizRow?.querySelector<HTMLButtonElement>('button[title^="删除分类"]');
    expect(bizDelete).not.toBeNull();
    expect(bizDelete!.disabled).toBe(true);
  });

  it('删除进行中确认按钮禁用，双击不会重复触发删除', async () => {
    await renderManagement();
    await clickAndSettle(findButton('分类维护'));

    const geoInput = document.querySelector<HTMLInputElement>('input[aria-label="地理位置分类名称"]');
    expect(geoInput).not.toBeNull();
    const geoRow = geoInput!.parentElement;
    const geoDelete = geoRow?.querySelector<HTMLButtonElement>('button[title^="删除分类"]');
    expect(geoDelete).not.toBeNull();
    await clickAndSettle(geoDelete!);
    expect(document.body.textContent).toContain('确认删除分类');

    mocks.deleteToolDirectoryCategory.mockImplementation(() => new Promise<void>(() => undefined));
    const confirmButton = findButton('确认删除');

    await clickAndSettle(confirmButton);

    expect(confirmButton.disabled).toBe(true);
    expect(mocks.deleteToolDirectoryCategory).toHaveBeenCalledTimes(1);

    await clickAndSettle(confirmButton);
    expect(mocks.deleteToolDirectoryCategory).toHaveBeenCalledTimes(1);
    expect(mocks.deleteToolDirectoryCategory).toHaveBeenCalledWith('geo-location');
  });
});

describe('工具永久删除', () => {
  let root: Root | null = null;

  beforeEach(() => {
    mocks.fetchToolDirectory.mockReset();
    mocks.fetchToolDirectoryCategories.mockReset();
    mocks.fetchToolDirectoryCategories.mockResolvedValue(categories);
    mocks.fetchToolDirectory.mockResolvedValue([tool]);
    mocks.deleteToolDirectoryItem.mockReset();
    mocks.toast.success.mockReset();
    mocks.toast.error.mockReset();
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    document.body.innerHTML = '';
  });

  async function renderManagement() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<ToolDirectoryManagement />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return container;
  }

  function findButton(text: string): HTMLButtonElement {
    const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.includes(text));
    if (!button) throw new Error(`未找到包含「${text}」的按钮`);
    return button;
  }

  async function clickAndSettle(button: HTMLButtonElement) {
    await act(async () => {
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('每条工具都有明确删除入口，取消不会删除', async () => {
    await renderManagement();
    const deleteButton = document.querySelector<HTMLButtonElement>('button[title="删除工具"]');
    expect(deleteButton).not.toBeNull();
    await clickAndSettle(deleteButton!);

    expect(document.body.textContent).toContain('确认删除工具');
    expect(document.body.textContent).toContain('历史访问统计与其他记录会保留');
    await clickAndSettle(findButton('取消'));

    expect(mocks.deleteToolDirectoryItem).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('确认删除工具');
  });

  it('确认后调用删除接口并刷新列表，工具从页面移除', async () => {
    mocks.deleteToolDirectoryItem.mockResolvedValue(tool);
    mocks.fetchToolDirectory.mockResolvedValueOnce([tool]).mockResolvedValueOnce([]);
    const container = await renderManagement();

    await clickAndSettle(document.querySelector<HTMLButtonElement>('button[title="删除工具"]')!);
    await act(async () => {
      findButton('确认删除').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.deleteToolDirectoryItem).toHaveBeenCalledWith('tool-1');
    expect(mocks.toast.success).toHaveBeenCalledWith('工具已删除');
    expect(mocks.fetchToolDirectory).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('测试工具');
    expect(document.body.textContent).not.toContain('确认删除工具');
  });

  it('删除进行中禁用确认按钮，双击不会重复提交', async () => {
    mocks.deleteToolDirectoryItem.mockImplementation(() => new Promise<void>(() => undefined));
    await renderManagement();
    await clickAndSettle(document.querySelector<HTMLButtonElement>('button[title="删除工具"]')!);
    const confirmButton = findButton('确认删除');

    await clickAndSettle(confirmButton);

    expect(confirmButton.disabled).toBe(true);
    expect(mocks.deleteToolDirectoryItem).toHaveBeenCalledTimes(1);
    await clickAndSettle(confirmButton);
    expect(mocks.deleteToolDirectoryItem).toHaveBeenCalledTimes(1);
  });

  it('删除失败时保留确认弹窗并提示错误', async () => {
    mocks.deleteToolDirectoryItem.mockRejectedValue(new Error('删除工具失败'));
    await renderManagement();
    await clickAndSettle(document.querySelector<HTMLButtonElement>('button[title="删除工具"]')!);
    await clickAndSettle(findButton('确认删除'));

    expect(mocks.toast.error).toHaveBeenCalledWith('删除工具失败');
    expect(document.body.textContent).toContain('确认删除工具');
  });
});

describe('工具入口密码后台管理', () => {
  let root: Root | null = null;

  beforeEach(() => {
    mocks.fetchToolDirectory.mockReset();
    mocks.fetchToolDirectoryCategories.mockReset();
    mocks.fetchToolDirectoryCategories.mockResolvedValue(categories);
    mocks.fetchToolDirectory.mockResolvedValue([tool]);
    mocks.createToolDirectoryItem.mockReset();
    mocks.createToolDirectoryItem.mockResolvedValue(tool);
    mocks.updateToolDirectoryItem.mockReset();
    mocks.updateToolDirectoryItem.mockResolvedValue(tool);
    mocks.toast.success.mockReset();
    mocks.toast.error.mockReset();
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    document.body.innerHTML = '';
  });

  async function renderManagement(items = [tool]) {
    mocks.fetchToolDirectory.mockResolvedValue(items);
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<ToolDirectoryManagement />);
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

  function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLTextAreaElement.prototype, 'value')?.set;
    if (!setter) throw new Error('HTMLTextAreaElement value setter 不存在');
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function clickAndSettle(element: HTMLElement) {
    await act(async () => {
      element.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('新增工具默认公开，不提交入口密码字段', async () => {
    await renderManagement();
    await clickAndSettle(findButton('新增工具'));
    const switchEl = document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="需要入口密码"]');
    expect(switchEl?.getAttribute('aria-checked')).toBe('false');

    setInputValue(document.querySelector<HTMLInputElement>('#tool-name')!, '新工具');
    setTextareaValue(document.querySelector<HTMLTextAreaElement>('#tool-description')!, '新工具简介');
    setInputValue(document.querySelector<HTMLInputElement>('input[placeholder="https://..."]')!, 'https://example.com/new');
    await clickAndSettle(findButton('保存'));

    expect(mocks.createToolDirectoryItem).toHaveBeenCalledTimes(1);
    const payload = mocks.createToolDirectoryItem.mock.calls[0]?.[0];
    expect(payload).toMatchObject({ name: '新工具', href: 'https://example.com/new' });
    expect(payload).not.toHaveProperty('accessPassword');
  });

  it('新增工具开启入口密码时必须填写并提交密码', async () => {
    await renderManagement();
    await clickAndSettle(findButton('新增工具'));
    setInputValue(document.querySelector<HTMLInputElement>('#tool-name')!, '新工具');
    setTextareaValue(document.querySelector<HTMLTextAreaElement>('#tool-description')!, '新工具简介');
    setInputValue(document.querySelector<HTMLInputElement>('input[placeholder="https://..."]')!, 'https://example.com/new');
    await clickAndSettle(document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="需要入口密码"]')!);
    setInputValue(document.querySelector<HTMLInputElement>('#tool-access-password')!, 'secret-1234');
    await clickAndSettle(findButton('保存'));

    expect(mocks.createToolDirectoryItem).toHaveBeenCalledWith(expect.objectContaining({ accessPassword: 'secret-1234' }));
  });

  it('编辑受保护工具展示锁标，普通编辑留空密码保留原密码', async () => {
    const protectedTool = { ...tool, hasPassword: true };
    const container = await renderManagement([protectedTool]);
    expect(container.textContent).toContain('需密码');

    await clickAndSettle(document.querySelector<HTMLButtonElement>('button[title="编辑"]')!);
    const passwordInput = document.querySelector<HTMLInputElement>('#tool-access-password');
    expect(passwordInput?.getAttribute('placeholder')).toBe('留空保留原密码');
    await clickAndSettle(findButton('保存'));

    expect(mocks.updateToolDirectoryItem).toHaveBeenCalledTimes(1);
    const payload = mocks.updateToolDirectoryItem.mock.calls[0]?.[1];
    expect(payload).not.toHaveProperty('accessPassword');
  });

  it('编辑受保护工具可修改密码或关闭开关取消密码', async () => {
    const protectedTool = { ...tool, hasPassword: true };
    await renderManagement([protectedTool]);
    await clickAndSettle(document.querySelector<HTMLButtonElement>('button[title="编辑"]')!);
    setInputValue(document.querySelector<HTMLInputElement>('#tool-access-password')!, 'new-pass-5678');
    await clickAndSettle(findButton('保存'));
    expect(mocks.updateToolDirectoryItem.mock.calls[0]?.[1]).toMatchObject({ accessPassword: 'new-pass-5678' });

    await clickAndSettle(document.querySelector<HTMLButtonElement>('button[title="编辑"]')!);
    await clickAndSettle(document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="需要入口密码"]')!);
    expect(document.querySelector<HTMLInputElement>('#tool-access-password')).toBeNull();
    await clickAndSettle(findButton('保存'));
    expect(mocks.updateToolDirectoryItem.mock.calls[1]?.[1]).toMatchObject({ accessPassword: null });
  });

  it('编辑公开工具可独立开启密码', async () => {
    await renderManagement();
    await clickAndSettle(document.querySelector<HTMLButtonElement>('button[title="编辑"]')!);
    await clickAndSettle(document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="需要入口密码"]')!);
    setInputValue(document.querySelector<HTMLInputElement>('#tool-access-password')!, 'public-now-locked');
    await clickAndSettle(findButton('保存'));
    expect(mocks.updateToolDirectoryItem).toHaveBeenCalledWith('tool-1', expect.objectContaining({ accessPassword: 'public-now-locked' }));
  });
});
