import type { Prisma } from '@prisma/client';

/**
 * 有界合并血缘查询：Event 自身或合并来源在近窗内有成功推送/历史 pushedAt。
 * 仅用于查询构造，不改变 Event 归属；默认最多展开 3 层，防止递归查询无限膨胀。
 */
export function recentPushLineageWhere(
  cutoff: Date | null,
  depth = 3,
): Prisma.EventWhereInput {
  const own: Prisma.EventWhereInput[] = [
    cutOffPushedAt(cutoff),
    {
      deliveries: {
        some: {
          status: 'succeeded',
          ...(cutoff ? { sentAt: { gte: cutoff } } : {}),
        },
      },
    },
  ];
  if (depth <= 0) return { OR: own };
  return {
    OR: [
      ...own,
      {
        mergedEvents: {
          some: recentPushLineageWhere(cutoff, depth - 1),
        },
      },
    ],
  };
}

function cutOffPushedAt(cutoff: Date | null): Prisma.EventWhereInput {
  return cutoff
    ? { pushedAt: { not: null, gte: cutoff } }
    : { pushedAt: { not: null } };
}

/** 合并血缘与范围内动作时间（公开或推送完成）共同限制。 */
export function recentActivityWithLineageWhere(
  dateWhere: { gte?: Date; lte?: Date },
  depth = 3,
): Prisma.EventWhereInput {
  const own: Prisma.EventWhereInput[] = [
    { publicPublishedAt: dateWhere },
    { pushedAt: { not: null, ...dateWhere } },
    {
      deliveries: {
        some: {
          status: 'succeeded',
          OR: [{ sentAt: dateWhere }, { updatedAt: dateWhere }],
        },
      },
    },
  ];
  if (depth <= 0) return { OR: own };
  return {
    OR: [
      ...own,
      { mergedEvents: { some: recentActivityWithLineageWhere(dateWhere, depth - 1) } },
    ],
  };
}
