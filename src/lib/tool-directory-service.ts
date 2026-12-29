import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { revalidatePath, revalidateTag, unstable_cache } from 'next/cache';
import { db } from '@/lib/db';
import { hashToolAccessPassword } from '@/lib/tool-access';
import {
  TOOL_DIRECTORY_ICON_NAMES,
  TOOL_DIRECTORY_STATUSES,
  TOOL_DIRECTORY_TAG_DEFINITIONS,
  isToolDirectoryLinkableStatus,
  type ToolDirectorySnapshot,
  type ToolDirectoryCategoryDto,
  type ToolDirectoryIconName,
  type ToolDirectoryItemDto,
  type ToolDirectoryStatus,
  type ToolDirectoryTag,
} from '@/contracts/tool-directory';
import {
  publicToolHref,
  toolCategoryCreateSchema,
  toolCreateSchema,
  type ToolCategoryCreateInput,
  type ToolCategoryUpdateInput,
  type ToolCreateInput,
  type ToolDirectorySnapshotInput,
  type ToolUpdateInput,
} from '@/lib/tool-directory-schema';

export const TOOL_DIRECTORY_CACHE_TAG = 'public-tool-directory';

export class ToolDirectoryNotFoundError extends Error {
  readonly status = 404;
  readonly exposeToClient = true;

  constructor() {
    super('工具不存在或已下架');
    this.name = 'ToolDirectoryNotFoundError';
  }
}

export class ToolDirectoryValidationError extends Error {
  readonly status = 400;
  readonly exposeToClient = true;

  constructor(message: string) {
    super(message);
    this.name = 'ToolDirectoryValidationError';
  }
}

const iconNameSet = new Set<string>(TOOL_DIRECTORY_ICON_NAMES);
const statusSet = new Set<string>(TOOL_DIRECTORY_STATUSES);
const tagSet = new Set<string>(TOOL_DIRECTORY_TAG_DEFINITIONS.map(({ id }) => id));

type StoredTool = Awaited<ReturnType<typeof db.toolDirectoryItem.findUnique>>;
type StoredCategory = Awaited<ReturnType<typeof db.toolDirectoryCategory.findUnique>>;

function parseStoredTags(value: string): ToolDirectoryTag[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('工具标签数据格式无效');
  }
  if (!Array.isArray(parsed) || parsed.some((tag) => typeof tag !== 'string' || !tagSet.has(tag))) {
    throw new Error('工具标签数据无效');
  }
  const tags = parsed as ToolDirectoryTag[];
  if (new Set(tags).size !== tags.length) throw new Error('工具标签数据重复');
  return tags;
}

function mapStoredCategory(category: NonNullable<StoredCategory>): ToolDirectoryCategoryDto {
  return {
    id: category.id,
    name: category.name,
    sortOrder: category.sortOrder,
    hidden: category.hidden,
  };
}

function mapStoredTool(item: NonNullable<StoredTool>): ToolDirectoryItemDto {
  const status = item.status as ToolDirectoryStatus;
  if (
    !iconNameSet.has(item.icon)
    || !statusSet.has(status)
  ) {
    throw new Error(`工具数据无效：${item.id}`);
  }

  return {
    id: item.id,
    name: item.name,
    description: item.description,
    category: item.category,
    href: isToolDirectoryLinkableStatus(status) ? item.href : null,
    icon: item.icon as ToolDirectoryIconName,
    status,
    tags: parseStoredTags(item.tags),
    sortOrder: item.sortOrder,
    archivedAt: item.archivedAt?.toISOString() ?? null,
    hasPassword: Boolean(item.accessPasswordHash),
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  };
}

function sortTools(
  tools: ToolDirectoryItemDto[],
  categories: readonly ToolDirectoryCategoryDto[],
): ToolDirectoryItemDto[] {
  const categoryOrder = new Map(categories.map((category, index) => [category.id, index]));
  return tools.sort((left, right) => (
    (categoryOrder.get(left.category) ?? Number.MAX_SAFE_INTEGER)
      - (categoryOrder.get(right.category) ?? Number.MAX_SAFE_INTEGER)
    || left.sortOrder - right.sortOrder
    || left.createdAt.localeCompare(right.createdAt)
    || left.id.localeCompare(right.id)
  ));
}

function toPublicTool(item: ToolDirectoryItemDto) {
  return {
    id: item.id,
    name: item.name,
    description: item.description,
    // 受保护工具在验证前绝不下发真实链接。
    href: item.hasPassword ? null : (publicToolHref.safeParse(item.href).data ?? null),
    icon: item.icon,
    status: item.status,
    tags: item.tags,
    requiresPassword: item.hasPassword,
  };
}

