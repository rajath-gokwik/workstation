// The equivalent CLI command for a source — never with the password. Pure (no node imports): the UI imports it for
// the add-form preview. For saved sources the password comes from the Keychain at run time via `security`.
import { DEFAULT_PORT, defaultTls, type SourceInput } from './types.ts';

export const shq = (s: string) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** `account` = the source's Keychain account (saved sources only). */
export function cliCommand(f: SourceInput, account: string | null = null): string {
  const ph = (v: string | null | undefined, p: string) => (v && v.trim() ? v.trim() : p);
  const port = f.port ?? DEFAULT_PORT[f.type];
  const tls = f.options.tls ?? defaultTls(f.type, f.env);
  const insecure = tls && !!f.options.trustSelfSigned && f.env !== 'prod';
  const ca = tls && !insecure && f.options.caPath ? f.options.caPath : null;
  const pw = account ? `"$(security find-generic-password -s oncall-console -a ${account} -w)"` : null;
  const lines: string[] = [];
  let host = ph(f.host, '<host>');
  let p: number | string = port ?? '<port>';
  if (f.ssh_host && f.type !== 'sqlite') {
    const local = 15000 + ((port ?? 0) % 1000);
    const sshUser = f.ssh_user ? `${f.ssh_user}@` : '';
    const sshPort = f.options.sshPort ? ` -p ${f.options.sshPort}` : '';
    lines.push(`ssh -N -L ${local}:${host}:${p}${sshPort} -o ExitOnForwardFailure=yes ${sshUser}${f.ssh_host} &`);
    host = '127.0.0.1';
    p = local;
  }
  const user = ph(f.user, '<user>');
  const db = ph(f.db, '<db>');
  switch (f.type) {
    case 'postgres':
      lines.push(`${pw ? `PGPASSWORD=${pw} ` : ''}psql ${shq(`host=${host} port=${p} dbname=${db} user=${user} sslmode=${!tls ? 'disable' : insecure ? 'require' : `verify-full sslrootcert=${ca ?? 'system'}`}`)}`);
      break;
    case 'mysql':
      lines.push(`${pw ? `MYSQL_PWD=${pw} ` : ''}mysql -h ${shq(host)} -P ${p} -u ${shq(user)}${!tls ? '' : insecure ? ' --ssl-mode=REQUIRED' : ` --ssl-mode=VERIFY_IDENTITY${ca ? ` --ssl-ca=${shq(ca)}` : ''}`} ${shq(db)}`);
      break;
    case 'redis':
      lines.push(`${pw ? `REDISCLI_AUTH=${pw} ` : ''}redis-cli -h ${shq(host)} -p ${p}${tls ? ` --tls${insecure ? ' --insecure' : ca ? ` --cacert ${shq(ca)}` : ''}` : ''}${f.user ? ` --user ${shq(f.user)}` : ''}${f.db ? ` -n ${shq(f.db)}` : ''}`);
      break;
    case 'clickhouse':
      lines.push(`${pw ? `CLICKHOUSE_PASSWORD=${pw} ` : ''}clickhouse-client --host ${shq(host)} --port ${p}${tls ? ' --secure' : ''} --user ${shq(user)} --database ${shq(db)}`);
      break;
    case 'mongodb': {
      const auth = f.options.authSource ? `?authSource=${f.options.authSource}` : '';
      const scheme = f.options.srv ? 'mongodb+srv' : 'mongodb';
      const hp = f.options.srv ? host : `${host}:${p}`;
      lines.push(`mongosh ${shq(`${scheme}://${hp}/${db}${auth}`)}${tls ? ` --tls${insecure ? ' --tlsAllowInvalidCertificates' : ca ? ` --tlsCAFile ${shq(ca)}` : ''}` : ''} --username ${shq(user)}${pw ? ` --password ${pw}` : ''}`);
      break;
    }
    case 'trino':
      lines.push(`${pw ? `TRINO_PASSWORD=${pw} ` : ''}trino --server ${shq(`${tls ? 'https' : 'http'}://${host}:${p}`)} --user ${shq(user)}${f.options.catalog ? ` --catalog ${shq(f.options.catalog)}` : ''}${f.options.schema ? ` --schema ${shq(f.options.schema)}` : ''}${insecure ? ' --insecure' : ''}${pw ? ' --password' : ''}`);
      break;
    case 'sqlite':
      lines.push(`sqlite3${f.env === 'prod' ? ' -readonly' : ''} ${shq(ph(f.db, '<path/to/file.db>'))}`);
      break;
  }
  if (!pw && f.type !== 'sqlite') lines.push('# password: saved to your Keychain; read from it at run time');
  return lines.join('\n');
}
