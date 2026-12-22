// Read-only tool policy for the headless runs that remain: the collector, the startup tool check and the data assistant.
// Enforced by the CLI (--tools / --allowedTools / --disallowedTools) and checked against every run's
// init tool inventory: a read-only run may contain ONLY the exact tools listed here. Anything else —
// a denied tool that slipped through or a tool we have never seen — fails the policy (fail closed).

const SLACK = 'mcp__claude_ai_Slack__';
const ATL = 'mcp__claude_ai_Atlassian__';
const DOCS = 'mcp__claude_ai_Claude_Docs__';
const DATA = 'mcp__claude_ai_Claude_Data__';
const SIGNOZ = 'mcp__claude_ai_Signoz__';
const MEET = 'mcp__claude_ai_Meetings__';
const ks = (server: string, tools: string[]) => tools.map((t) => `mcp__plugin_kwikscout_${server}__${t}`);

/** Built-in tools made available to read-only runs (`--tools`); every other built-in is absent. */
export const READ_ONLY_BUILTINS = ['Bash', 'Read', 'Grep', 'Glob', 'Skill', 'ToolSearch'];

/** KwikScout reads. reserve/resume/record_investigation are deliberate: investigation bookkeeping. */
export const KWIKSCOUT_ALLOWED: string[] = [
  ...ks('kwik-db', ['list_datasources', 'list_tables', 'describe_table', 'run_query']),
  ...ks('kwik-signoz', ['search_logs', 'aggregate_logs', 'search_traces', 'aggregate_traces', 'get_trace', 'get_alert_rule', 'list_metrics', 'query_metrics']),
  ...ks('kwik-apis', ['list_apis', 'call_api']),
  ...ks('kwik-shopify', ['list_shopify_surfaces', 'shopify_query']),
  ...ks('kwik-atlassian', ['jira_get_issue', 'jira_get_attachment', 'jira_search', 'confluence_get_page', 'confluence_get_attachment', 'confluence_search']),
  ...ks('kwik-knowledge', ['whoami', 'list_teams', 'list_docs', 'read_doc', 'get_catalog_entry', 'list_catalog', 'search_knowledge',
    'grep_knowledge', 'find_api', 'get_dependencies', 'get_dependents', 'list_proposals', 'get_proposal']),
  ...ks('kwik-ops', ['reserve_investigation', 'resume_investigation', 'record_investigation', 'get_investigation', 'list_investigations', 'search_investigations']),
];

const SLACK_READS = ['slack_read_channel', 'slack_read_thread', 'slack_read_file', 'slack_read_canvas', 'slack_read_list',
  'slack_read_list_comments', 'slack_read_user_profile', 'slack_search_public', 'slack_search_public_and_private',
  'slack_search_channels', 'slack_search_users', 'slack_search_emojis', 'slack_get_reactions',
  'slack_list_channel_members', 'slack_list_user_channels'].map((t) => SLACK + t);

const ATLASSIAN_READS = ['getJiraIssue', 'searchJiraIssuesUsingJql', 'getTransitionsForJiraIssue', 'getJiraIssueRemoteIssueLinks',
  'getVisibleJiraProjects', 'getJiraProjectIssueTypesMetadata', 'getJiraIssueTypeMetaWithFields', 'getIssueLinkTypes',
  'lookupJiraAccountId', 'atlassianUserInfo', 'getAccessibleAtlassianResources', 'getConfluencePage', 'getConfluenceSpaces',
  'getConfluencePageDescendants', 'getConfluencePageFooterComments', 'getConfluencePageInlineComments',
  'getConfluenceCommentChildren', 'getPagesInConfluenceSpace', 'searchConfluenceUsingCql', 'search', 'fetch',
  'getCompassComponent', 'getCompassComponents', 'getCompassCustomFieldDefinitions', 'getContentFormatGuide',
  'getTeamworkGraphContext', 'getTeamworkGraphObject'].map((t) => ATL + t);

/** Removed from every read-only session: writes, plus tools we don't want present at all. */
export const DENIED_TOOLS: string[] = [
  'Edit', 'Write', 'NotebookEdit',
  'PublishPlugin', 'ShareOnboardingGuide', 'PushNotification', 'RemoteTrigger', 'CronCreate', 'CronDelete', 'ScheduleWakeup', 'DesignSync',
  ...['slack_send_message', 'slack_send_message_draft', 'slack_schedule_message', 'slack_add_reaction',
    'slack_create_canvas', 'slack_update_canvas', 'slack_create_list', 'slack_update_list',
    'slack_add_list_record', 'slack_update_list_record', 'slack_add_list_comment', 'slack_update_list_comment',
    'slack_create_conversation', 'slack_get_file_upload_url', 'slack_complete_file_upload'].map((t) => SLACK + t),
  ...['addCommentToJiraIssue', 'addWorklogToJiraIssue', 'addTeamworkGraphContext', 'createCompassComponent',
    'createCompassComponentRelationship', 'createCompassCustomFieldDefinition', 'createConfluenceFooterComment',
    'createConfluenceInlineComment', 'createConfluencePage', 'createIssueLink', 'createJiraIssue', 'editJiraIssue',
    'transitionJiraIssue', 'updateConfluencePage'].map((t) => ATL + t),
  ...['create', 'batch', 'update', 'delete', 'export', 'guide', 'query', 'read'].map((t) => DOCS + t),
  ...['certify_query', 'uncertify_query', 'set_certified_query_source', 'share_connector', 'unshare_connector',
    'share_live_queries', 'unshare_live_queries', 'get_certified_query_source', 'get_live_results', 'list_certified_queries',
    'shared_results', 'run_live_calls'].map((t) => DATA + t),
  ...['follow_meeting_transcript', 'get_meeting', 'get_meeting_action_items', 'get_meeting_transcript', 'list_meetings'].map((t) => MEET + t),
  ...['aggregate_logs', 'get_alert_coverage_gaps', 'get_audit_log', 'get_audit_stats', 'get_current_time', 'get_dashboard',
    'get_firing_alerts', 'get_guardrail_config', 'get_guardrail_suggestions', 'get_rate_limit_status', 'get_top_services_by_volume',
    'get_usage_stats', 'list_active_queries', 'list_alert_rules', 'list_dashboards', 'list_metric_names', 'list_service_operations',
    'list_services', 'query_dashboard_panel', 'query_metric_builder', 'query_metric_promql', 'query_traces',
    'reset_caller_rate_limit', 'resolve_service', 'search_logs'].map((t) => SIGNOZ + t),
  ...ks('kwik-knowledge', ['propose_change', 'edit_proposal', 'comment_proposal', 'withdraw_proposal', 'verify_proposal']),
  ...ks('kwik-ops', ['grade_investigation', 'list_graded_misses']),
  'mcp__kwikscout__show_grade_card', 'mcp__easel__chart',
];