async function readToolItems(includeArchived: boolean): Promise<ToolDirectoryItemDto[]> {
  const items = await db.toolDirectoryItem.findMany({
    where: includeArchived ? undefined : { archivedAt: null },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  });
  return items.map(mapStoredTool);
}

export async function listToolDirectoryCategories(): Promise<ToolDirectoryCategoryDto[]> {
  const categories = await db.toolDirectoryCategory.findMany({
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
  });
  return categories.map(mapStoredCategory);
}

async function readPublicToolCategories() {
  const [categories, tools] = await Promise.all([
    listToolDirectoryCategories(),
    readToolItems(false),
  ]);
  const sortedTools = sortTools(tools, categories);
  const visibleCategories = categories.filter((category) => !category.hidden);
  return visibleCategories.map((category) => ({
    id: category.id,
    label: category.name,
    tools: sortedTools
      .filter((tool) => tool.category === category.id)
      .map(toPublicTool),
  }));
}

const readCachedPublicToolCategories = unstable_cache(
  readPublicToolCategories,
  ['public-tool-directory-categories'],
  { revalidate: 3600, tags: [TOOL_DIRECTORY_CACHE_TAG] },
);

export async function getPublicToolCategories() {
  return readCachedPublicToolCategories();
}

export async function listToolDirectory(includeArchived = false): Promise<ToolDirectoryItemDto[]> {
  const [categories, tools] = await Promise.all([
    listToolDirectoryCategories(),
    readToolItems(includeArchived),
  ]);
  return sortTools(tools, categories);
}

async function getToolOrThrow(id: string) {
  const item = await db.toolDirectoryItem.findUnique({ where: { id } });
  if (!item) throw new ToolDirectoryNotFoundError();
  return item;
}

async function getCategoryOrThrow(id: string, tx = db) {
  const category = await tx.toolDirectoryCategory.findUnique({ where: { id } });
  if (!category) throw new ToolDirectoryValidationError('工具分类不存在');
  return category;
}

async function nextSortOrder(category: string, tx = db) {
  const max = await tx.toolDirectoryItem.aggregate({
    where: { category, archivedAt: null },
    _max: { sortOrder: true },
  });
  return (max._max.sortOrder ?? -1) + 1;
}

function validateCompleteTool(input: unknown): ToolCreateInput {
  const parsed = toolCreateSchema.safeParse(input);
  if (!parsed.success) throw new ToolDirectoryValidationError(parsed.error.issues[0]?.message || '工具参数无效');
  return parsed.data;
}

export function invalidatePublicTools(): void {
  revalidatePath('/tools');
  revalidateTag(TOOL_DIRECTORY_CACHE_TAG, 'max');
}

