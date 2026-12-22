// Bun's synchronous subset used by Q站 and drizzle-orm/bun-sqlite.
// Each Database belongs to one Durable Object. Never keep a connection in module scope.
type Scalar = null | string | number | ArrayBuffer;
type Row = Record<string, Scalar>;
interface Storage {
  sql: {
    exec(
      statement: string,
      ...bindings: Scalar[]
    ): Iterable<Row> & {
      raw(): Iterable<Scalar[]>;
      toArray(): Row[];
    };
  };
  transactionSync<T>(callback: () => T): T;
}

function bind(value: unknown): Scalar {
  if (value === null || typeof value === "string" || typeof value === "number" || value instanceof ArrayBuffer)
    return value;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "bigint" && Number.isSafeInteger(Number(value))) return Number(value);
  if (ArrayBuffer.isView(value)) {
    const copy = new ArrayBuffer(value.byteLength);
    new Uint8Array(copy).set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return copy;
  }
  throw new TypeError("Unsupported SQLite binding: " + typeof value);
}

function unpack(value: Scalar) {
  return value instanceof ArrayBuffer ? new Uint8Array(value) : value;
}

function record(row: Row): Record<string, ReturnType<typeof unpack>> {
  const result = row as Record<string, Scalar | Uint8Array>;
  for (const key of Object.keys(row)) {
    const value = row[key];
    if (value instanceof ArrayBuffer) result[key] = new Uint8Array(value);
  }
  return result as Record<string, ReturnType<typeof unpack>>;
}

export class Database {
  private depth = 0;
  private closed = false;
  constructor(private readonly storage: Storage) {
    if (!storage?.sql || typeof storage.transactionSync !== "function")
      throw new TypeError("Expected SQLite Durable Object storage, not a file path");
  }
  get inTransaction() {
    return this.depth !== 0;
  }
  close() {
    this.closed = true;
  }

  prepare(sql: string) {
    let finalized = false;
    const cursor = (args: unknown[]) => {
      if (finalized || this.closed) throw new Error("SQLite statement is closed");
      const params = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
      return this.storage.sql.exec(sql, ...params.map(bind));
    };
    return {
      all: (...args: unknown[]) => cursor(args).toArray().map(record),
      get: (...args: unknown[]) => {
        for (const row of cursor(args)) return record(row);
        return null;
      },
      // Drizzle consumes positional columns, including duplicate names in JOINs.
      values: (...args: unknown[]) => Array.from(cursor(args).raw(), (row) => row.map(unpack)),
      run: (...args: unknown[]) => {
        // Finish RETURNING before reading SQLite's per-connection write counters.
        for (const _ of cursor(args)) {
          /* drain */
        }
        const [result] = this.storage.sql
          .exec("SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid")
          .toArray();
        return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
      },
      finalize: () => {
        finalized = true;
      },
    };
  }

  query(sql: string) {
    return this.prepare(sql);
  }
  run(sql: string, ...params: unknown[]) {
    return this.prepare(sql).run(...params);
  }
  exec(sql: string, ...params: unknown[]) {
    return this.run(sql, ...params);
  }

  transaction<A extends unknown[], R>(fn: (...args: A) => R) {
    // workerd handles nested transactionSync calls as savepoints. Direct SQL
    // BEGIN / SAVEPOINT is forbidden. Never commit a partially awaited callback.
    const execute = (...args: A): R => {
      if (this.closed) throw new Error("SQLite database is closed");
      if (fn.constructor.name === "AsyncFunction") throw new TypeError("SQLite transactions must be synchronous");
      return this.storage.transactionSync(() => {
        this.depth++;
        try {
          const result = fn(...args);
          if (typeof (result as { then?: unknown } | null)?.then === "function")
            throw new TypeError("SQLite transactions must be synchronous");
          return result;
        } finally {
          this.depth--;
        }
      });
    };
    return Object.assign(execute, { deferred: execute, immediate: execute, exclusive: execute });
  }
}
export default Database;
