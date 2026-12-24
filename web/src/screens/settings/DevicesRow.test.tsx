import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { DevicesClient } from "@muu/core/signin/devices";
import { PairingClient } from "@muu/core/signin/pairing";

import { I18nProvider } from "../../i18n/I18nProvider";
import { DevicesRow } from "./DevicesRow";
import { useDevices } from "./useDevices";

/** The server of a mailbox with two phones, as it goes on answering. */
class FakeServer {
  readonly asked: string[] = [];
  status = 200;
  canManage = true;
  canWipe = true;
  canPair = false;
  sessions: Record<string, unknown>[] = [
    { id: "dv_pixel", state: "active", deviceName: "Pixel de Ana", clientName: "Muu", createdAt: "2026-12-01T10:00:00Z", lastSeenAt: "2026-12-02T10:00:00Z" },
    { id: "dv_iphone", state: "active", deviceName: "iPhone", clientName: "Muu", createdAt: "2026-12-01T10:00:00Z", lastSeenAt: null },
  ];

  readonly client = new DevicesClient((method, path, body) => {
    this.asked.push(`${method} ${path}${body === undefined ? "" : ` ${body}`}`);
    if (this.status !== 200) return answer(this.status, "");
    if (method === "GET") return answer(200, JSON.stringify(this));
    const wipe = this.canWipe && body === '{"wipe":true}';
    const all = path.endsWith("/revoke-others");
    for (const s of this.sessions) {
      if (all ? s.state === "active" : path.includes(String(s.id))) Object.assign(s, { state: "revoked", wipe });
    }
    if (all) return answer(200, JSON.stringify({ revoked: 2, wipe }));
    return body === '{"wipe":true}' && !wipe ? answer(200, '{"wipe":false}') : answer(204, "");
  });

  toJSON(): unknown {
    return { sessions: this.sessions, canManage: this.canManage, canWipe: this.canWipe, canPair: this.canPair };
  }
}

const answer = (status: number, body: string): Promise<{ status: number; text: () => Promise<string> }> =>
  Promise.resolve({ status, text: () => Promise.resolve(body) });

const pairing = new PairingClient(() => answer(500, ""));

function Harness({ client }: { readonly client: DevicesClient | undefined }): React.JSX.Element {
  const devices = useDevices(client);
  return devices.state === "absent" ? <p>nothing here</p> : <DevicesRow {...devices} pairing={pairing} />;
}

function show(client: DevicesClient | undefined): void {
  render(
    <I18nProvider locale="es">
      <Harness client={client} />
    </I18nProvider>,
  );
}

