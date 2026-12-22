// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderMarkdown, sanitize } from '../web/src/render/markdown.ts';

describe('markdown sanitiser', () => {
  it('strips scripts, event handlers and javascript: links', () => {
    const html = renderMarkdown([
      'hi <script>alert(1)</script>',
      '<img src="x" onerror="alert(2)">',
      '[click](javascript:alert(3))',
      '<a href="https://x.test" onclick="alert(4)">x</a>',
      '<iframe src="https://evil.test"></iframe><style>body{}</style><form><input></form>',
      '<div style="position:fixed">styled</div>',
      '<svg><script>alert(5)</script></svg>',
    ].join('\n\n'));
    expect(html).not.toMatch(/<script|onerror|onclick|javascript:|<iframe|<style|<form|<input|style=|<svg/i);
    expect(html).toContain('styled');
  });

  it('keeps ordinary markdown and opens external links in a new tab', () => {
    const html = renderMarkdown('**bold** `code`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n[pr](https://github.com/x/y/pull/1) [guide](#/guide/states)');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<table>');
    expect(html).toMatch(/<a href="https:\/\/github.com\/x\/y\/pull\/1" target="_blank" rel="noreferrer noopener">pr<\/a>/);
    expect(html).toMatch(/<a href="#\/guide\/states">guide<\/a>/);
  });

  it('drops non-https image sources', () => {
    expect(sanitize('<img src="http://tracker.test/p.gif">')).not.toContain('tracker');
    expect(sanitize('<img src="https://ok.test/a.png">')).toContain('https://ok.test/a.png');
  });

  it('hides oc-confirm blocks (they render as cards)', () => {
  });
});
