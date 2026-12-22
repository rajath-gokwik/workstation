export declare const ASK_TOOLS: Set<string>;
export declare const GATE_MATCHER: string;
export declare function classify(toolName: string, input: unknown, cwd?: string, pm?: boolean): { decision: 'allow' } | { decision: 'ask' | 'deny'; reason: string };
export declare function isDeployComment(cmd: string): boolean;
export declare function spendDeployGrant(dataDir: string | undefined, terminal: number | null, cmd: string, nowMs?: number): boolean;
export declare function isPmSession(dataDir: string | undefined, terminal: number | null): boolean;
export declare function writeTarget(toolName: string, input: unknown): string | null;
export declare function grantFollowUps(dataDir: string | undefined, terminal: number | null, toolName: string, input: unknown, nowMs?: number): void;
export declare function isFollowUp(dataDir: string | undefined, terminal: number | null, toolName: string, input: unknown, nowMs?: number): boolean;