describe("your devices", () => {
  it("lists them, and closes one with its mail erased unless told otherwise", async () => {
    const server = new FakeServer();
    const user = userEvent.setup();
    show(server.client);
    const list = await screen.findByRole("list", { name: "Tus dispositivos" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(list).toHaveTextContent(/Pixel de Ana.*Último uso: .*App: Muu/);
    expect(list).toHaveTextContent(/iPhone.*todavía sin usar/);

    await user.click(screen.getByRole("button", { name: "Cerrar sesión en iPhone" }));
    const dialog = screen.getByRole("dialog", { name: "¿Cerrar sesión en iPhone?" });
    const box = within(dialog).getByRole("checkbox", { name: /Borrar el correo guardado en ese dispositivo/ });
    expect(box).toBeChecked();
    expect(box).toHaveAccessibleDescription("Lo que haya quedado sin enviar ahí se pierde.");
    await user.click(within(dialog).getByRole("button", { name: "Cerrar sesión" }));

    expect(await screen.findByText("Se cerró la sesión.")).toBeInTheDocument();
    expect(server.asked).toContain('POST /oauth/sessions/dv_iphone/revoke {"wipe":true}');
    expect(screen.queryByRole("button", { name: "Cerrar sesión en iPhone" })).toBeNull();
    expect(screen.getByRole("list", { name: "Con orden de borrar su correo" })).toHaveTextContent(
      "Pendiente: ese dispositivo todavía no se conectó",
    );
  });

  it("asks again, ticked, after a time without the tick; and cancelling does nothing", async () => {
    const server = new FakeServer();
    const user = userEvent.setup();
    show(server.client);
    const open = await screen.findByRole("button", { name: "Cerrar sesión en Pixel de Ana" });
    await user.click(open);
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(server.asked).toEqual(["GET /oauth/sessions"]);
    await user.click(open);
    expect(screen.getByRole("checkbox")).toBeChecked();
    await user.click(screen.getByRole("checkbox"));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cerrar sesión" }));
    await waitFor(() => {
      expect(server.asked).toContain('POST /oauth/sessions/dv_pixel/revoke {"wipe":false}');
    });
    expect(screen.queryByRole("list", { name: "Con orden de borrar su correo" })).toBeNull();
  });

  it("closes all of them", async () => {
    const server = new FakeServer();
    const user = userEvent.setup();
    show(server.client);
    await user.click(await screen.findByRole("button", { name: "Cerrar sesión en todos los dispositivos" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cerrar sesión" }));
    expect(await screen.findByText("Ningún teléfono tiene abierto tu correo.")).toBeInTheDocument();
    expect(server.asked).toContain('POST /oauth/sessions/revoke-others {"wipe":true}');
  });

  it("says that an order was delivered, and never that the mail was erased", async () => {
    const server = new FakeServer();
    server.sessions = [
      { id: "dv_x", state: "revoked", wipe: true, deviceName: "Tableta", wipeSignaledAt: "2026-12-24T12:00:00Z" },
      { id: "dv_y", state: "revoked", deviceName: "Otro", wipe: false },
    ];
    show(server.client);
    const list = await screen.findByRole("list", { name: "Con orden de borrar su correo" });
    expect(list).toHaveTextContent(/Tableta.*Señal de borrado entregada el .*2026/);
    expect(list).not.toHaveTextContent("Otro");
    expect(document.body).not.toHaveTextContent(/verificado|borrado con éxito/i);
  });

  it("erases the mail of a phone that the new password has closed", async () => {
    const server = new FakeServer();
    server.sessions = [
      { id: "dv_stolen", state: "revoked", reason: "password_changed", deviceName: "Pixel", revokedAt: "2026-12-24T09:00:00Z" },
      { id: "dv_left", state: "revoked", reason: "user_signed_out", deviceName: "Moto" },
    ];
    const user = userEvent.setup();
    show(server.client);
    const list = await screen.findByRole("list", { name: "Cerrados" });
    expect(list).toHaveTextContent(/Pixel.*Cerrada: /);
    expect(list).not.toHaveTextContent("Moto");
    await user.click(within(list).getByRole("button", { name: "Borrar el correo guardado en Pixel" }));
    const dialog = screen.getByRole("dialog", { name: "¿Borrar el correo guardado en Pixel?" });
    await user.click(within(dialog).getByRole("button", { name: "Borrar su correo" }));
    expect(await screen.findByText("Le vamos a avisar al dispositivo apenas se conecte.")).toBeInTheDocument();
    expect(server.asked).toContain('POST /oauth/sessions/dv_stolen/revoke {"wipe":true}');
    expect(screen.queryByRole("list", { name: "Cerrados" })).toBeNull();
    expect(screen.getByRole("list", { name: "Con orden de borrar su correo" })).toHaveTextContent("Pixel");
  });

  it("does not offer to erase a closed one either, if the server will not", async () => {
    const server = new FakeServer();
    server.canWipe = false;
    server.sessions = [{ id: "dv_x", state: "expired", reason: "idle_expired", deviceName: "Pixel" }];
    show(server.client);
    const list = await screen.findByRole("list", { name: "Cerrados" });
    expect(list).toHaveTextContent("Cerrada");
    expect(within(list).queryByRole("button")).toBeNull();
  });

  it("does not offer to erase what the server will not", async () => {
    const server = new FakeServer();
    server.canWipe = false;
    const user = userEvent.setup();
    show(server.client);
    await user.click(await screen.findByRole("button", { name: "Cerrar sesión en iPhone" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(dialog).toHaveTextContent("El correo guardado ahí no se borra");
    await user.click(within(dialog).getByRole("button", { name: "Cerrar sesión" }));
    await waitFor(() => {
      expect(server.asked).toContain('POST /oauth/sessions/dv_iphone/revoke {"wipe":false}');
    });
  });

  it("tells when the order was refused after all", async () => {
    const server = new FakeServer();
    const user = userEvent.setup();
    show(server.client);
    await user.click(await screen.findByRole("button", { name: "Cerrar sesión en iPhone" }));
    server.canWipe = false;
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cerrar sesión" }));
    expect(await screen.findByText(/El correo guardado en el dispositivo no se borra/)).toBeInTheDocument();
  });

  it("shows hostile names as text", async () => {
    const server = new FakeServer();
    const name = '<img src=x onerror="alert(1)"><a href="https://evil.test">Tu banco</a>';
    server.sessions = [{ id: "dv_x", state: "active", deviceName: name, clientName: "<b>Muu</b>", createdAt: "no date" }, { id: "dv_y", state: "active" }];
    show(server.client);
    expect(await screen.findByText(name)).toBeInTheDocument();
    expect(document.querySelector("img, b, a")).toBeNull();
    expect(screen.getByText("Dispositivo sin nombre")).toBeInTheDocument();
  });

  it("explains itself to an app password, and is not there where no app signs in", async () => {
    const server = new FakeServer();
    server.canManage = false;
    server.sessions = [];
    show(server.client);
    expect(await screen.findByText(/Entraste con una contraseña de aplicación/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("is absent on a 404 and without a client", async () => {
    const server = new FakeServer();
    server.status = 404;
    show(server.client);
    show(undefined);
    await waitFor(() => {
      expect(screen.getAllByText("nothing here")).toHaveLength(2);
    });
  });

  it("adds a phone only where the server says that it can", async () => {
    const server = new FakeServer();
    const user = userEvent.setup();
    show(server.client);
    await screen.findByRole("list", { name: "Tus dispositivos" });
    expect(screen.queryByRole("button", { name: "Agregar un teléfono" })).toBeNull();
    cleanup();
    server.canPair = true;
    show(server.client);
    await user.click(await screen.findByRole("button", { name: "Agregar un teléfono" }));
    expect(screen.getByRole("dialog", { name: "Agregar un teléfono" })).toBeInTheDocument();
  });

  it("offers to try again", async () => {
    const server = new FakeServer();
    server.status = 503;
    const user = userEvent.setup();
    show(server.client);
    await screen.findByRole("alert");
    server.status = 200;
    await user.click(screen.getByRole("button", { name: "Reintentar" }));
    await user.click(await screen.findByRole("button", { name: "Cerrar sesión en iPhone" }));
    server.status = 503;
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cerrar sesión" }));
    // The list cannot be read either: that is what is shown.
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudieron leer tus dispositivos");
  });
});
