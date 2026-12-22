// Shared rendering: sanitised markdown (Guide, feedback, conversations).
import { useMemo } from 'react';
import { renderMarkdown } from './markdown.ts';
import './render.css';

/** Sanitised markdown. */
export function Md({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  // eslint-disable-next-line react/no-danger -- sanitised by DOMPurify in renderMarkdown
  return <div className={`md${className ? ` ${className}` : ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
}
