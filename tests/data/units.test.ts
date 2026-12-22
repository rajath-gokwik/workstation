import { afterEach, describe, expect, it } from 'vitest';
import { cliCommand } from '../../server/data/cli.ts';
import { deleteSecret, getSecret, scrub, securityCommand, securityQuote, setKeychainExec, setSecret } from '../../server/data/keychain.ts';
import { fakeSecurity, securityWords } from './fakeSecurity.ts';
import { isPiiColumn, maskResult, maskText, maskValue } from '../../server/data/mask.ts';
import { sshArgs, Tunnels, validateTunnel } from '../../server/data/tunnel.ts';
import type { SourceInput } from '../../server/data/types.ts';

const ACC = 'source:123e4567-e89b-42d3-a456-426614174000';

afterEach(() => setKeychainExec(null));

describe('keychain wrapper', () => {
  it('never puts the secret in argv: writes go through `security -i` on stdin, for short and long secrets', async () => {
    for (const secret of ['hunter2-not-real', 'x'.repeat(3000)]) {
      const k = fakeSecurity();
      await setSecret(ACC, secret);
      const add = k.calls[0];
      expect(add.file).toBe('/usr/bin/security');
      expect(add.args).toEqual(['-i']);
      expect(add.stdin).toBe(`add-generic-password -U -s oncall-console -a ${ACC} -l "Workstation data source" -w "${secret}"\n`);
      for (const c of k.calls) expect(c.args.join(' ')).not.toContain(secret);
      // read back and compared
      expect(k.calls[1].args).toEqual(['find-generic-password', '-s', 'oncall-console', '-a', ACC, '-w']);
      expect(await getSecret(ACC)).toBe(secret);
    }
    const k = fakeSecurity();
    await setSecret(ACC, 'abc');
    await deleteSecret(ACC);
    expect(k.calls.at(-1)!.args).toEqual(['delete-generic-password', '-s', 'oncall-console', '-a', ACC]);
    expect(await getSecret(ACC)).toBeNull();
  });

  it('quoting survives quotes, spaces, backslashes and shell characters', async () => {
    const nasty = ['a b', 'q"uote', 'back\\slash', 'trail\\', '\\"', `it's $HOME \`id\` ;# & | > <`, ' lead and trail ', '"'.repeat(5)];
    for (const s of nasty) {
      expect(securityWords(securityQuote(s))).toEqual([s]);
      const words = securityWords(securityCommand(ACC, s));
      expect(words.slice(0, 7)).toEqual(['add-generic-password', '-U', '-s', 'oncall-console', '-a', ACC, '-l']);
      expect(words.at(-1)).toBe(s);
      fakeSecurity();
      await setSecret(ACC, s); // the fake parses stdin like security does; the read-back must match
      expect(await getSecret(ACC)).toBe(s);
    }
  });

  it('scrubs the secret from security error output', async () => {
    setKeychainExec(async (_f, args) => (args[0] === '-i' ? { code: 1, stdout: '', stderr: 'security: failed for "s3cr3t-x" (s3cr3t-x)' } : { code: 44, stdout: '', stderr: '' }));
    const e = (await setSecret(ACC, 's3cr3t-x').catch((x) => x)) as Error;
    expect(e.message).toMatch(/refused/);
    expect(e.message).not.toContain('s3cr3t-x');
  });

  it('refuses odd accounts, empty secrets and line breaks; fails when the read-back differs', async () => {
    fakeSecurity();
    await expect(setSecret('source:1; rm -rf /', 'x')).rejects.toThrow(/bad keychain account/);
    await expect(setSecret(ACC, '')).rejects.toThrow(/empty/);
    await expect(setSecret(ACC, 'a\nb')).rejects.toThrow(/line breaks/);
    await expect(setSecret(ACC, 'a\tb')).rejects.toThrow(/control characters/);
    setKeychainExec(async (_f, args) => (args[0] === 'find-generic-password' ? { code: 0, stdout: 'other\n', stderr: '' } : { code: 0, stdout: '', stderr: '' }));
    await expect(setSecret(ACC, 'abc')).rejects.toThrow(/read back/);
  });

  it('scrub removes the secret from error text', () => {
    expect(scrub('auth failed for pw s3cr3t-pass at host', 's3cr3t-pass')).toBe('auth failed for pw •••• at host');
    expect(scrub('x', null)).toBe('x');
  });
});

