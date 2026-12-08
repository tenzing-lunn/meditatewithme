/**
 * Stands in for `lib/supabase.ts` under `tests/api/` (see `_hooks.mjs`).
 *
 * A route sees a `SupabaseClient`-shaped object whose every query chain —
 * `from(t).select().eq().is().maybeSingle()` and so on — records what was
 * called and resolves to the reply the test gave for that table. The
 * reply can be a function of the calls so far, for a route that queries one
 * table twice. `auth` and `rpc` answer from the same fixture.
 *
 * Deliberately not a database: it does not filter, join or persist. The
 * routes' *decisions* are what is under test — who is refused, with which
 * status — and those depend only on what the database answers, not on how.
 */

export type Reply = { data?: unknown; error?: unknown; count?: number | null };
type TableReply = Reply | ((calls: string[]) => Reply);

export type FakeUser = { id: string; email?: string | null };

export type Fixture = {
  /** Reply per table name. A table not listed answers `{ data: null, error: null }`. */
  tables?: Record<string, TableReply>;
  /** The user behind any bearer token, or null for "token not valid". */
  user?: FakeUser | null;
  /** `db.rpc(...)` reply, for any function not named in `rpcs`. */
  rpc?: Reply;
  /**
   * Reply per function name, given the call's arguments. A function here can
   * keep state between calls, for a test that needs the database to count.
   */
  rpcs?: Record<string, (args: unknown) => Reply>;
  /** `auth.admin.getUserById` reply, keyed by id. */
  users?: Record<string, FakeUser>;
};

export type Fake = {
  calls: string[];
  client: unknown;
};

let current: Fake | null = null;

/** Build a fake from a fixture and make it what `serviceClient()` returns. */
export function fakeDb(fixture: Fixture = {}): Fake {
  const calls: string[] = [];
  const tables = fixture.tables ?? {};

  const chain = (table: string) => {
    const reply = () => {
      const r = tables[table] ?? { data: null, error: null };
      const out = typeof r === 'function' ? r(calls) : r;
      return { data: null, error: null, count: null, ...out };
    };
    const proxy: unknown = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
              Promise.resolve(reply()).then(res, rej);
          }
          return (...args: unknown[]) => {
            calls.push(`${table}.${String(prop)}${args.length ? `(${JSON.stringify(args[0])})` : ''}`);
            return proxy;
          };
        },
      },
    );
    return proxy;
  };

  const ok = (data: unknown) => ({ data, error: null });
  const client = {
    from: (table: string) => chain(table),
    rpc: async (name: string, args?: unknown) => {
      calls.push(`rpc.${name}(${JSON.stringify(args ?? null)})`);
      const own = fixture.rpcs?.[name];
      return own ? { data: null, error: null, ...own(args) } : (fixture.rpc ?? ok(null));
    },
    auth: {
      getUser: async (token: string) => {
        calls.push(`auth.getUser(${token})`);
        return fixture.user ? ok({ user: fixture.user }) : { data: { user: null }, error: { message: 'invalid' } };
      },
      admin: {
        getUserById: async (id: string) => ok({ user: fixture.users?.[id] ?? null }),
        deleteUser: async (id: string) => {
          calls.push(`auth.admin.deleteUser(${id})`);
          return ok(null);
        },
        generateLink: async () => ok({ properties: { hashed_token: 'hash-123' } }),
        updateUserById: async () => ok(null),
      },
    },
  };

  current = { calls, client };
  return current;
}

/** No fake installed — a route that reaches the database with none set is a test bug. */
export function clearDb(): void {
  current = null;
}

export async function serviceClient(): Promise<unknown> {
  if (!current) throw new Error('tests/api: no fake database — call fakeDb() first');
  return current.client;
}

export async function browserClient(): Promise<never> {
  throw new Error('tests/api: browserClient is not used by routes');
}

export type CodeRow = { purpose: string; user_id: string; code_hash: string; attempts: number; expires_at: string };

/**
 * `try_email_code` as the migration writes it: one try is counted and the row
 * returned while it is the purpose asked for, under five tries and unexpired;
 * otherwise nothing. Each call runs to completion before the next, as the row
 * lock makes them in Postgres, so parallel requests see a true count.
 * `row` is the live state: read `row.attempts` after.
 */
export function tryEmailCode(row: CodeRow | null) {
  return (args: unknown): Reply => {
    const { want } = args as { addr: string; want: string };
    if (!row || row.purpose !== want || row.attempts >= 5 || Date.parse(row.expires_at) <= Date.now()) return { data: [] };
    row.attempts += 1;
    return { data: [{ ...row }] };
  };
}