/** The console's own data-query MCP server (server/data/mcp.ts): read-only, guarded, PII-masked. */
export const DATA_MCP_TOOLS = ['mcp__workstation-data__describe_table', 'mcp__workstation-data__run_readonly_query'];

const MCP_ALLOWED = [...KWIKSCOUT_ALLOWED, ...SLACK_READS, ...ATLASSIAN_READS, ...DATA_MCP_TOOLS];

/** Auto-approved for read-only runs. Anything else needs a permission prompt, which -p mode denies. */
export const ALLOWED_TOOLS: string[] = [
  'Read', 'Grep', 'Glob', 'Skill', 'ToolSearch',
  'Bash(git show:*)', 'Bash(git grep:*)', 'Bash(git fetch:*)', 'Bash(git log:*)', 'Bash(ls:*)',
  ...MCP_ALLOWED,
];

/** The only tool names a read-only session may contain. */
export const PERMITTED_INVENTORY = new Set<string>([...READ_ONLY_BUILTINS, ...MCP_ALLOWED]);

export interface PolicyCheck { ok: boolean; violations: string[]; toolCount: number }

/** Every resolved tool must be on the exact allowlist; denied or unknown tools are violations. */
export function checkToolList(tools: string[], permitted: ReadonlySet<string> = PERMITTED_INVENTORY): PolicyCheck {
  const violations = tools.filter((t) => !permitted.has(t));
  return { ok: violations.length === 0, violations, toolCount: tools.length };
}

export interface ToolFlags {
  builtins: string[];
  allowed: string[];
  disallowed: string[];
  /** The exact inventory an enforced run may contain (default: the read-only set). */
  permitted?: ReadonlySet<string>;
}

export const READ_ONLY_FLAGS: ToolFlags = { builtins: READ_ONLY_BUILTINS, allowed: ALLOWED_TOOLS, disallowed: DENIED_TOOLS };

/** Collector: no built-ins, and only the reads it needs are auto-approved (a thread read only for old answered posts, #83). */
export const COLLECTOR_FLAGS: ToolFlags = {
  builtins: [], allowed: [ATL + 'searchJiraIssuesUsingJql', SLACK + 'slack_read_channel', SLACK + 'slack_read_thread'], disallowed: DENIED_TOOLS,
};

/** PRs page board read: one Jira search, nothing else. */
export const BOARD_FLAGS: ToolFlags = { builtins: [], allowed: [ATL + 'searchJiraIssuesUsingJql'], disallowed: DENIED_TOOLS };

/** Executor: no built-ins and exactly one auto-approved tool; every other write is removed. */
/** Plugin MCP servers an executor step must never reach (issue 11: a read-back picked KwikScout's jira_get_issue). */
export const PLUGIN_SERVERS = ['kwik-apis', 'kwik-atlassian', 'kwik-db', 'kwik-knowledge', 'kwik-ops', 'kwik-shopify', 'kwik-signoz']
  .map((s) => `mcp__plugin_kwikscout_${s}`);

export function executorFlags(tool: string): ToolFlags {
  return { builtins: [], allowed: [tool], disallowed: [...DENIED_TOOLS.filter((t) => t !== tool), ...PLUGIN_SERVERS.filter((s) => !tool.startsWith(`${s}__`))] }; // not the step's own server (save_query: kwik-db, #101)
}

// ---- executor: attach report files to a Jira ticket through Claude in Chrome ----

export const CHROME = 'mcp__claude-in-chrome__';
/** The attach run's whole browser vocabulary, in the order it uses them. */
export const ATTACH_CHROME_TOOLS = ['tabs_context_mcp', 'navigate', 'javascript_tool', 'read_page', 'file_upload', 'tabs_close_mcp'].map((t) => CHROME + t);
const OTHER_CHROME_TOOLS = ['browser_batch', 'computer', 'find', 'form_input', 'get_page_text', 'gif_creator', 'list_connected_browsers',
  'read_console_messages', 'read_network_requests', 'resize_window', 'select_browser', 'switch_browser', 'tabs_create_mcp', 'upload_image'].map((t) => CHROME + t);

/**
 * The attach run: the six Chrome tools above, and Read limited to the issue's reports folder (Claude in Chrome only
 * hands a page files the session may read). Every other tool is denied; the executor also checks each call's exact input.
 */
export function attachFlags(reportsDir: string): ToolFlags {
  const abs = `/${reportsDir.replace(/\/+$/, '')}`;
  return {
    builtins: ['Read'],
    allowed: [...ATTACH_CHROME_TOOLS, `Read(${abs}/**)`],
    disallowed: [...DENIED_TOOLS, ...OTHER_CHROME_TOOLS],
  };
}
