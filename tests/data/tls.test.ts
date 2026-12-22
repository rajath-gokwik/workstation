import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { parseInput } from '../../server/data/service.ts';
import { certHint, checkCaPath, hostCaFiles, isAwsRdsHost, nodeTls, rdsCaFile, setRdsCaFile, tlsSettings } from '../../server/data/tls.ts';

const PEM = (n: string) => `-----BEGIN CERTIFICATE-----\nMIIB${n}fakefakefake\n-----END CERTIFICATE-----\n`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oncall-tls-'));
const caFile = path.join(dir, 'db-ca.pem');
fs.writeFileSync(caFile, PEM('custom'));
const extraFile = path.join(dir, 'extra.pem');
fs.writeFileSync(extraFile, PEM('netskope'));
const prevExtra = process.env.NODE_EXTRA_CA_CERTS;
afterEach(() => { if (prevExtra === undefined) delete process.env.NODE_EXTRA_CA_CERTS; else process.env.NODE_EXTRA_CA_CERTS = prevExtra; });

describe('TLS option matrix', () => {
  it('verifies certificates by default on every env, with Node roots', () => {
    for (const env of ['prod', 'sandbox', 'local'] as const) {
      const t = tlsSettings(env, { tls: true });
      expect(t.enabled).toBe(true);
      expect(t.rejectUnauthorized).toBe(true);
      expect(t.ca).toEqual(expect.arrayContaining([tls.rootCertificates[0]]));
    }
  });

  it('TLS defaults: on for prod/sandbox, off for local; off means plain', () => {
    expect(tlsSettings('prod', {}).enabled).toBe(true);
    expect(tlsSettings('sandbox', {}).enabled).toBe(true);
    expect(tlsSettings('local', {}).enabled).toBe(false);
    expect(nodeTls('prod', { tls: false })).toBeUndefined();
  });

  it('"trust self-signed" turns verification off only for sandbox/local — prod ignores it', () => {
    expect(nodeTls('sandbox', { trustSelfSigned: true })).toEqual({ rejectUnauthorized: false });
    expect(nodeTls('local', { tls: true, trustSelfSigned: true })).toEqual({ rejectUnauthorized: false });
    const prod = nodeTls('prod', { trustSelfSigned: true });
    expect(prod?.rejectUnauthorized).toBe(true);
    expect(prod?.ca?.length).toBeGreaterThan(0);
  });

  it('adds NODE_EXTRA_CA_CERTS (read at connect time) and the per-source CA file to the roots', () => {
    process.env.NODE_EXTRA_CA_CERTS = extraFile;
    const t = nodeTls('prod', { caPath: caFile })!;
    expect(t.ca).toEqual(expect.arrayContaining([PEM('netskope').trim(), PEM('custom').trim(), tls.rootCertificates[0]]));
  });

  it('checkCaPath accepts a PEM file (~ ok) and rejects missing, non-PEM and relative paths', () => {
    expect(checkCaPath(caFile)).toEqual({ path: caFile, error: null });
    expect(checkCaPath('relative/ca.pem').error).toMatch(/absolute/);
    expect(checkCaPath(path.join(dir, 'nope.pem')).error).toMatch(/No readable file/);
    const notPem = path.join(dir, 'x.txt');
    fs.writeFileSync(notPem, 'hello');
    expect(checkCaPath(notPem).error).toMatch(/no PEM/);
  });
});

describe('source form validation for TLS options', () => {
  const base = { name: 'x', type: 'postgres', host: 'db.internal', port: 5432 };
  it('refuses "trust self-signed" for prod, allows it for sandbox and local', () => {
    expect(() => parseInput({ ...base, env: 'prod', options: { trustSelfSigned: true } })).toThrow(/Prod sources must verify certificates/);
    expect(parseInput({ ...base, env: 'sandbox', options: { trustSelfSigned: true } }).options.trustSelfSigned).toBe(true);
    expect(parseInput({ ...base, env: 'local', options: { trustSelfSigned: true } }).options.trustSelfSigned).toBe(true);
    expect(parseInput({ ...base, env: 'prod', options: { trustSelfSigned: false } }).options.trustSelfSigned).toBeUndefined();
  });
  it('validates the CA path and stores it absolute', () => {
    expect(parseInput({ ...base, env: 'prod', options: { caPath: caFile } }).options.caPath).toBe(caFile);
    expect(() => parseInput({ ...base, env: 'prod', options: { caPath: '/nope/ca.pem' } })).toThrow(/No readable file/);
  });

  it('Amazon RDS hosts get the RDS CA bundle added, still verified (prod included); input cannot set it', () => {
    const rds = path.join(dir, 'rds-global-bundle.pem');
    fs.writeFileSync(rds, PEM('rdsroot'));
    setRdsCaFile(rds);
    try {
      expect(isAwsRdsHost('prod-db.abc123.ap-south-1.rds.amazonaws.com')).toBe(true);
      expect(isAwsRdsHost('x.cluster-ro-abc.ap-south-1.rds.amazonaws.com')).toBe(true);
      expect(isAwsRdsHost('docs.abc.docdb.amazonaws.com')).toBe(true);
      expect(isAwsRdsHost('rds.amazonaws.com.evil.example')).toBe(false);
      expect(isAwsRdsHost('db.sandbox.internal')).toBe(false);
      expect(hostCaFiles('prod-db.abc123.ap-south-1.rds.amazonaws.com')).toEqual([rds]);
      expect(hostCaFiles('db.sandbox.internal')).toEqual([]);
      const t = nodeTls('prod', { hostCaFiles: [rds] });
      expect(t?.rejectUnauthorized).toBe(true);
      expect(t?.ca).toEqual(expect.arrayContaining([PEM('rdsroot').trim(), tls.rootCertificates[0]]));
      expect(parseInput({ ...base, env: 'prod', options: { hostCaFiles: ['/etc/evil.pem'] } }).options).not.toHaveProperty('hostCaFiles');
      // bundle present: errors pass through unchanged
      expect(certHint('a.rds.amazonaws.com', 'self-signed certificate in certificate chain')).toBe('self-signed certificate in certificate chain');
    } finally { setRdsCaFile(null); }
  });

  it('a certificate error on an RDS host without the bundle says where to put it', () => {
    setRdsCaFile(path.join(dir, 'missing.pem'));
    try {
      expect(hostCaFiles('a.rds.amazonaws.com')).toEqual([]);
      expect(certHint('a.rds.amazonaws.com', 'self-signed certificate in certificate chain')).toBe(
        `self-signed certificate in certificate chain — Amazon RDS host: save AWS's RDS CA bundle (global-bundle.pem) as ${rdsCaFile()} and test again.`);
      expect(certHint('a.rds.amazonaws.com', 'password authentication failed')).toBe('password authentication failed');
      expect(certHint('db.internal', 'self-signed certificate in certificate chain')).toBe('self-signed certificate in certificate chain');
    } finally { setRdsCaFile(null); }
  });
});
