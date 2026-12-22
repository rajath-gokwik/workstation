// "Paste credentials" on the add-source form: turn whatever Rajath pastes (a URL, a psql/mysql/redis-cli/mongosh
// command, libpq `key=value`, env vars, labelled lines from a doc, an AWS secret JSON, an `ssh -L` tunnel line) into
// form fields. Pure and deterministic (no node imports): it runs in the browser, so the password never goes anywhere
// but the form, and from there only to the Keychain on save. Claude never sees the pasted text.
import type { SourceType } from './types.ts';

export interface PastedFields {
  type?: SourceType;
  host?: string; port?: number; db?: string; user?: string; password?: string;
  ssh_host?: string; ssh_user?: string; sshPort?: number;
  tls?: boolean; caPath?: string; srv?: boolean; authSource?: string; catalog?: string; schema?: string;
}

export interface PasteResult {
  fields: PastedFields;
  /** Human labels of what was found, e.g. ['host', 'port', 'password'] — never the values. */
  found: string[];
  /** Things worth a look before saving (extra hosts dropped, `sslmode=require` etc.). */
  notes: string[];
}

const SCHEME_TYPE: Record<string, SourceType> = {
  postgres: 'postgres', postgresql: 'postgres', pg: 'postgres', mysql: 'mysql', mariadb: 'mysql', redis: 'redis', rediss: 'redis',
  mongodb: 'mongodb', 'mongodb+srv': 'mongodb', clickhouse: 'clickhouse', ch: 'clickhouse', trino: 'trino', presto: 'trino', sqlite: 'sqlite',
};
const COMMAND_TYPE: Record<string, SourceType> = {
  psql: 'postgres', pg_dump: 'postgres', mysql: 'mysql', mariadb: 'mysql', 'redis-cli': 'redis', mongosh: 'mongodb', mongo: 'mongodb',
  'clickhouse-client': 'clickhouse', clickhouse: 'clickhouse', trino: 'trino', sqlite3: 'sqlite',
};
const ENGINE_TYPE: Record<string, SourceType> = { ...SCHEME_TYPE, aurora: 'mysql', 'aurora-mysql': 'mysql', 'aurora-postgresql': 'postgres', mongo: 'mongodb' };

type Key = keyof PastedFields | 'url' | 'sslmode' | 'engine' | 'hostport';
// Normalised key (lowercase, letters/digits only) → field.
const KEYS: Record<string, Key> = {
  host: 'host', hostname: 'host', server: 'host', endpoint: 'host', address: 'host', hostendpoint: 'host', writerendpoint: 'host', ip: 'host', addr: 'host',
  port: 'port',
  db: 'db', dbname: 'db', database: 'db', databasename: 'db', initialdb: 'db', defaultdb: 'db', dbnumber: 'db',
  user: 'user', username: 'user', usr: 'user', login: 'user', uid: 'user', userid: 'user', userame: 'user',
  password: 'password', pass: 'password', pwd: 'password', passwd: 'password', passphrase: 'password', auth: 'password', token: 'password', secret: 'password', authtoken: 'password', pw: 'password', cliauth: 'password',
  url: 'url', uri: 'url', dsn: 'url', connectionstring: 'url', connstring: 'url', connection: 'url', jdbc: 'url', jdbcurl: 'url',
  sslmode: 'sslmode', ssl: 'sslmode', tls: 'sslmode', secure: 'sslmode', sslrootcert: 'caPath', sslca: 'caPath', cafile: 'caPath', tlscafile: 'caPath', ca: 'caPath',
  bastion: 'ssh_host', bastionhost: 'ssh_host', jumphost: 'ssh_host', jumpbox: 'ssh_host', sshhost: 'ssh_host', tunnel: 'ssh_host', tunnelhost: 'ssh_host', ssh: 'ssh_host', proxyjump: 'ssh_host',
  sshuser: 'ssh_user', bastionuser: 'ssh_user', tunneluser: 'ssh_user', sshport: 'sshPort', bastionport: 'sshPort',
  engine: 'engine', type: 'engine', dialect: 'engine', driver: 'engine',
  authsource: 'authSource', authdb: 'authSource', authdatabase: 'authSource', authenticationdatabase: 'authSource',
  catalog: 'catalog', schema: 'schema',
};
const PREFIXES = ['postgresql', 'postgres', 'pg', 'mysql', 'mariadb', 'redis', 'mongodb', 'mongo', 'clickhouse', 'ch', 'trino', 'rds', 'aws', 'database', 'db', 'sql', 'read', 'readonly', 'ro', 'prod', 'sandbox', 'staging', 'master', 'admin', 'app'];

