// "Explain this page": where each screen's Guide entry lives.

const map = new Map<string, string>([
  ['list', '#/guide/overview/issues'],
  ['issue', '#/guide/overview/issue'],
  ['session', '#/guide/overview/session-page'],
  ['dev', '#/guide/overview/maintainer'],
  ['data', '#/guide/overview/tools'],
  ['home', '#/guide/overview/home'],
  ['notes', '#/guide/overview/tools'],
  ['machine', '#/guide/overview/tools'],
  ['knowledge', '#/guide/overview/knowledge'],
  ['prs', '#/guide/overview/prs'],
  ['reviews', '#/guide/overview/reviews'],
  ['setup', '#/guide/overview/setup'],
]);

export function explainHref(view: string): string | null { return map.get(view) ?? null; }
