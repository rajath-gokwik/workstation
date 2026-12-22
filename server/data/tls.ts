// TLS for database connections. Certificates are verified by default against Node's root store plus the
// console's CA bundle (data/ca.pem — the Keychain export needed behind Netskope), NODE_EXTRA_CA_CERTS, and an
// optional per-source CA PEM file, all read at connect time. "Trust self-signed certificate" turns verification off
// and is allowed only for sandbox/local sources — never prod (refused when saving, and ignored here as well).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { msg } from '../messages.ts';
import { DATA_DIR } from '../paths.ts';
import type { Env, SourceOptions } from './types.ts';

export interface TlsSettings {
  /** False = plain connection. */
  enabled: boolean;
  rejectUnauthorized: boolean;
  /** Full CA list (Node roots + extra bundles) when verifying; undefined when not. */
  ca?: string[];
}

const MAX_PEM = 2 * 1024 * 1024;

/** Expands ~ and checks the file looks like a PEM certificate bundle. Returns the absolute path or an error. */
export function checkCaPath(p: string): { path: string | null; error: string | null } {
  const abs = path.resolve(p.trim().replace(/^~(?=\/|$)/, os.homedir()));
  if (!path.isAbsolute(p.trim().replace(/^~(?=\/|$)/, os.homedir()))) return { path: null, error: 'CA certificate path must be absolute (or start with ~).' };
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return { path: null, error: `${abs} is not a file.` };
    if (st.size > MAX_PEM) return { path: null, error: 'CA certificate file is too big.' };
    if (!fs.readFileSync(abs, 'utf8').includes('-----BEGIN CERTIFICATE-----')) return { path: null, error: `${abs} has no PEM certificate.` };
  } catch { return { path: null, error: `No readable file at ${abs}.` }; }
  return { path: abs, error: null };
}

function readPem(file: string | null | undefined): string[] {
  if (!file) return [];
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_PEM) return [];
    return fs.readFileSync(file, 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  } catch { return []; }
}

/** Amazon RDS / Aurora / DocumentDB certificates chain to Amazon's own RDS roots, which aren't in Node's store
 *  ("self-signed certificate in certificate chain"). The bundle is AWS's global-bundle.pem, saved under data/certs;
 *  it's added only for those hosts, so verification stays on (prod included). */
let rdsCaOverride: string | null = null;
/** Tests point this at a fake bundle (DATA_DIR is off-limits to them). */
export function setRdsCaFile(file: string | null): void { rdsCaOverride = file; }
export const rdsCaFile = () => rdsCaOverride ?? path.join(DATA_DIR, 'certs', 'rds-global-bundle.pem');
export const isAwsRdsHost = (host: string | null | undefined) => /\.(rds|docdb)\.amazonaws\.com(\.cn)?\.?$/i.test((host ?? '').trim());

/** CA bundles to add for this host (empty when none apply or the bundle file is missing). */
export function hostCaFiles(host: string | null | undefined): string[] {
  return isAwsRdsHost(host) && fs.existsSync(rdsCaFile()) ? [rdsCaFile()] : [];
}

/** A certificate failure on an RDS host with no bundle on disk: say where the bundle goes, after the driver's error. */
export function certHint(host: string | null | undefined, error: string): string {
  if (!isAwsRdsHost(host) || fs.existsSync(rdsCaFile())) return error;
  if (!/self[- ]signed certificate|unable to get local issuer|unable to verify the first certificate/i.test(error)) return error;
  return `${error} — ${msg('data.rdsCaMissing', { path: rdsCaFile() })}`;
}

/** Extra CA bundles the console trusts on top of Node's roots. */
export function extraCaFiles(): string[] {
  const files = [path.join(DATA_DIR, 'ca.pem'), process.env.NODE_EXTRA_CA_CERTS ?? ''];
  return [...new Set(files.filter(Boolean).map((f) => path.resolve(f)))];
}

export function tlsSettings(env: Env, o: SourceOptions): TlsSettings {
  const enabled = o.tls ?? env !== 'local';
  if (!enabled) return { enabled: false, rejectUnauthorized: true };
  if (o.trustSelfSigned && env !== 'prod') return { enabled: true, rejectUnauthorized: false };
  const ca = [...tls.rootCertificates, ...extraCaFiles().flatMap(readPem), ...readPem(o.caPath ? checkCaPath(o.caPath).path : null), ...(o.hostCaFiles ?? []).flatMap(readPem)];
  return { enabled: true, rejectUnauthorized: true, ca: [...new Set(ca)] };
}

/** Node TLS options for the drivers that take them (pg, mysql2, ioredis, https agents), or undefined for plain. */
export function nodeTls(env: Env, o: SourceOptions): { rejectUnauthorized: boolean; ca?: string[] } | undefined {
  const t = tlsSettings(env, o);
  if (!t.enabled) return undefined;
  return t.ca ? { rejectUnauthorized: true, ca: t.ca } : { rejectUnauthorized: false };
}
