import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type { Connection, Driver, Row } from "../store/db";

/** Node's SQLite, with the errors of the phone's. It has no encryption, and says that it does. */
export const nodeDriver =
  ({ cipher = true, ignore = "" }: { readonly cipher?: boolean; readonly ignore?: string } = {}): Driver =>
  async (folder, file) => {
    const database = new DatabaseSync(join(folder, file));
    const run = <T>(work: () => T): Promise<T> => {
      try {
        return Promise.resolve(work());
      } catch (error) {
        const { errcode, message } = error as { readonly errcode?: number; readonly message: string };
        return Promise.reject(Object.assign(new Error(message), errcode === undefined ? {} : { code: errcode & 0xff, extendedCode: errcode }));
      }
    };
    // As the phone's library is compiled.
    if (cipher) {
      await run(() => { database.exec("PRAGMA synchronous = NORMAL"); }).catch((error: unknown) => {
        database.close();
        throw error;
      });
    }
    const connection: Connection = {
      all: (sql, params = []) => {
        if (sql === "PRAGMA cipher_version") return Promise.resolve(cipher ? [{ cipher_version: "test" }] : []);
        if (ignore !== "" && sql.startsWith(`PRAGMA ${ignore} =`)) return Promise.resolve([]);
        return run(() => database.prepare(sql).all(...(params as SQLInputValue[])) as Row[]);
      },
      batch: (commands) =>
        run(() => {
          database.exec("BEGIN");
          try {
            for (const [sql, params = []] of commands) database.prepare(sql).run(...(params as SQLInputValue[]));
            database.exec("COMMIT");
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        }),
      interrupt: () => undefined,
      close: () =>
        run(() => {
          database.close();
        }),
    };
    return connection;
  };
