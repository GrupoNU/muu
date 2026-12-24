import { expect, it, vi } from "vitest";

import { webDevices } from "./devicesClient";

it("asks its own server, with its credential and nothing else", async () => {
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{"sessions":[]}')));
  const { devices, pairing } = webDevices("Basic x", fetchImpl);
  await devices.list();
  await devices.closeOthers(true);
  await expect(pairing.create()).rejects.toThrow();
  expect(fetchImpl.mock.calls.pop()?.[0]).toBe("/oauth/pairing");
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
