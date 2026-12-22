// GET /api/atlas: everything the Atlas page draws. The server builds it (server/atlas.ts); bus event {type:'atlas'} = refetch.
export type Area = 'work' | 'skills' | 'memory' | 'data' | 'tools' | 'keys';
export interface Item { id: string; area: Area; title: string; sum: string; ref: string; topic: string | null; at: string | null; fresh: boolean }
/** A fact in the brain: what is true, with its source; topic = a topic id or 'general'; replaces = the fact it corrected. */
export interface Fact { id: number; at: string; text: string; source: string; topic: string; by: string; replaces: number | null }
/** A past Claude session; terminal = its Workstation session when it has one; sub = the ticket's summary or its description. */
export interface SessionRef { sid: string; file: string; started: string; title: string; sub: string | null; cwd: string | null; terminal: number | null }
/** briefing = exactly what a new session on this topic gets (after the general facts). skill = its skill section, if one. */
export interface Topic { id: string; name: string; sh: string; sum: string; skill: string | null; facts: Fact[]; sessions: SessionRef[]; briefing: string }
export interface Skill { name: string; desc: string; path: string; files: { file: string; sections: string[] }[] }
export interface SkillGroup { id: 'always' | 'yours' | 'team' | 'plugin'; name: string; skills: Skill[] }
export type DecisionStatus = 'open' | 'auto' | 'accepted' | 'skipped' | 'undone';
/** A change the crew or a session made. Open = waits for him (why = what to check); auto = applied, with Undo. */
export interface Decision { id: string; title: string; why: string; conf: number | null; manual: boolean; status: DecisionStatus; topic: string | null; by: string; at: string; kind: 'files' | 'proposal' | 'topic' | 'fact' }
export interface Crew { id: 'sleep' | 'briefer' | 'maintainer'; name: string; ini: string; line: string; running: boolean; last: string | null }
/** ref = data sources, tools (MCP servers, workflows) and keys: a reference list, not tied to topics. */
export interface AtlasData { topics: Topic[]; general: Fact[]; skills: SkillGroup[]; ref: Item[]; decisions: Decision[]; crew: Crew[]; indexedAt: string }
// Actions: POST /api/atlas/decisions/:id/accept · /skip · /undo ; POST /api/atlas/chat → {terminal} ; POST /api/atlas/sessions/open {sid} → {terminal}
// (then go to #/sessions/<terminal>) ; POST /api/atlas/keys {name, purpose, value} (value goes to the Keychain, never back).
