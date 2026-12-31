import type { IndexedAddress } from "@muu/core/mail/addressIndex";
import { useEffect, useMemo, useState } from "react";

import { useAddressBook } from "../mail/MailProvider";
import type { Account } from "../state/accounts";

/** Who writes to these accounts, and who they write to. Read from the server the first time, and in memory after. */
export function usePeople(accounts: readonly Account[], offline: boolean): readonly IndexedAddress[] {
  const book = useAddressBook();
  const [loads, setLoads] = useState(0);
  useEffect(() => {
    if (offline) return undefined;
    let here = true;
    for (const { key } of accounts) {
      void book.load(key).then(() => {
        if (here) setLoads((count) => count + 1);
      });
    }
    return () => {
      here = false;
    };
  }, [book, accounts, offline]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => accounts.flatMap(({ key }) => book.people(key)), [book, accounts, loads]);
}
