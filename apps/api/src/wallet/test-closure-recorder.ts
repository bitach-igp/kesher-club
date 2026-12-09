// Shared by the closure race tests (T-1335, lifted out unchanged by T-1345): the simulator with a read hook, and the statement recorder.
import { MemberAccountSimulator, type MemberAccountView } from '@zuz/ports';
import type { Database, QueryResult, SqlClient } from '../db.ts';

/** The simulator with a hook that runs once, on the n-th `account` read after it is armed, before that read answers. */
export class Bank extends MemberAccountSimulator {
  private armed: { left: number; run: () => Promise<void> } | undefined;
  reads = 0;
  armOnRead(n: number, run: () => Promise<void>): void {
    this.armed = { left: n, run };
  }
  override async account(ref: string): Promise<MemberAccountView> {
    this.reads += 1;
    if (this.armed && --this.armed.left === 0) {
      const { run } = this.armed;
      this.armed = undefined;
      await run();
    }
    return super.account(ref);
  }
}

export interface Ev {
  tx: number | undefined; // undefined: the pool
  sql: string;
}
/** Records every statement by client, a COMMIT marker (tx set) after each transaction, and runs `beforeCommit` on a transaction that took the user-row lock. */
export class Recorder {
  events: Ev[] = [];
  private nextTx = 1;
  beforeCommit: ((raw: SqlClient) => Promise<void>) | undefined;
  private readonly base: Database;
  constructor(base: Database) {
    this.base = base;
  }
  readonly db: Database = {
    query: (t, p) => {
      this.events.push({ tx: undefined, sql: t });
      return this.base.query(t, p);
    },
    transaction: async <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> => {
      const id = this.nextTx++;
      let locked = false;
      const out = await this.base.transaction(async (raw) => {
        const r = await fn({
          query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
            this.events.push({ tx: id, sql: t });
            if (/identity\.user_account[\s\S]*for update/i.test(t)) locked = true;
            return raw.query<R>(t, p);
          },
        });
        if (locked && this.beforeCommit) await this.beforeCommit(raw);
        return r;
      });
      this.events.push({ tx: id, sql: 'COMMIT' });
      return out;
    },
  };
  /** The closure transaction's id: the one that ran `for update` on identity.user_account. */
  closureTx(): number | undefined {
    return this.events.find((e) => e.tx !== undefined && /identity\.user_account[\s\S]*for update/i.test(e.sql))?.tx;
  }
  reset(): void {
    this.events = [];
  }
}
