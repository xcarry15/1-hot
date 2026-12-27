import { parse, type HTMLElement as ParsedElement, type Node as ParsedNode } from 'node-html-parser';

type SelectorInput = string | ParsedNode | HtmlSelection | null | undefined;

function isParsedElement(node: ParsedNode): node is ParsedElement {
  return typeof (node as ParsedElement).matches === 'function';
}

function hasQuerySelectorAll(node: ParsedNode): node is ParsedElement {
  return typeof (node as ParsedElement).querySelectorAll === 'function';
}

export class HtmlSelection {
  private readonly items: ParsedNode[];

  constructor(items: ParsedNode[]) {
    this.items = items;
  }

  get length(): number {
    return this.items.length;
  }

  first(): HtmlSelection {
    return new HtmlSelection(this.items.slice(0, 1));
  }

  each(callback: (index: number, element: ParsedNode) => unknown): this {
    for (let index = 0; index < this.items.length; index += 1) {
      if (callback(index, this.items[index]) === false) break;
    }
    return this;
  }

  toArray(): ParsedNode[] {
    return this.items.slice();
  }

  attr(name: string): string | undefined {
    const first = this.items[0];
    if (!first || !isParsedElement(first)) return undefined;
    return first.getAttribute(name) ?? undefined;
  }

  text(): string {
    return this.items.map(item => item.textContent ?? '').join('');
  }

  html(): string {
    return this.items.map(item => {
      if (isParsedElement(item)) return item.innerHTML;
      return item.toString();
    }).join('');
  }

  is(selector: string): boolean {
    return this.items.some(item => isParsedElement(item) && item.matches(selector));
  }

  find(selector: string): HtmlSelection {
    const found: ParsedNode[] = [];
    const seen = new Set<ParsedNode>();
    for (const item of this.items) {
      if (!hasQuerySelectorAll(item)) continue;
      for (const match of item.querySelectorAll(selector)) {
        if (!seen.has(match)) {
          seen.add(match);
          found.push(match);
        }
      }
    }
    return new HtmlSelection(found);
  }

  closest(selector: string): HtmlSelection {
    const found: ParsedNode[] = [];
    const seen = new Set<ParsedNode>();
    for (const item of this.items) {
      let current: ParsedNode | null = item;
      while (current) {
        if (isParsedElement(current) && current.matches(selector)) {
          if (!seen.has(current)) {
            seen.add(current);
            found.push(current);
          }
          break;
        }
        current = current.parentNode;
      }
    }
    return new HtmlSelection(found);
  }

  remove(): this {
    for (const item of this.items) item.remove();
    return this;
  }
}

export interface HtmlLoader {
  (selector?: SelectorInput): HtmlSelection;
  root(): HtmlSelection;
  html(): string;
}

function wrapDocumentFragment(html: string): string {
  if (/<(?:!doctype\s+html|html|body)(?:\s|>|$)/i.test(html)) return html;
  return `<html><head></head><body>${html}</body></html>`;
}

export function loadHtml(html: string, _options?: unknown, isDocument = true): HtmlLoader {
  // Default node-html-parser drops unclosed elements at EOF; keep them closed so
  // malformed source HTML retains its article body instead of becoming empty.
  const root = parse(isDocument ? wrapDocumentFragment(html) : html, { parseNoneClosedTags: true });
  const rootSelection = new HtmlSelection([root]);

  const loader = ((selector?: SelectorInput): HtmlSelection => {
    if (typeof selector === 'string') {
      const trimmed = selector.trim();
      if (!trimmed) return new HtmlSelection([]);
      return new HtmlSelection(root.querySelectorAll(trimmed));
    }
    if (selector instanceof HtmlSelection) return selector;
    if (selector) return new HtmlSelection([selector]);
    return new HtmlSelection([]);
  }) as HtmlLoader;

  loader.root = () => rootSelection;
  loader.html = () => rootSelection.html();
  return loader;
}
