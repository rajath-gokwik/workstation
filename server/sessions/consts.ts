// Constants shared by the session prompts and the oncall-console MCP server. Keep this file dependency-light: the MCP
// server runs as its own process (no --experimental-sqlite), so nothing here may pull in the store.
import { CONTRACT_TEXT } from '../contract.ts';

export const CONSOLE_MCP = 'workstation';

/** propose_reply's description: the old investigation contract, now a tool input. */
export const PROPOSE_REPLY_HELP = `Show the user your findings and the exact reply as an approval card in Workstation. They approve (it posts, attaches the
files you list, runs the close transition and reads it back from Jira) or edits it. Fields (blocker, jira_after and
resolution are described on the fields themselves):
${CONTRACT_TEXT}
Writing: follow the writing skill (~/.claude/skills/writing); tag people as [~Display Name] exactly as Jira shows them.
"draft.attachments": merchant-facing files only. "draft.unverified": the card warns them. "draft" null when no reply is needed.`;