/** `DB_HOST` → host, `POSTGRES_PASSWORD` → password, `Database name` → db, `PGUSER` → user. */
export function keyFor(raw: string): Key | null {
  let k = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (let i = 0; i < 3 && k; i++) {
    if (KEYS[k]) return KEYS[k];
    const p = PREFIXES.find((x) => k.startsWith(x) && k.length > x.length);
    if (!p) break;
    k = k.slice(p.length);
  }
  if (KEYS[k]) return KEYS[k];
  // "SSH / bastion", "jump server", "tunnel via": the bastion, its user or its port
  if (/bastion|jump|tunnel|^ssh/.test(k)) return /user|login/.test(k) ? 'ssh_user' : /port/.test(k) ? 'sshPort' : 'ssh_host';
  return null;
}

const unquote = (v: string) => v.trim().replace(/[,;]$/, '').replace(/^(['"`])(.*)\1$/s, '$2').trim();
/** Passwords keep every character (a trailing , or ; can be part of them); only matching outer quotes go. */
const unquoteSecret = (v: string) => v.trim().replace(/^(['"`])(.*)\1$/s, '$2');
const isLocal = (h: string) => /^(localhost|127\.0\.0\.1|::1|0\.0\.0\.0)$/i.test(h);

/** Shell-ish split: quotes, backslash escapes, `\`-newline continuations. */
export function shellWords(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: '"' | "'" | null = null;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < line.length) cur += line[++i];
      else cur += c;
    } else if (c === '"' || c === "'") { q = c; has = true; }
    else if (c === '\\' && i + 1 < line.length) { const n = line[++i]; if (n !== '\n') cur += n; has = true; }
    else if (/\s/.test(c)) { if (has || cur) out.push(cur); cur = ''; has = false; }
    else { cur += c; has = true; }
  }
  if (has || cur) out.push(cur);
  return out;
}

class Collector {
  f: PastedFields = {};
  notes: string[] = [];
  tunnelled = false;
  constructor(readonly selected?: SourceType) {}
  set<K extends keyof PastedFields>(k: K, v: PastedFields[K] | undefined | null | '') {
    if (v === undefined || v === null || v === '' || (typeof v === 'number' && !Number.isFinite(v))) return;
    if (k === 'host' && this.tunnelled && isLocal(String(v))) return; // the -L target is the real host
    if (this.f[k] === undefined) this.f[k] = v;
  }
  hostPort(v: string) {
    const m = /^\[?([^\]\s]+?)\]?(?::(\d{1,5}))?$/.exec(v.trim());
    if (!m) return this.set('host', v.trim());
    this.set('host', m[1]);
    if (m[2]) this.set('port', Number(m[2]));
  }
  sslmode(v: string) {
    const s = v.toLowerCase();
    if (/^(disable|false|off|0|no)$/.test(s)) this.set('tls', false);
    else if (/^(require|prefer|allow|true|on|1|yes|required|verify-ca|verify-full|verify_identity|verify_ca|preferred)$/.test(s)) {
      this.set('tls', true);
      if (/^(require|prefer|allow|required|preferred)$/.test(s) && !this.notes.some((n) => n.startsWith('sslmode')))
        this.notes.push(`sslmode=${s} skips the certificate check; the console verifies it. If the test fails with a certificate error, set a CA file or (sandbox only) trust self-signed.`);
    }
  }
  engine(v: string) {
    const t = ENGINE_TYPE[v.toLowerCase().replace(/^jdbc:/, '')];
    if (t) this.set('type', t);
  }
  pair(key: string, raw: string) {
    const k = keyFor(key);
    const v = k === 'password' ? unquoteSecret(raw) : unquote(raw);
    if (!k || !v) return;
    switch (k) {
      case 'url': return this.url(v);
      case 'sslmode': return this.sslmode(v);
      case 'engine': return this.engine(v);
      case 'host': return /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? this.url(v) : this.hostPort(v);
      case 'port': case 'sshPort': return this.set(k, Number(v.replace(/\D/g, '')) || undefined);
      case 'tls': case 'srv': return this.set(k, /^(true|on|1|yes)$/i.test(v));
      case 'ssh_host': {
        const m = /^(?:([^@\s]+)@)?([^:\s]+)(?::(\d+))?$/.exec(v);
        if (!m) return;
        this.set('ssh_user', m[1]); this.set('ssh_host', m[2]); this.set('sshPort', m[3] ? Number(m[3]) : undefined);
        return;
      }
      case 'hostport': return this.hostPort(v);
      default: return this.set(k, v);
    }
  }
  /** scheme://user:pass@host:port/db?query (also jdbc:…, multi-host Mongo, http(s) for Trino/ClickHouse). */
  url(raw: string) {
    // user:pass@ first: a hand-written (not %-encoded) password may hold / ? # or @, so split at the last @ that is
    // followed by a host list and then the path/query or the end.
    const head = /^((?:jdbc:)?[a-z][a-z0-9+.-]*:\/\/)(.*)$/is.exec(raw.trim());
    if (!head) return;
    let rest = head[2];
    let userinfo: string | null = null;
    for (let i = rest.lastIndexOf('@'); i > 0; i = rest.lastIndexOf('@', i - 1)) {
      if (/^[A-Za-z0-9._\-[\]:,]+(?:[/?#\s]|$)/.test(rest.slice(i + 1))) { userinfo = rest.slice(0, i); rest = rest.slice(i + 1); break; }
    }
    const m = /^(?:jdbc:)?([a-z][a-z0-9+.-]*):\/\/([^/?#\s]*)([^?#\s]*)(?:\?([^#\s]*))?/i.exec(head[1] + (userinfo !== null ? `${userinfo.replace(/[@/?#\s]/g, 'x')}@` : '') + rest);
    if (!m) return;
    const scheme = m[1].toLowerCase();
    const web = scheme === 'http' || scheme === 'https';
    if (SCHEME_TYPE[scheme]) this.set('type', SCHEME_TYPE[scheme]);
    const t = SCHEME_TYPE[scheme] ?? (web ? this.f.type ?? this.selected : undefined);
    if (scheme === 'mongodb+srv') this.set('srv', true);
    if (scheme === 'rediss' || scheme === 'https') this.set('tls', true);
    let hosts = m[2];
    const at = hosts.lastIndexOf('@');
    if (at >= 0 && userinfo !== null) {
      hosts = hosts.slice(at + 1);
      const auth = userinfo;
      const c = auth.indexOf(':');
      const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
      this.set('user', dec(c >= 0 ? auth.slice(0, c) : auth));
      if (c >= 0) this.set('password', dec(auth.slice(c + 1)));
    }
    const list = hosts.split(',').filter(Boolean);
    if (list.length > 1) this.notes.push(`The URL lists ${list.length} hosts; using the first (${list[0].replace(/:\d+$/, '')}).`);
    if (list[0]) this.hostPort(list[0]);
    if (t === 'sqlite') this.set('db', decodeURIComponent(m[3]).replace(/^\/(?=\/|~)/, ''));
    else {
      const path = decodeURIComponent(m[3].replace(/^\//, ''));
      if (t === 'trino') {
        const [catalog, schema] = path.split('/');
        this.set('catalog', catalog); this.set('schema', schema);
      } else if (path) this.set('db', path.split('/')[0]);
    }
    for (const kv of (m[4] ?? '').split('&')) {
      const i = kv.indexOf('=');
      if (i <= 0) continue;
      let v = kv.slice(i + 1);
      try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch { /* keep raw */ }
      this.pair(kv.slice(0, i), v);
    }
  }
}

const FLAG: Record<string, Record<string, Key>> = {
  postgres: { '-h': 'host', '--host': 'host', '-p': 'port', '--port': 'port', '-U': 'user', '--username': 'user', '-d': 'db', '--dbname': 'db' },
  mysql: { '-h': 'host', '--host': 'host', '-P': 'port', '--port': 'port', '-u': 'user', '--user': 'user', '-D': 'db', '--database': 'db', '--password': 'password', '-p': 'password', '--ssl-ca': 'caPath' },
  redis: { '-h': 'host', '-p': 'port', '-a': 'password', '--pass': 'password', '--user': 'user', '-n': 'db', '--cacert': 'caPath', '-u': 'url' },
  mongodb: { '--host': 'host', '--port': 'port', '-u': 'user', '--username': 'user', '-p': 'password', '--password': 'password', '--authenticationDatabase': 'authSource', '--tlsCAFile': 'caPath' },
  clickhouse: { '-h': 'host', '--host': 'host', '--port': 'port', '-u': 'user', '--user': 'user', '--password': 'password', '-d': 'db', '--database': 'db' },
  trino: { '--server': 'url', '--user': 'user', '--catalog': 'catalog', '--schema': 'schema' },
  sqlite: {},
};
const BOOL_FLAGS = new Set(['--tls', '--secure', '--ssl', '-N', '-f', '-q', '-t', '-A', '-X', '-w', '-W', '--insecure', '--no-password', '--password-prompt', '-readonly', '-n']);

function command(c: Collector, words: string[]): boolean {
  let i = 0;
  // leading env assignments: PGPASSWORD=… MYSQL_PWD=… psql …
  for (; i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]); i++) {
    const e = words[i].indexOf('=');
    const name = words[i].slice(0, e);
    const v = words[i].slice(e + 1);
    if (/^(MYSQL_PWD|REDISCLI_AUTH|CLICKHOUSE_PASSWORD|TRINO_PASSWORD|PGPASSWORD)$/.test(name)) c.set('password', v);
    else c.pair(name, v);
  }
  const cmd = words[i]?.split('/').pop();
  if (cmd === 'ssh') { ssh(c, words.slice(i + 1)); return true; }
  const t = cmd ? COMMAND_TYPE[cmd] : undefined;
  if (!t) return i > 0; // env-only line counts as handled
  c.set('type', t);
  const flags = FLAG[t];
  for (i++; i < words.length; i++) {
    const w = words[i];
    if (w === '--tls' || w === '--secure' || w === '--ssl') { c.set('tls', true); continue; }
    const eq = w.startsWith('--') ? w.indexOf('=') : -1;
    const name = eq > 0 ? w.slice(0, eq) : w;
    if (t === 'mysql' && /^-p.+/.test(w)) { c.set('password', w.slice(2)); continue; } // mysql -pSECRET
    if (t === 'mysql' && /^--ssl-mode$/.test(name)) { c.sslmode(eq > 0 ? w.slice(eq + 1) : words[++i] ?? ''); continue; }
    const key = flags[name] ?? (/^-[a-zA-Z]$/.test(name) ? undefined : flags[name.replace(/^(-[a-zA-Z])(.+)$/, '$1')]);
    if (key) {
      // -hHOST / -p5432 glued forms
      const glued = eq < 0 && /^-[a-zA-Z].+/.test(w) && !w.startsWith('--') ? w.slice(2) : null;
      const v = eq > 0 ? w.slice(eq + 1) : glued ?? (t === 'mysql' && key === 'password' ? null : words[++i]);
      if (v == null) continue; // bare mysql -p: prompts, no password here
      if (key === 'url') c.url(/^[a-z]+:\/\//i.test(v) ? v : `${t}://${v}`);
      else c.pair(key === 'hostport' ? 'host' : key, v);
      continue;
    }
    if (w.startsWith('-')) { if (!BOOL_FLAGS.has(name) && eq < 0 && words[i + 1] && !words[i + 1].startsWith('-') && !/[=/:]/.test(words[i + 1])) i++; continue; }
    // positionals: a URL, a libpq conninfo string, or the database / file
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) c.url(w);
    else if (/\w+=/.test(w) && t === 'postgres') conninfo(c, w);
    else if (t === 'postgres' || t === 'mysql' || t === 'sqlite') c.set('db', w);
  }
  return true;
}

/** `ssh -N -L 15432:db.internal:5432 [-p 2222] user@bastion` → tunnel through bastion to db.internal:5432. */
function ssh(c: Collector, words: string[]) {
  let target: string | null = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '-L' || w.startsWith('-L')) {
      const spec = w === '-L' ? words[++i] : w.slice(2);
      const parts = (spec ?? '').split(':');
      if (parts.length >= 3) {
        const [h, p] = parts.slice(-2);
        c.tunnelled = true;
        c.f.host = undefined; c.f.port = undefined; // a localhost host/port seen earlier was the tunnel's local end
        c.set('host', h); c.set('port', Number(p));
      }
    } else if (w === '-p') c.set('sshPort', Number(words[++i]));
    else if (w === '-l') c.set('ssh_user', words[++i]);
    else if (w === '-i' || w === '-o' || w === '-J' || w === '-F') i++;
    else if (!w.startsWith('-') && !target) target = w;
  }
  if (target) {
    const m = /^(?:([^@]+)@)?(.+)$/.exec(target)!;
    c.set('ssh_user', m[1]); c.set('ssh_host', m[2]);
  }
}

/** libpq: `host=… port=… dbname=… user=… password=… sslmode=…` (values may be quoted). */
function conninfo(c: Collector, s: string): boolean {
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*('(?:\\.|[^'])*'|"(?:\\.|[^"])*"|[^\s]+)/g;
  let n = 0;
  for (const m of s.matchAll(re)) { c.pair(m[1], m[2]); n++; }
  return n > 0;
}

function json(c: Collector, text: string): boolean {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return false;
  let obj: unknown;
  try { obj = JSON.parse(text.slice(start, end + 1)); } catch { return false; }
  const walk = (o: unknown, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 3) return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (v && typeof v === 'object') walk(v, depth + 1);
      else if (v !== null && v !== undefined && v !== '') c.pair(k, String(v));
    }
  };
  walk(obj, 0);
  return true;
}

/** Parse pasted credentials. `type` is what the form has selected; a clear signal in the text (URL scheme, command,
 *  `engine`) overrides it and is reported in `fields.type`. */
export function parseCredentials(text: string, selected?: SourceType): PasteResult {
  const c = new Collector(selected);
  // http(s) links are usually docs/Confluence; take them only for Trino/ClickHouse (or with credentials in them)
  const webOk = (u: string) => !/^https?:/i.test(u) || u.includes('@') || ['trino', 'clickhouse'].includes(c.f.type ?? selected ?? '');
  const src = text.replace(/\r\n?/g, '\n').replace(/\\\n/g, ' ').trim();
  if (src) {
    // An ssh -L line first, so host/port seen elsewhere as localhost:LOCALPORT don't win.
    for (const line of src.split('\n')) if (/(^|\s)ssh\s/.test(line)) command(c, shellWords(line.replace(/^\s*\$\s*/, '')));
    const isJson = /^\s*[{[]/.test(src) && json(c, src);
    if (!isJson) {
      for (const rawLine of src.split('\n')) {
        if (/^\s*(#|\/\/)/.test(rawLine)) continue; // comments (e.g. the form's own "# password: …" line)
        const line = rawLine.replace(/^\s*(?:[$>]\s+|export\s+|[-*•]\s+|\d+[.)]\s+)/, '').trim();
        if (!line || /(^|\s)ssh\s/.test(line)) continue;
        // a line that starts with a URL (before key: value, so `mongodb://…` isn't read as a "mongodb" key)
        const lead = /^(?:jdbc:)?[a-z][a-z0-9+.-]*:\/\/\S+/i.exec(line);
        if (lead && webOk(lead[0])) { c.url(lead[0]); continue; }
        const words = shellWords(line);
        if (words.length && command(c, words)) continue;
        // a bare URL somewhere in the line (also "DATABASE_URL=postgres://…" handled by pair → url)
        const kv = /^([A-Za-z][A-Za-z0-9 _.\-/()]{0,40}?)\s*(?::|=|=>|→|\t)\s*(.+)$/.exec(line) ?? /^([A-Za-z][A-Za-z0-9 _./()]{0,40}?)\s+[-–—]\s+(.+)$/.exec(line);
        if (kv && keyFor(kv[1].replace(/\(.*?\)/g, ''))) {
          // `host=a port=b dbname=c` on one line is libpq, not one key with a long value
          if (/^\S+\s*=/.test(line) && (line.match(/\w+\s*=/g) ?? []).length > 1 && !/:\/\//.test(line)) conninfo(c, line);
          else c.pair(kv[1].replace(/\(.*?\)/g, ''), kv[2]);
          continue;
        }
        const url = /(?:jdbc:)?[a-z][a-z0-9+.-]*:\/\/\S+/i.exec(line);
        if (url && webOk(url[0])) { c.url(url[0]); continue; }
        if (/\w+\s*=/.test(line)) conninfo(c, line);
      }
    }
  }
  const f = c.f;
  for (const k of Object.keys(f) as (keyof PastedFields)[]) if (f[k] === undefined) delete f[k];
  const LABEL: Partial<Record<keyof PastedFields, string>> = {
    type: 'type', host: 'host', port: 'port', db: f.type === 'sqlite' ? 'file' : 'database', user: 'user', password: 'password',
    ssh_host: 'SSH tunnel', ssh_user: 'SSH user', sshPort: 'SSH port', tls: 'TLS', caPath: 'CA file', srv: 'SRV', authSource: 'auth database', catalog: 'catalog', schema: 'schema',
  };
  const found = (Object.keys(f) as (keyof PastedFields)[]).map((k) => LABEL[k] ?? k);
  return { fields: f, found, notes: c.notes };
}
