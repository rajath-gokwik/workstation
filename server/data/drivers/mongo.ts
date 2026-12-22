// MongoDB: queries are one JSON object (Extended JSON for ObjectId/dates): {collection, op, filter, projection, sort,
// limit, pipeline}. Reads are find / aggregate (no $out/$merge — the guard checks) / countDocuments, each with maxTimeMS
// and a limit of rowCap+1. Writes exist only for sandbox/local and only after a confirm.
import { BSON, MongoClient, type Document } from 'mongodb';
import { parseMongo } from '../guard.ts';
import { cellValue, type ConnParams, type Driver, type RawResult, type RunOpts } from './index.ts';
import { tlsSettings } from '../tls.ts';

const { EJSON } = BSON;

function toRows(docs: Document[], cap: number): RawResult {
  const cols: string[] = [];
  const seen = new Set<string>();
  const plain = docs.slice(0, cap).map((d) => EJSON.serialize(d, { relaxed: true }) as Record<string, unknown>);
  for (const d of plain) for (const k of Object.keys(d)) if (!seen.has(k)) { seen.add(k); cols.push(k); }
  return {
    columns: cols,
    rows: plain.map((d) => cols.map((c) => (d[c] !== null && typeof d[c] === 'object' ? JSON.stringify(d[c]) : cellValue(d[c])))),
    truncated: docs.length > cap,
  };
}

export async function connect(p: ConnParams): Promise<Driver> {
  const t = tlsSettings(p.env, p.options);
  const uri = p.options.srv ? `mongodb+srv://${p.host}` : `mongodb://${p.host}:${p.port}`;
  const client = new MongoClient(uri, {
    auth: p.user ? { username: p.user, password: p.password ?? undefined } : undefined,
    authSource: p.options.authSource || undefined, tls: t.enabled,
    ...(t.enabled ? (t.ca ? { ca: t.ca } : { tlsAllowInvalidCertificates: true }) : {}),
    serverSelectionTimeoutMS: Math.min(p.timeoutMs, 15_000), connectTimeoutMS: Math.min(p.timeoutMs, 15_000),
    appName: 'workstation', directConnection: p.options.srv ? undefined : true, retryWrites: false,
  });
  await client.connect();
  const db = client.db(p.db || undefined);

  return {
    async ping() {
      const info = await db.admin().command({ buildInfo: 1 }).catch(() => null);
      return info?.version ? `MongoDB ${info.version}` : null;
    },
    async tables() {
      const cols = await db.listCollections({}, { nameOnly: true }).toArray();
      const names = cols.map((c) => c.name).filter((n) => !n.startsWith('system.')).sort().slice(0, 500);
      const counts = await Promise.all(names.slice(0, 60).map((n) => db.collection(n).estimatedDocumentCount({ maxTimeMS: 3000 }).catch(() => null)));
      return names.map((name, i) => ({ name, rows: i < counts.length ? counts[i] : null }));
    },
    async columns(name) {
      const sample = await db.collection(name).find({}, { limit: 20, maxTimeMS: 5000 }).toArray();
      const types = new Map<string, Set<string>>();
      for (const d of sample) for (const [k, v] of Object.entries(d)) {
        const t = v === null ? 'null' : Array.isArray(v) ? 'array' : (v as { _bsontype?: string })?._bsontype ?? (v instanceof Date ? 'date' : typeof v);
        if (!types.has(k)) types.set(k, new Set());
        types.get(k)!.add(t);
      }
      return [...types.entries()].map(([k, t]) => ({ name: k, type: [...t].join(' | ') }));
    },
    async run(statement: string, o: RunOpts): Promise<RawResult> {
      const { q, error } = parseMongo(statement);
      if (error || !q) throw new Error(error ?? 'Bad query.');
      const ej = <T>(v: T): T => (v === undefined ? v : (EJSON.deserialize(v as Document, { relaxed: true }) as T));
      const coll = db.collection(q.collection);
      const maxTimeMS = o.timeoutMs;
      const cap = o.rowCap;
      switch (q.op) {
        case 'find': {
          const limit = Math.min(q.limit && q.limit > 0 ? q.limit : cap + 1, cap + 1);
          const docs = await coll.find(ej(q.filter ?? {}), { projection: ej(q.projection), sort: q.sort as never, limit, maxTimeMS }).toArray();
          return toRows(docs, cap);
        }
        case 'aggregate': {
          const pipeline = [...(ej(q.pipeline ?? []) as Document[]), { $limit: cap + 1 }];
          const docs = await coll.aggregate(pipeline, { maxTimeMS, allowDiskUse: false }).toArray();
          return toRows(docs, cap);
        }
        case 'countDocuments': {
          const n = await coll.countDocuments(ej(q.filter ?? {}), { maxTimeMS });
          return { columns: ['count'], rows: [[n]], truncated: false };
        }
      }
      if (o.readOnly) throw new Error(`${q.op} is not a read.`);
      const opts = { maxTimeMS } as Record<string, unknown>;
      let affected: number | null = null;
      switch (q.op) {
        case 'insertOne': affected = (await coll.insertOne(ej(q.document ?? {}))).acknowledged ? 1 : 0; break;
        case 'insertMany': affected = (await coll.insertMany(ej(q.documents ?? []))).insertedCount; break;
        case 'updateOne': affected = (await coll.updateOne(ej(q.filter ?? {}), ej(q.update) as Document, opts)).modifiedCount; break;
        case 'updateMany': affected = (await coll.updateMany(ej(q.filter ?? {}), ej(q.update) as Document, opts)).modifiedCount; break;
        case 'replaceOne': affected = (await coll.replaceOne(ej(q.filter ?? {}), ej(q.replacement ?? {}), opts)).modifiedCount; break;
        case 'deleteOne': affected = (await coll.deleteOne(ej(q.filter ?? {}), opts)).deletedCount; break;
        case 'deleteMany': affected = (await coll.deleteMany(ej(q.filter ?? {}), opts)).deletedCount; break;
      }
      return { columns: ['affected'], rows: [[affected]], truncated: false, affected };
    },
    async close() { await client.close().catch(() => {}); },
  };
}
