// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageView } from '../web/src/ui.tsx';

const html = (role: 'user' | 'assistant' | 'system', text: string) => renderToStaticMarkup(createElement(MessageView, { role, text, time: '09:03' }));

describe('Ask thread messages', () => {
  it('renders Claude replies as markdown, not raw ** and backticks', () => {
    const out = html('assistant', '**Where:** `s3://bucket/.env`\n\n1. Add the IDs\n   - Tallow');
    expect(out).toContain('<strong>Where:</strong>');
    expect(out).toContain('<code>s3://bucket/.env</code>');
    expect(out).toContain('<ol>');
    expect(out).not.toContain('**');
    expect(out).toContain('class="md"');
  });
  it('keeps the user’s own text literal and sanitises replies', () => {
    expect(html('user', 'where is **this**?')).toContain('where is **this**?');
    expect(html('assistant', 'hi <img src=x onerror="alert(1)">')).not.toMatch(/onerror/);
  });
});
