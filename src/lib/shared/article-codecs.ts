/** 文章字段的纯解析函数。 */
export function parseJsonArray(str: string): string[] {
  try {
    const parsed = JSON.parse(str)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function stripHtml(html: string): string {
  return html.replace(/<[^>]*>/g, '').trim()
}

const BRAND_SEPARATOR = /[|,，|]/

function flattenBrandValue(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) flattenBrandValue(item, out)
    return
  }
  if (typeof value !== 'string') return
  for (const part of value.split(BRAND_SEPARATOR)) {
    const token = part.trim()
    if (token) out.push(token)
  }
}

/** 规范品牌集合：JSON 数组、竖线、中英文逗号写法，以及数组元素内嵌分隔符都归一为同一 token 集。 */
export function normalizeBrandList(input: string | readonly string[] | null | undefined): string[] {
  if (!input) return []
  const out: string[] = []
  if (Array.isArray(input)) {
    flattenBrandValue(input, out)
  } else {
    const raw = String(input)
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) flattenBrandValue(parsed, out)
      else flattenBrandValue(raw, out)
    } catch {
      flattenBrandValue(raw, out)
    }
  }
  return [...new Set(out)]
}

export function serializeBrands(input: string | readonly string[] | null | undefined, max = 20): string {
  return JSON.stringify(normalizeBrandList(input).map((item) => item.slice(0, 100)).slice(0, max))
}

export function splitBrands(str: string): string[] {
  return normalizeBrandList(str)
}
