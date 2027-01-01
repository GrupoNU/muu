import { ApiError } from "@muu/core/api/errors";
import type { JmapInvocation } from "@muu/core/api/jmap";

import type { MailServer } from "./mailServer";

/** A {@link MailServer} for the real client: the same answers, over HTTP. */
export const fetchOf =
  (server: MailServer, address: string, downloads: (blobId: string) => string | Uint8Array<ArrayBuffer> = () => ""): typeof fetch =>
  async (input, init) => {
    const { pathname } = new URL(input as string);
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    try {
      if (pathname === "/.well-known/jmap") {
        const session = await server.session();
        const mail = { "urn:ietf:params:jmap:mail": server.accountId };
        return json({ ...session, username: address, apiUrl: "/jmap/api", primaryAccounts: mail, accounts: { [server.accountId]: { name: address, isPersonal: true, isReadOnly: false, accountCapabilities: {} } } });
      }
      if (pathname === "/jmap/api") {
        const { methodCalls } = JSON.parse(init?.body as string) as { readonly methodCalls: readonly JmapInvocation[] };
        return json(await server.call(methodCalls, init?.signal ?? new AbortController().signal));
      }
      if (pathname.startsWith("/jmap/download/")) {
        if (server.fault() !== undefined) throw new ApiError("network", "offline");
        return new Response(downloads(decodeURIComponent(pathname.split("/")[4] ?? "")));
      }
      return json({}, 404);
    } catch (error) {
      if (error instanceof ApiError && error.kind === "aborted") throw Object.assign(new Error("aborted"), { name: "AbortError" });
      throw new TypeError("Network request failed");
    }
  };
