import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const DATA_DIR = process.env.ONCALL_DATA_DIR ?? path.join(ROOT, 'data');
export const AGENT_CWD = path.join(ROOT, 'agent-cwd');
export const DIST_DIR = path.join(ROOT, 'dist');
