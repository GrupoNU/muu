import { expect, it, vi } from "vitest";

import { webDevicesClient } from "./devicesClient";

it("asks its own server, with its credential and nothing else", async () => {
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{"sessions":[]}')));
  const client = webDevicesClient("Basic x", fetchImpl);
  await client.list();
  await client.closeOthers(true);
  expect(fetchImpl.mock.calls).toEqual([
    [
      "/oauth/sessions",
      { method: "GET", headers: { Authorization: "Basic x", Accept: "application/json" }, cache: "no-store", credentials: "omit" },
    ],
    [
      "/oauth/sessions/revoke-others",
      {
        method: "POST",
        headers: { Authorization: "Basic x", Accept: "application/json", "Content-Type": "application/json" },
        body: '{"wipe":true}',
        cache: "no-store",
        credentials: "omit",
      },
    ],
  ]);
});
