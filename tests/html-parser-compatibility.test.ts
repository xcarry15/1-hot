import { describe, expect, it } from 'vitest';
import { loadHtml } from '../src/lib/html';
import { extractDateFromUrl, extractMetaPublishedAt } from '../src/lib/date-utils';
import { cleanContent, cleanContentMarkdown, extractArticleBody } from '../src/lib/cleaner';

describe('HTML parser compatibility wrapper', () => {
  it('extracts normal closed article bodies and removes page noise', () => {
    const html = `<!doctype html><html><head><meta property="article:published_time" content="2026-08-04T12:00:00+08:00"></head><body>
      <header><nav><a href="/">首页</a></nav></header>
      <article class="article-content"><h2>长标题内容</h2><p>第一段正文</p><p>第二段正文</p><div class="share-box">分享</div><script>bad()</script></article>
      <footer><p>版权信息</p></footer>
    </body></html>`;
    const body = extractArticleBody(html);
    expect(body).toBe('<h2>长标题内容</h2><p>第一段正文</p><p>第二段正文</p>');
    expect(cleanContent(body)).toBe('长标题内容\n第一段正文\n第二段正文');
    expect(cleanContentMarkdown(body)).toBe('## 长标题内容\n第一段正文\n第二段正文');
    expect(extractMetaPublishedAt(html)?.toISOString()).toBe('2026-08-04T04:00:00.000Z');
  });
  it('supports preset selectors, closest and attributes', () => {
    const $ = loadHtml('<html><body><div class="kr-flow-article-item"><a class="article-item-title" href="/p/123">标题</a><p class="desc">摘要</p></div></body></html>');
    const item = $('.kr-flow-article-item').first();
    expect(item.length).toBe(1);
    expect(item.find('a.article-item-title[href^="/p/"]').attr('href')).toBe('/p/123');
    expect(item.find('a').first().text()).toBe('标题');
    expect(item.find('a').closest('.kr-flow-article-item').is('div')).toBe(true);
  });

  it('supports fragment cleanup and HTML serialization', () => {
    const $ = loadHtml('<p class="keep">保留</p><div class="instructions">删除</div><script>x()</script>', {}, false);
    $('script, .instructions').remove();
    expect($.html()).toBe('<p class="keep">保留</p>');
  });

  it('extracts published dates from meta, LD+JSON and visible selectors', () => {
    expect(extractMetaPublishedAt('<html><head><meta property="article:published_time" content="2026-08-04T12:00:00+08:00"></head></html>')?.toISOString()).toBe('2026-08-04T04:00:00.000Z');
    expect(extractMetaPublishedAt('<html><head><script type="application/ld+json">{"datePublished":"2026-08-05T08:30:00+08:00"}</script></head></html>')?.toISOString()).toBe('2026-08-05T00:30:00.000Z');
    expect(extractMetaPublishedAt('<html><body><span class="article-time">2026-08-06 09:15</span></body></html>')?.getFullYear()).toBe(2026);
    expect(extractDateFromUrl('https://example.com/20260804/692331.shtml')).toBe('2026-08-04');
  });

  it('keeps article body from pages with unclosed containers', () => {
    const html = `<!doctype html><html><head><meta property="article:published_time" content="2026-08-01T12:30:00+08:00"></head><body>
      <header><nav><a href="/">首页</a></nav></header>
      <main><article class="article-content"><p>第一段正文</p><p>第二段正文</p>
        <div class="instructions">说明</div><div class="share-box">分享</div>
      </main><aside class="sidebar"><div class="related">相关推荐</div></aside>
      <footer><p>版权</p></footer><script>x()</script></body></html>`;
    const body = extractArticleBody(html);
    expect(body).toContain('第一段正文');
    expect(body).toContain('第二段正文');
    expect(body).not.toContain('说明');
    expect(body).not.toContain('分享');
    expect(cleanContent(body)).toBe('第一段正文\n第二段正文');
    expect(cleanContentMarkdown(body)).toBe('第一段正文\n第二段正文');
    expect(extractMetaPublishedAt(html)?.toISOString()).toBe('2026-08-01T04:30:00.000Z');
  });

  it('handles unclosed nested blocks and fragments like a browser parser', () => {
    const html = '<html><body><div class="post-text"><p>第一段正文<p>第二段正文<h2>小标题内容</h2><ul><li>条目一<li>条目二</ul><div class="instructions">删除</div></div></body></html>';
    const body = extractArticleBody(html);
    expect(body).toContain('<p>第一段正文</p>');
    expect(body).toContain('<p>第二段正文</p>');
    expect(body).toContain('<h2>小标题内容</h2>');
    expect(body).toContain('<li>条目一</li>');
    expect(body).not.toContain('删除');
    expect(cleanContent(body)).toBe('第一段正文\n第二段正文\n小标题内容\n条目一条目二');

    const fragment = loadHtml('<p>正文</p><div class="instructions">说明', {}, false);
    expect(fragment('div.instructions').length).toBe(1);
    fragment('.instructions').remove();
    expect(fragment.html()).toBe('<p>正文</p>');
  });

  it('keeps visible publication dates and cleanup on malformed HTML', () => {
    const html = '<html><body><div class="article-content"><span class="article-time">2026-08-06 09:15</span><p>第一段正文<script>bad()</script><p>第二段正文</div></body>';
    expect(extractMetaPublishedAt(html)?.getFullYear()).toBe(2026);
    const body = extractArticleBody(html);
    expect(body).not.toContain('bad()');
    expect(cleanContent(body)).toBe('2026-08-06 09:15第一段正文\n第二段正文');
  });
});
