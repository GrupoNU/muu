import { describe, expect, it } from "vitest";

import {
  DevicesClient,
  DevicesError,
  closedDevices,
  openDevices,
  parseDevices,
  wipedDevices,
  type DevicesRequest,
} from "./devices";

/** A server that answers one thing, and remembers what it was asked. */
function answering(status: number, body = ""): { request: DevicesRequest; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    request: (method, path, sent) => {
      asked.push(`${method} ${path}${sent === undefined ? "" : ` ${sent}`}`);
      return Promise.resolve({ status, text: () => Promise.resolve(body) });
    },
  };
}

const LIST = JSON.stringify({
  canManage: true,
  canWipe: true,
  sessions: [
    { id: "dv_a", state: "active", deviceName: "Pixel", clientName: "Muu", platform: "android", createdAt: "2026-12-23T14:02:11Z", lastSeenAt: null },
    { id: "dv_b", state: "active", current: true, lastSeenAt: "2026-12-23T18:40:00Z" },
    { id: "dv_c", state: "revoked", wipe: true, wipeSignaledAt: null },
    { id: "dv_d", state: "revoked", wipe: true, wipeSignaledAt: "2026-12-24T10:00:00Z" },
    { id: "dv_e", state: "revoked", reason: "password_changed", revokedAt: "2026-12-24T09:00:00Z" },
    { id: "dv_h", state: "revoked", reason: "user_signed_out" },
    { id: "dv_f", state: "expired" },
    { id: "dv_g", state: "dreaming", deviceName: 7 },
    { state: "active" },
    null,
  ],
});

describe("the list of devices", () => {
  it("takes what it knows and leaves out the rest", async () => {
    const server = answering(200, LIST);
    const got = await new DevicesClient(server.request).list();
    if (got === undefined) throw new Error("no list");
    expect(server.asked).toEqual(["GET /oauth/sessions"]);
    expect(got.sessions.map((s) => `${s.id} ${s.state}`)).toEqual([
      "dv_a active",
      "dv_b active",
      "dv_c revoked",
      "dv_d revoked",
      "dv_e revoked",
      "dv_h revoked",
      "dv_f expired",
      "dv_g unknown",
    ]);
    expect(got.sessions[0]).toMatchObject({ deviceName: "Pixel", lastSeenAt: undefined, current: false });
    expect(openDevices(got).map((s) => s.id)).toEqual(["dv_b", "dv_a"]);
    expect(closedDevices(got).map((s) => [s.id, s.revokedAt])).toEqual([
      ["dv_e", "2026-12-24T09:00:00Z"],
      ["dv_f", undefined],
    ]);
    expect(wipedDevices(got).map((s) => [s.id, s.wipeSignaledAt])).toEqual([
      ["dv_c", undefined],
      ["dv_d", "2026-12-24T10:00:00Z"],
    ]);
  });

  it("grants nothing that was not said", () => {
    for (const body of ["", "[]", "null", "{}", '{"canWipe":"yes","canManage":1}']) {
      expect(parseDevices(body), body).toEqual({ sessions: [], canManage: false, canWipe: false, canPair: false });
    }
  });

  it("tells where there are none from not knowing", async () => {
    expect(await new DevicesClient(answering(404).request).list()).toBeUndefined();
    await expect(new DevicesClient(answering(503).request).list()).rejects.toEqual(new DevicesError(503));
  });
});

describe("closing", () => {
  it("says whether the mail will be erased, and never more than was asked", async () => {
    for (const [status, body, asked, wipe] of [
      [204, "", true, true],
      [204, "", false, false],
      [200, '{"wipe":false}', true, false],
      [200, '{"wipe":true}', false, false],
      [404, "{}", true, false],
    ] as const) {
      const server = answering(status, body);
      expect(await new DevicesClient(server.request).close("dv_a/../x", asked), `${String(status)} ${body}`).toEqual({
        revoked: undefined,
        wipe,
      });
      expect(server.asked).toEqual([`POST /oauth/sessions/dv_a%2F..%2Fx/revoke {"wipe":${String(asked)}}`]);
    }
    await expect(new DevicesClient(answering(403).request).close("dv_a", true)).rejects.toMatchObject({ status: 403 });
  });

  it("closes all the others", async () => {
    const server = answering(200, '{"revoked":3,"wipe":true}');
    expect(await new DevicesClient(server.request).closeOthers(true)).toEqual({ revoked: 3, wipe: true });
    expect(server.asked).toEqual(['POST /oauth/sessions/revoke-others {"wipe":true}']);
    await expect(new DevicesClient(answering(404).request).closeOthers(true)).rejects.toThrow(DevicesError);
  });
});