describe('PII masking', () => {
  it('flags personal columns, not technical "name" columns', () => {
    for (const c of ['phone', 'mobile_no', 'customer_phone', 'email', 'user_email', 'name', 'first_name', 'last_name', 'full_name', 'shipping_address', 'address_line1', 'pincode', 'username']) expect(isPiiColumn(c), c).toBe(true);
    for (const c of ['id', 'merchant_id', 'status', 'table_name', 'column_name', 'schema_name', 'created_at', 'amount']) expect(isPiiColumn(c), c).toBe(false);
  });

  it('masks phone and email patterns inside text, keeping a stable short tag', () => {
    const s = maskText('call +91 98765 43210 or 9876543210, mail a.b@example.com');
    expect(s).not.toMatch(/98765|43210|example\.com/);
    expect(s).toMatch(/\[phone:[0-9a-f]{4}\].*\[phone:[0-9a-f]{4}\].*\[email:[0-9a-f]{4}\]/);
    expect(maskText('9876543210')).toBe(maskText('9876543210'));
    expect(maskText('order 123456 total 4500')).toBe('order 123456 total 4500');
  });

  it('masks whole values of personal columns and nested keys in JSON', () => {
    const r = maskResult({
      columns: ['id', 'phone', 'meta', 'first_name'], rowCount: 1, truncated: false, ms: 1,
      rows: [[1, '9876543210', JSON.stringify({ email: 'x@y.co', city: 'Pune', contact: { mobile: '9999999999' } }), 'Asha']],
    });
    const [id, phone, meta, first] = r.rows[0] as string[];
    expect(id).toBe(1);
    expect(phone).toMatch(/^\[masked:[0-9a-f]{4}\]$/);
    expect(first).toMatch(/^\[masked:/);
    expect(meta).not.toContain('x@y.co');
    expect(meta).not.toContain('9999999999');
    expect(meta).toContain('Pune');
    expect(r.maskedColumns).toEqual(['phone', 'first_name']);
    expect(maskValue(null, null)).toBeNull();
  });
});

describe('ssh tunnel', () => {
  const spec = { bastion: 'bastion.example.internal', sshUser: 'rajath', sshPort: 2222, host: 'db.internal', port: 5432 };

  it('builds the exact ssh argv with ExitOnForwardFailure and BatchMode', () => {
    expect(sshArgs(spec, 15432)).toEqual([
      '-N', '-L', '127.0.0.1:15432:db.internal:5432',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=10',
      '-p', '2222', '--', 'rajath@bastion.example.internal',
    ]);
  });

  it('refuses option injection through host or user', () => {
    expect(validateTunnel({ ...spec, bastion: '-oProxyCommand=touch /tmp/x' })).toBeTruthy();
    expect(validateTunnel({ ...spec, sshUser: '-F/etc/x' })).toBeTruthy();
    expect(validateTunnel({ ...spec, host: 'a b' })).toBeTruthy();
    expect(() => sshArgs({ ...spec, bastion: '-x' }, 1)).toThrow();
  });

  it('reaps idle tunnels', () => {
    const t = new Tunnels(1000);
    const killed: string[] = [];
    // @ts-expect-error — poke a fake open tunnel in
    t.open.set('k', { key: 'k', localPort: 1, lastUsed: 0, child: { kill: (s: string) => { killed.push(s); return true; }, exitCode: null, killed: false } });
    expect(t.reapIdle(5000)).toBe(1);
    expect(killed).toEqual(['SIGTERM']);
    expect(t.count()).toBe(0);
  });
});

describe('equivalent CLI command', () => {
  const base: SourceInput = { name: 'x', type: 'postgres', env: 'sandbox', host: 'db.sbx', port: 5432, db: 'checkout', user: 'ro', ssh_host: null, ssh_user: null, options: {} };
  it('never contains a password; reads it from the Keychain for saved sources', () => {
    const c = cliCommand(base);
    expect(c).toContain('psql \'host=db.sbx port=5432 dbname=checkout user=ro sslmode=verify-full sslrootcert=system\'');
    expect(c).toContain('Keychain');
    const saved = cliCommand(base, ACC);
    expect(saved).toContain(`PGPASSWORD="$(security find-generic-password -s oncall-console -a ${ACC} -w)"`);
  });
  it('adds the ssh -L line and points the client at the tunnel', () => {
    const c = cliCommand({ ...base, ssh_host: 'bastion', ssh_user: 'me' });
    expect(c.split('\n')[0]).toBe('ssh -N -L 15432:db.sbx:5432 -o ExitOnForwardFailure=yes me@bastion &');
    expect(c).toContain('host=127.0.0.1 port=15432');
  });
  it('covers every type', () => {
    expect(cliCommand({ ...base, type: 'mysql', port: 3306 })).toMatch(/^mysql -h db.sbx -P 3306 -u ro/);
    expect(cliCommand({ ...base, type: 'redis', port: 6379, db: '0' })).toMatch(/redis-cli -h db.sbx -p 6379 --user/); // plain by default
    expect(cliCommand({ ...base, type: 'redis', port: 6379, db: '0', options: { tls: true } })).toMatch(/redis-cli -h db.sbx -p 6379 --tls/);
    expect(cliCommand({ ...base, type: 'clickhouse', port: 8443 })).toMatch(/clickhouse-client --host db.sbx --port 8443 --secure/);
    expect(cliCommand({ ...base, type: 'mongodb', port: 27017 })).toMatch(/^mongosh 'mongodb:\/\/db.sbx:27017\/checkout'|^mongosh mongodb:\/\/db.sbx:27017\/checkout/);
    expect(cliCommand({ ...base, type: 'trino', port: 443, options: { catalog: 'hive' } })).toMatch(/trino --server https:\/\/db.sbx:443 --user ro --catalog hive/);
    expect(cliCommand({ ...base, type: 'sqlite', env: 'prod', db: '/tmp/a b.db' })).toBe("sqlite3 -readonly '/tmp/a b.db'");
  });
});
