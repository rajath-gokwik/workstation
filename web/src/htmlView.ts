// A session's HTML page (issue folder) shown inside Workstation: its own scripts run, in an opaque origin
// (no access to the console or its token) and with no network, so nothing it loads or sends leaves the Mac.
// Links still open in a new browser tab.
export const PAGE_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";
export const sandboxedPage = (html: string) => `<meta http-equiv="Content-Security-Policy" content="${CSP}">${html}`;
