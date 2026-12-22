// Markdown → sanitised HTML for chat replies and Guide content. marked renders; DOMPurify strips anything
// active (scripts, event handlers, styles, forms, iframes, javascript: URLs). Links open in a new tab.
import DOMPurify from 'dompurify';
import { marked } from 'marked';

marked.setOptions({ gfm: true, breaks: false });

let hooked = false;
function hook(): void {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? '';
      if (href.startsWith('#')) return; // in-app links (Guide deep links)
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noreferrer noopener');
    }
    if (node.tagName === 'IMG') {
      const src = node.getAttribute('src') ?? '';
      if (!/^https:\/\//i.test(src) && !/^data:image\/(png|jpe?g|gif|webp);/i.test(src)) node.removeAttribute('src');
    }
  });
}

const CONFIG = {
  FORBID_TAGS: ['style', 'script', 'iframe', 'frame', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'option', 'link', 'meta', 'base', 'svg', 'math'],
  FORBID_ATTR: ['style', 'srcset', 'formaction', 'action', 'background'],
  ALLOW_DATA_ATTR: false,
};

/** Sanitises an HTML string (exported for tests). */
export function sanitize(html: string): string {
  hook();
  return DOMPurify.sanitize(html, CONFIG) as unknown as string;
}

/** Renders markdown to safe HTML. */
export function renderMarkdown(md: string): string {
  return sanitize(marked.parse(md, { async: false }) as string);
}