function normalizeAccessPassword(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export async function createToolDirectoryItem(input: ToolCreateInput): Promise<ToolDirectoryItemDto> {
  const parsed = validateCompleteTool(input);
  await getCategoryOrThrow(parsed.category);
  const normalizedPassword = normalizeAccessPassword(parsed.accessPassword);
  const accessPasswordHash = normalizedPassword ? await hashToolAccessPassword(normalizedPassword) : null;
  const item = await db.toolDirectoryItem.create({
    data: {
      name: parsed.name,
      description: parsed.description,
      category: parsed.category,
      href: parsed.href || null,
      icon: parsed.icon,
      status: parsed.status,
      tags: JSON.stringify(parsed.tags),
      sortOrder: await nextSortOrder(parsed.category),
      accessPasswordHash,
      accessPasswordVersion: accessPasswordHash ? 1 : 0,
    },
  });
  invalidatePublicTools();
  return mapStoredTool(item);
}

export async function updateToolDirectoryItem(id: string, input: ToolUpdateInput): Promise<ToolDirectoryItemDto> {
  const existing = await getToolOrThrow(id);
  const existingDto = mapStoredTool(existing);
  const passwordProvided = input.accessPassword !== undefined;
  const candidate = validateCompleteTool({
    name: input.name ?? existingDto.name,
    description: input.description ?? existingDto.description,
    category: input.category ?? existingDto.category,
    href: input.href !== undefined ? input.href : existingDto.href,
    icon: input.icon ?? existingDto.icon,
    status: input.status ?? existingDto.status,
    tags: input.tags ?? existingDto.tags,
    ...(passwordProvided ? { accessPassword: input.accessPassword } : {}),
  });
  const categoryChanged = candidate.category !== existingDto.category;
  if (categoryChanged) await getCategoryOrThrow(candidate.category);

  let passwordData: { accessPasswordHash?: string | null; accessPasswordVersion?: number } = {};
  if (passwordProvided) {
    const normalizedPassword = normalizeAccessPassword(candidate.accessPassword);
    const currentVersion = existing.accessPasswordVersion ?? 0;
    if (normalizedPassword) {
      passwordData = {
        accessPasswordHash: await hashToolAccessPassword(normalizedPassword),
        accessPasswordVersion: currentVersion + 1,
      };
    } else {
      passwordData = {
        accessPasswordHash: null,
        accessPasswordVersion: existing.accessPasswordHash ? currentVersion + 1 : currentVersion,
      };
    }
  }

  const item = await db.toolDirectoryItem.update({
    where: { id },
    data: {
      name: candidate.name,
      description: candidate.description,
      category: candidate.category,
      href: candidate.href || null,
      icon: candidate.icon,
      status: candidate.status,
      tags: JSON.stringify(candidate.tags),
      ...(categoryChanged ? { sortOrder: await nextSortOrder(candidate.category) } : {}),
      ...passwordData,
    },
  });
  invalidatePublicTools();
  return mapStoredTool(item);
}

export async function archiveToolDirectoryItem(id: string): Promise<ToolDirectoryItemDto> {
  await getToolOrThrow(id);
  const item = await db.toolDirectoryItem.update({
    where: { id },
    data: { archivedAt: new Date() },
  });
  invalidatePublicTools();
  return mapStoredTool(item);
}

export async function restoreToolDirectoryItem(id: string): Promise<ToolDirectoryItemDto> {
  const existing = await getToolOrThrow(id);
  const item = await db.toolDirectoryItem.update({
    where: { id },
    data: {
      archivedAt: null,
      sortOrder: existing.archivedAt ? await nextSortOrder(existing.category) : existing.sortOrder,
    },
  });
  invalidatePublicTools();
  return mapStoredTool(item);
}

export async function deleteToolDirectoryItem(id: string): Promise<ToolDirectoryItemDto> {
  const existing = await getToolOrThrow(id);
  const item = mapStoredTool(existing);
  // 只删除目录项本身；访问统计等历史记录不使用外键关联，必须继续保留。
  await db.toolDirectoryItem.delete({ where: { id } });
  invalidatePublicTools();
  return item;
}

export async function moveToolDirectoryItem(id: string, direction: 'up' | 'down'): Promise<ToolDirectoryItemDto> {
  const item = await db.$transaction(async (tx) => {
    const current = await tx.toolDirectoryItem.findUnique({ where: { id } });
    if (!current || current.archivedAt) throw new ToolDirectoryNotFoundError();
    const siblings = await tx.toolDirectoryItem.findMany({
      where: { category: current.category, archivedAt: null },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    const currentIndex = siblings.findIndex((sibling) => sibling.id === id);
    const targetIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1;
    if (currentIndex < 0 || targetIndex < 0 || targetIndex >= siblings.length) return current;

    const reordered = [...siblings];
    const [moved] = reordered.splice(currentIndex, 1);
    reordered.splice(targetIndex, 0, moved);
    for (const [sortOrder, sibling] of reordered.entries()) {
      await tx.toolDirectoryItem.update({ where: { id: sibling.id }, data: { sortOrder } });
    }
    return tx.toolDirectoryItem.findUniqueOrThrow({ where: { id } });
  });
  invalidatePublicTools();
  return mapStoredTool(item);
}

export async function createToolDirectoryCategory(input: ToolCategoryCreateInput): Promise<ToolDirectoryCategoryDto> {
  const parsed = toolCategoryCreateSchema.safeParse(input);
  if (!parsed.success) throw new ToolDirectoryValidationError(parsed.error.issues[0]?.message || '分类参数无效');
  const { id, name } = parsed.data;

  const [idTaken, nameTaken] = await Promise.all([
    db.toolDirectoryCategory.findUnique({ where: { id } }),
    db.toolDirectoryCategory.findUnique({ where: { name } }),
  ]);
  if (idTaken) throw new ToolDirectoryValidationError('分类标识已存在');
  if (nameTaken) throw new ToolDirectoryValidationError('分类名称已存在');

  const max = await db.toolDirectoryCategory.aggregate({ _max: { sortOrder: true } });
  const category = await db.toolDirectoryCategory.create({
    data: { id, name, sortOrder: (max._max.sortOrder ?? -1) + 1 },
  });
  invalidatePublicTools();
  return mapStoredCategory(category);
}

export async function deleteToolDirectoryCategory(id: string): Promise<ToolDirectoryCategoryDto> {
  const category = await getCategoryOrThrow(id);
  const totalCount = await db.toolDirectoryCategory.count();
  if (totalCount <= 1) throw new ToolDirectoryValidationError('至少保留一个分类');
  const hasTools = await db.toolDirectoryItem.findFirst({
    where: { category: id },
    select: { id: true },
  });
  if (hasTools) throw new ToolDirectoryValidationError('分类下仍有工具，请先迁移或删除后再删除分类');
  await db.toolDirectoryCategory.delete({ where: { id } });
  invalidatePublicTools();
  return mapStoredCategory(category);
}

export async function updateToolDirectoryCategory(
  id: string,
  input: ToolCategoryUpdateInput,
): Promise<ToolDirectoryCategoryDto> {
  await getCategoryOrThrow(id);
  const data: { name?: string; hidden?: boolean } = {};
  if (input.name !== undefined) {
    const duplicate = await db.toolDirectoryCategory.findUnique({ where: { name: input.name } });
    if (duplicate && duplicate.id !== id) throw new ToolDirectoryValidationError('分类名称已存在');
    data.name = input.name;
  }
  if (input.hidden !== undefined) data.hidden = input.hidden;
  const category = await db.toolDirectoryCategory.update({ where: { id }, data });
  invalidatePublicTools();
  return mapStoredCategory(category);
}

export async function moveToolDirectoryCategory(
  id: string,
  direction: 'up' | 'down',
): Promise<ToolDirectoryCategoryDto> {
  const category = await db.$transaction(async (tx) => {
    const categories = await tx.toolDirectoryCategory.findMany({
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    const currentIndex = categories.findIndex((item) => item.id === id);
    if (currentIndex < 0) throw new ToolDirectoryValidationError('工具分类不存在');
    const targetIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1;
    if (targetIndex < 0 || targetIndex >= categories.length) return categories[currentIndex];

    const reordered = [...categories];
    const [moved] = reordered.splice(currentIndex, 1);
    reordered.splice(targetIndex, 0, moved);
    for (const [sortOrder, item] of reordered.entries()) {
      await tx.toolDirectoryCategory.update({ where: { id: item.id }, data: { sortOrder } });
    }
    return tx.toolDirectoryCategory.findUniqueOrThrow({ where: { id } });
  });
  invalidatePublicTools();
  return mapStoredCategory(category);
}

export async function getToolDirectorySnapshot(): Promise<ToolDirectorySnapshot> {
  const [storedCategories, storedTools] = await db.$transaction([
    db.toolDirectoryCategory.findMany({ orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }),
    db.toolDirectoryItem.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] }),
  ]);
  const categories = storedCategories.map(mapStoredCategory);
  const tools = sortTools(storedTools.map(mapStoredTool), categories);
  return {
    categories,
    tools: tools.map(({ id, name, description, category, href, icon, status, tags, sortOrder, archivedAt, hasPassword }) => ({
      id,
      name,
      description,
      category,
      href,
      icon,
      status,
      tags,
      sortOrder,
      archivedAt,
      requiresPassword: hasPassword,
    })),
  };
}

export async function replaceToolDirectorySnapshotInTransaction(
  tx: Prisma.TransactionClient,
  snapshot: ToolDirectorySnapshotInput,
): Promise<void> {
  const existingTools = await tx.toolDirectoryItem.findMany({
    select: { id: true, accessPasswordHash: true, accessPasswordVersion: true },
  });
  const existingById = new Map(existingTools.map((tool) => [tool.id, tool]));
  await tx.toolDirectoryItem.deleteMany();
  await tx.toolDirectoryCategory.deleteMany();
  await tx.toolDirectoryCategory.createMany({
    data: snapshot.categories.map((category) => ({
      id: category.id,
      name: category.name,
      sortOrder: category.sortOrder,
      hidden: category.hidden ?? false,
    })),
  });
  if (snapshot.tools.length > 0) {
    let lockedFallbackHash: string | null = null;
    const rows = [];
    for (const tool of snapshot.tools) {
      let accessPasswordHash: string | null = null;
      let accessPasswordVersion = 0;
      if (tool.requiresPassword) {
        const previous = existingById.get(tool.id);
        if (previous?.accessPasswordHash) {
          accessPasswordHash = previous.accessPasswordHash;
          accessPasswordVersion = previous.accessPasswordVersion;
        } else {
          if (!lockedFallbackHash) {
            lockedFallbackHash = await hashToolAccessPassword(randomBytes(32).toString('base64url'));
          }
          accessPasswordHash = lockedFallbackHash;
          accessPasswordVersion = 1;
        }
      }
      rows.push({
        id: tool.id,
        name: tool.name,
        description: tool.description,
        category: tool.category,
        href: tool.href,
        icon: tool.icon,
        status: tool.status,
        tags: JSON.stringify(tool.tags),
        sortOrder: tool.sortOrder,
        archivedAt: tool.archivedAt ? new Date(tool.archivedAt) : null,
        accessPasswordHash,
        accessPasswordVersion,
      });
    }
    await tx.toolDirectoryItem.createMany({ data: rows });
  }
}
