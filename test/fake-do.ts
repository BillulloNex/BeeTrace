import { DatabaseSync } from "node:sqlite";

/** Runs the real ProjectStore on Node's SQLite: a stand-in for the Durable Object runtime. */
export function fakeState() {
  const db = new DatabaseSync(":memory:");
  const cursor = (rows: Record<string, unknown>[]) => ({
    toArray: () => rows,
    one: () => rows[0],
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  });
  const sql = {
    databaseSize: 0,
    exec(query: string, ...binds: unknown[]) {
      if (binds.length > 100) throw new Error("too many SQL variables"); // the Durable Object limit
      if (binds.length === 0 && /;\s*\S/.test(query.trim().replace(/;\s*$/, ""))) {
        db.exec(query);
        return cursor([]);
      }
      const stmt = db.prepare(query);
      const args = binds.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)) as never[];
      if (/^\s*(SELECT|WITH)/i.test(query)) return cursor(stmt.all(...args) as Record<string, unknown>[]);
      stmt.run(...args);
      return cursor([]);
    },
  };
  const alarm: { at: number | null } = { at: null };
  return {
    alarm,
    sql,
    storage: {
      sql,
      transactionSync: <T>(fn: () => T) => {
        db.exec("BEGIN");
        try {
          const r = fn();
          db.exec("COMMIT");
          return r;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
      getAlarm: async () => alarm.at,
      setAlarm: async (t: number) => {
        alarm.at = t;
      },
    },
    blockConcurrencyWhile: (fn: () => unknown) => fn(),
  };
}

/** An R2 bucket in memory. `files` can be changed to lose or damage objects. */
export function fakeBucket() {
  const files = new Map<string, Uint8Array>();
  const hooks: { beforeGet?: (key: string) => unknown } = {};
  return {
    files,
    hooks,
    put: async (key: string, value: ArrayBuffer | string) =>
      void files.set(key, typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value)),
    get: async (key: string, options?: { range?: { offset: number; length: number } }) => {
      await hooks.beforeGet?.(key);
      const all = files.get(key);
      const range = options?.range;
      const v = range ? all?.slice(range.offset, range.offset + range.length) : all;
      return v ? { arrayBuffer: async () => v.slice().buffer, body: new Blob([v]).stream() } : null;
    },
  };
}
