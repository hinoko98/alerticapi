import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { installDefaults } from './defaults.ts';

const here = dirname(fileURLToPath(import.meta.url));

/** Una fila cualquiera; cada consulta la afina con un `as` en el sitio de uso. */
export type Row = any;

export interface Statement {
  get(...params: unknown[]): Promise<Row | undefined>;
  all(...params: unknown[]): Promise<Row[]>;
  run(...params: unknown[]): Promise<{ changes: number }>;
}

/** Lo que se puede consultar: la base completa o una transacción en curso. */
export interface Queryable {
  prepare(sql: string): Statement;
  exec(sql: string): Promise<void>;
}

export interface Database extends Queryable {
  /**
   * Corre `fn` dentro de una transacción: confirma si termina, deshace si lanza.
   * Dentro, usa el `tx` que recibe (no la base): es la misma conexión. Con un
   * pool, dos consultas sueltas pueden caer en conexiones distintas.
   */
  transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Los `?` de las consultas pasan a `$1, $2…`, que es lo que habla PostgreSQL. */
function numberPlaceholders(sql: string): string {
  let n = 0;
  let inString = false;
  let out = '';
  for (const ch of sql) {
    if (ch === "'") inString = !inString;
    out += ch === '?' && !inString ? `$${++n}` : ch;
  }
  return out;
}

interface Executor {
  query(sql: string, params: unknown[]): Promise<{ rows: Row[]; changes: number }>;
  exec(sql: string): Promise<void>;
}

function queryable(executor: Executor): Queryable {
  return {
    prepare(sql) {
      const text = numberPlaceholders(sql);
      return {
        async get(...params) {
          return (await executor.query(text, params)).rows[0];
        },
        async all(...params) {
          return (await executor.query(text, params)).rows;
        },
        async run(...params) {
          return { changes: (await executor.query(text, params)).changes };
        },
      };
    },
    exec: async (sql) => await executor.exec(sql),
  };
}

// COUNT() y SUM() llegan como texto por defecto (bigint / numeric): se
// devuelven como número, que es lo que el código siempre ha esperado.
pg.types.setTypeParser(20, Number);
pg.types.setTypeParser(1700, Number);

/**
 * La conexión de una transacción en curso. Se tipa como `Database` para poder
 * pasarla a los mismos ayudantes que reciben la base; una transacción anidada se
 * une a la actual, y cerrarla no tiene sentido.
 */
function asTransaction(q: Queryable): Database {
  const tx: Database = {
    ...q,
    transaction: (fn) => fn(tx),
    close: () => Promise.reject(new Error('No se cierra la base dentro de una transacción.')),
  };
  return tx;
}

function openPg(url: string): Database {
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  // Supabase exige TLS; su certificado no lo firma una CA del sistema.
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    ssl: local ? false : { rejectUnauthorized: false },
  });

  const exec = (target: pg.Pool | pg.PoolClient): Executor => ({
    async query(sql, params) {
      const result = await target.query(sql, params as any[]);
      return { rows: result.rows, changes: result.rowCount ?? 0 };
    },
    async exec(sql) {
      await target.query(sql);
    },
  });

  return {
    ...queryable(exec(pool)),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(asTransaction(queryable(exec(client))));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

function openLite(dataDir: string): Database {
  if (dataDir !== 'memory://') {
    mkdirSync(dataDir, { recursive: true });
  }
  const lite = new PGlite(dataDir);

  const exec = (target: Pick<PGlite, 'query' | 'exec'>): Executor => ({
    async query(sql, params) {
      const result = await target.query(sql, params as any[], { parsers: { 20: Number, 1700: Number } });
      return { rows: result.rows, changes: result.affectedRows ?? 0 };
    },
    async exec(sql) {
      await target.exec(sql);
    },
  });

  return {
    ...queryable(exec(lite)),
    transaction: (fn) => lite.transaction((tx) => fn(asTransaction(queryable(exec(tx as any))))),
    close: () => lite.close(),
  };
}

/**
 * Abre la base de datos y aplica el esquema.
 *
 * - `postgres://…` (Supabase u otro PostgreSQL): producción.
 * - `memory://` o una carpeta: PGlite, PostgreSQL embebido, sin servidor. Es lo
 *   que usan las pruebas y el desarrollo local; el SQL es el mismo.
 */
export async function openDatabase(target: string): Promise<Database> {
  const db = /^postgres(ql)?:\/\//.test(target) ? openPg(target) : openLite(target);

  await db.exec(readFileSync(join(here, 'schema.sql'), 'utf8'));
  await installDefaults(db);

  return db;
}
