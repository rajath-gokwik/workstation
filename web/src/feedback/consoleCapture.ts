// Keeps the browser's recent console errors so a report can attach them (redacted on the server).
const MAX = 30;
const errors: string[] = [];

const stamp = () => new Date().toISOString().slice(11, 19);
const str = (v: unknown): string => {
  if (v instanceof Error) return `${v.name}: ${v.message}${v.stack ? `\n${v.stack.split('\n').slice(1, 4).join('\n')}` : ''}`;
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
};
const push = (line: string) => {
  errors.push(`${stamp()} ${line.slice(0, 2000)}`);
  if (errors.length > MAX) errors.splice(0, errors.length - MAX);
};

let installed = false;
export function installConsoleCapture(): void {
  if (installed) return;
  installed = true;
  const orig = console.error.bind(console);
  console.error = (...args: unknown[]) => { push(args.map(str).join(' ')); orig(...args); };
  window.addEventListener('error', (e) => push(`${e.message}${e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno})` : ''}`));
  window.addEventListener('unhandledrejection', (e) => push(`Unhandled rejection: ${str(e.reason)}`));
}

export const consoleErrors = (): string[] => [...errors];
