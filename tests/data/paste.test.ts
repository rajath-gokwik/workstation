import { describe, expect, it } from 'vitest';
import { keyFor, parseCredentials, shellWords } from '../../server/data/paste.ts';

const p = (t: string, sel?: Parameters<typeof parseCredentials>[1]) => parseCredentials(t, sel).fields;

describe('paste credentials', () => {
  it('URLs: postgres, encoded password, sslmode, jdbc, mongo srv + multi-host, rediss, mysql', () => {
    expect(p('postgres://ro_user:p%40ss%3Aw0rd@db.sandbox.internal:6432/checkout?sslmode=disable')).toEqual({
      type: 'postgres', user: 'ro_user', password: 'p@ss:w0rd', host: 'db.sandbox.internal', port: 6432, db: 'checkout', tls: false,
    });
    expect(p('jdbc:postgresql://db.internal:5432/core?user=reader&password=fake-pw')).toEqual({ type: 'postgres', host: 'db.internal', port: 5432, db: 'core', user: 'reader', password: 'fake-pw' });
    expect(p('mongodb+srv://app:fakepw@cluster0.abc.mongodb.net/orders?authSource=admin')).toEqual({
      type: 'mongodb', srv: true, user: 'app', password: 'fakepw', host: 'cluster0.abc.mongodb.net', db: 'orders', authSource: 'admin',
    });
    const multi = parseCredentials('mongodb://u:pw@m1.internal:27017,m2.internal:27017/db1');
    expect(multi.fields.host).toBe('m1.internal');
    expect(multi.notes[0]).toContain('2 hosts');
    expect(p('rediss://default:tok@cache.internal:6380/2')).toEqual({ type: 'redis', tls: true, user: 'default', password: 'tok', host: 'cache.internal', port: 6380, db: '2' });
    expect(p('mysql://root:pw@my.internal/shop')).toMatchObject({ type: 'mysql', host: 'my.internal', db: 'shop', user: 'root', password: 'pw' });
  });

  it('a hand-written password keeps every character: @ / ? # in URLs, trailing , ; on labelled lines', () => {
    expect(p('postgres://u:a@b@h.internal/d')).toMatchObject({ user: 'u', password: 'a@b', host: 'h.internal', db: 'd' });
    expect(p('postgres://u:Ab/c?d#e@h.internal:5432/d?sslmode=disable')).toMatchObject({ user: 'u', password: 'Ab/c?d#e', host: 'h.internal', port: 5432, db: 'd', tls: false });
    expect(p('postgresql://reader:x9@y/z#@prod-db.abc.ap-south-1.rds.amazonaws.com:5432/gokwik_db')).toMatchObject({
      user: 'reader', password: 'x9@y/z#', host: 'prod-db.abc.ap-south-1.rds.amazonaws.com', port: 5432, db: 'gokwik_db' });
    expect(p('Password: fake;pw,')).toEqual({ password: 'fake;pw,' });
    expect(p('Password: "fake pw;"')).toEqual({ password: 'fake pw;' });
    expect(p('DB name: core,')).toEqual({ db: 'core' });
  });

  it('psql commands: flags, PGPASSWORD, conninfo string, line continuations', () => {
    expect(p('PGPASSWORD=fakepw psql -h db.internal -p 5433 -U reader -d checkout')).toEqual({ password: 'fakepw', type: 'postgres', host: 'db.internal', port: 5433, user: 'reader', db: 'checkout' });
    expect(p(`psql 'host=db.internal port=5432 dbname=core user=reader sslmode=verify-full sslrootcert=~/ca.pem'`)).toEqual({
      type: 'postgres', host: 'db.internal', port: 5432, db: 'core', user: 'reader', tls: true, caPath: '~/ca.pem',
    });
    expect(p('psql \\\n  --host=db.internal \\\n  --username=reader core')).toEqual({ type: 'postgres', host: 'db.internal', user: 'reader', db: 'core' });
    expect(p('$ psql postgres://u:pw@h.internal/d')).toMatchObject({ host: 'h.internal', password: 'pw' });
  });

  it('mysql / redis-cli / mongosh / clickhouse commands', () => {
    expect(p('mysql -h my.internal -P 3307 -u reader -pfakepw shop')).toEqual({ type: 'mysql', host: 'my.internal', port: 3307, user: 'reader', password: 'fakepw', db: 'shop' });
    expect(p('mysql -h my.internal -u reader -p shop').password).toBeUndefined(); // bare -p prompts
    expect(p('redis-cli -h cache.internal -p 6380 --tls -a faketok -n 3 PING')).toEqual({ type: 'redis', host: 'cache.internal', port: 6380, tls: true, password: 'faketok', db: '3' });
    expect(p('mongosh "mongodb://mg.internal:27017/orders" --username app --password fakepw --authenticationDatabase admin')).toEqual({
      type: 'mongodb', host: 'mg.internal', port: 27017, db: 'orders', user: 'app', password: 'fakepw', authSource: 'admin',
    });
    expect(p('clickhouse-client --host ch.internal --port 9440 --secure --user ro --password fakepw --database events')).toEqual({
      type: 'clickhouse', host: 'ch.internal', port: 9440, tls: true, user: 'ro', password: 'fakepw', db: 'events',
    });
  });

  it('labelled lines from a doc or Slack message (any order, colons in the password)', () => {
    const r = parseCredentials(`DB details (sandbox)
      Host: core-db.sandbox.internal:5432
      DB name - checkout
      Username – readonly_user
      Password: fa:ke@pw
      SSH / bastion: ec2-user@bastion.internal`);
    expect(r.fields).toEqual({ host: 'core-db.sandbox.internal', port: 5432, db: 'checkout', user: 'readonly_user', password: 'fa:ke@pw', ssh_user: 'ec2-user', ssh_host: 'bastion.internal' });
    expect(r.found).toEqual(['host', 'port', 'database', 'user', 'password', 'SSH user', 'SSH tunnel']);
  });

  it('env files and libpq key=value lines', () => {
    expect(p(`export PGHOST=db.internal\nexport PGPORT=5432\nPGDATABASE=core\nPGUSER="reader"\nPGPASSWORD='fake pw'`)).toEqual({ host: 'db.internal', port: 5432, db: 'core', user: 'reader', password: 'fake pw' });
    expect(p('DATABASE_URL=postgres://u:pw@h.internal:5432/d')).toMatchObject({ type: 'postgres', host: 'h.internal', db: 'd' });
    expect(p('host=db.internal port=5432 dbname=core user=reader password=fakepw')).toEqual({ host: 'db.internal', port: 5432, db: 'core', user: 'reader', password: 'fakepw' });
  });

  it('AWS secret JSON (engine sets the type)', () => {
    expect(p('{"username":"reader","password":"fakepw","engine":"postgres","host":"x.rds.amazonaws.com","port":5432,"dbname":"core","dbInstanceIdentifier":"core-1"}')).toEqual({
      user: 'reader', password: 'fakepw', type: 'postgres', host: 'x.rds.amazonaws.com', port: 5432, db: 'core',
    });
  });

  it('ssh -L tunnel: the forwarded target is the host, localhost:LOCALPORT is ignored', () => {
    expect(p(`psql -h localhost -p 15432 -U reader core\nssh -N -L 15432:core-db.internal:5432 -p 2222 ec2-user@bastion.internal`)).toEqual({
      host: 'core-db.internal', port: 5432, sshPort: 2222, ssh_user: 'ec2-user', ssh_host: 'bastion.internal', type: 'postgres', user: 'reader', db: 'core',
    });
  });

  it('ignores comments and plain docs links; https only for Trino/ClickHouse', () => {
    expect(p('# password: saved to your Keychain\nsee https://confluence.internal/x for details')).toEqual({});
    expect(p('https://trino.internal:443/hive/default', 'trino')).toEqual({ tls: true, host: 'trino.internal', port: 443, catalog: 'hive', schema: 'default' });
    expect(p('trino --server https://trino.internal --user me --catalog hive')).toMatchObject({ type: 'trino', host: 'trino.internal', user: 'me', catalog: 'hive', tls: true });
  });

  it('sslmode=require is noted (the console verifies certificates)', () => {
    const r = parseCredentials('postgres://u:p@h.internal/d?sslmode=require');
    expect(r.fields.tls).toBe(true);
    expect(r.notes.join(' ')).toContain('certificate');
  });

  it('found never contains values; empty text finds nothing', () => {
    const r = parseCredentials('postgres://u:supersecretfake@h.internal/d');
    expect(JSON.stringify(r.found) + r.notes.join('')).not.toContain('supersecretfake');
    expect(parseCredentials('   ')).toEqual({ fields: {}, found: [], notes: [] });
  });

  it('key names and shell words', () => {
    expect(['DB_HOST', 'POSTGRES_PASSWORD', 'Database name', 'PGUSER', 'MYSQL_PWD', 'RDS endpoint', 'db', 'Name'].map(keyFor))
      .toEqual(['host', 'password', 'db', 'user', 'password', 'host', 'db', null]);
    expect(shellWords(`a "b c" 'd e' f\\ g`)).toEqual(['a', 'b c', 'd e', 'f g']);
  });
});
