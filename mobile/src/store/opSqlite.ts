import { open } from "@op-engineering/op-sqlite";
import { Platform } from "react-native";

import type { Connection, Driver, Row, Value } from "./db";

/**
 * The only file that knows the library (docs/specs/L2-mobile-store.md §3.3).
 *
 * Nothing that ends in "Sync" is used, nor its `transaction`, that is made of them: those run
 * on the JavaScript thread without waiting for what the connection's own thread is doing.
 */
const openFile: Driver = (folder, file, key) => {
  const database = open({ name: file, location: folder, encryptionKey: `x'${key}'` });
  const connection: Connection = {
    all: async (sql, params) => (await database.execute(sql, params as Value[] | undefined)).rows as Row[],
    batch: async (commands) => {
      await database.executeBatch(commands.map(([sql, params]) => (params === undefined ? [sql] : [sql, [...params]])));
    },
    interrupt: () => {
      database.interrupt();
    },
    close: () => database.closeAsync(),
  };
  return Promise.resolve(connection);
};

/** On iOS it is Apple's, by a patch of what CocoaPods reads (tools/patch-native.mjs): seen, and not supposed. */
export const opSqlite: Driver = Platform.OS === "ios" ? Object.assign(openFile, { provider: "commoncrypto" }) : openFile;
