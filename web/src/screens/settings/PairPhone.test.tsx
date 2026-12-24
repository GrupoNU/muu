import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { PairingClient, type PairingState } from "@muu/core/signin/pairing";

import { I18nProvider } from "../../i18n/I18nProvider";
import { PairPhone } from "./PairPhone";

/** The server's half, with a phone that shows 47. */
class FakeServer {
  readonly asked: string[] = [];
  state: PairingState = "waiting";
  problem: string | undefined;
  refusal: { status: number; code: string } | undefined;
  expiresIn = 120;
  made = 0;
  asMuu = true;
  clientName = "Muu";
  host = "mail.example.test";

  readonly client = new PairingClient((method, path, body) => {
    this.asked.push(`${method} ${path}${body === undefined ? "" : ` ${body}`}`);
    if (path === "/oauth/pairing") {
      if (this.refusal !== undefined) return answer(this.refusal.status, { code: this.refusal.code });
      this.made += 1;
      this.state = "waiting";
      return answer(201, {
        id: `pr_${String(this.made)}`,
        qr: `https://${this.host}/pair#v=1&c=secret-${String(this.made)}`,
        expiresIn: this.expiresIn,
      });
    }
    let problem: string | undefined;
    if (path.endsWith("/approve")) {
      if (body !== '{"matchCode":"47"}') this.state = "denied";
      else if (this.problem !== undefined) problem = this.problem;
      else this.state = "approved";
    }
    return answer(200, { state: this.state, expiresIn: 90, deviceName: "Pixel de Ana", clientName: this.clientName, asMuu: this.asMuu, problem });
  });
}

const answer = (status: number, body: unknown): Promise<{ status: number; text: () => Promise<string> }> =>
  Promise.resolve({ status, text: () => Promise.resolve(JSON.stringify(body)) });

function show(server: FakeServer): { onClose: ReturnType<typeof vi.fn>; unmount: () => void } {
  const onClose = vi.fn();
  const { unmount } = render(
    <I18nProvider locale="es">
      <PairPhone client={server.client} onClose={onClose} pollEvery={10} />
    </I18nProvider>,
  );
  return { onClose, unmount };
}

describe("adding a phone", () => {
  it("shows the code, asks for the number of the phone, and lets it in", async () => {
    const server = new FakeServer();
    const user = userEvent.setup();
    const { onClose } = show(server);
    expect(await screen.findByRole("img", { name: "Código para escanear con el teléfono" })).toBeInTheDocument();
    expect(screen.getByText(/Sirve por [12]:\d\d/)).toBeInTheDocument();
    // The secret is in the drawing, and not in the page as text.
    expect(document.body.innerHTML).not.toContain("secret-1");

    server.state = "claimed";
    expect(await screen.findByRole("heading", { name: "Pixel de Ana quiere conectarse" })).toBeInTheDocument();
    expect(screen.queryByRole("img")).toBeNull();
    expect(document.body).toHaveTextContent("Nunca escribas un número que te dicte otra persona.");
    expect(document.body).not.toHaveTextContent("47");
    const connect = screen.getByRole("button", { name: "Conectar" });
    expect(connect).toBeDisabled();
    const box = screen.getByRole("textbox", { name: "Número de tu teléfono" });
    await user.type(box, "4x7");
    expect(box).toHaveValue("47");
    await user.click(connect);

    expect(await screen.findByText("Pixel de Ana ya tiene abierto tu correo.")).toBeInTheDocument();
    expect(server.asked.filter((a) => a.startsWith("POST")).slice(1)).toEqual([
      'POST /oauth/pairing/pr_1/approve {"matchCode":"47"}',
    ]);
    await user.click(screen.getByRole("button", { name: "Cerrar" }));
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it("says which app asks, with the caution of the sign-in page", async () => {
    const server = new FakeServer();
    const { unmount } = show(server);
    await screen.findByRole("img");
    server.state = "claimed";
    await screen.findByRole("textbox");
    expect(document.body).toHaveTextContent("Con una app que se presenta como Muu.");
    expect(document.body).not.toHaveTextContent("confiás en ella");
    unmount();

    const other = new FakeServer();
    other.asMuu = false;
    other.clientName = "Correo <b>Rápido</b>";
    show(other);
    await screen.findByRole("img");
    other.state = "claimed";
    await screen.findByRole("textbox");
    expect(document.body).toHaveTextContent("Con una app que este correo no conoce, que dice llamarse «Correo <b>Rápido</b>».");
    expect(document.body).toHaveTextContent(/solo si la instalaste vos y confiás en ella/);
  });

  it("says so when the code does not fit in a drawing", async () => {
    const server = new FakeServer();
    server.host = `${"long-name.".repeat(20)}example.test`;
    show(server);
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo dibujar el código");
    expect(screen.getByRole("button", { name: "Cancelar" })).toBeInTheDocument();
  });

  it("ends with a wrong number, and makes another code", async () => {
    const server = new FakeServer();
    const user = userEvent.setup();
    show(server);
    await screen.findByRole("img");
    server.state = "claimed";
    await user.type(await screen.findByRole("textbox"), "12{Enter}");
    expect(await screen.findByText("El teléfono no se conectó")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Crear otro código" }));
    expect(await screen.findByRole("img")).toBeInTheDocument();
    expect(server.made).toBe(2);
  });

  it("lets the right number be sent again when it was not its fault", async () => {
    const server = new FakeServer();
    server.problem = "unverifiable";
    const user = userEvent.setup();
    show(server);
    await screen.findByRole("img");
    server.state = "claimed";
    await user.type(await screen.findByRole("textbox"), "47{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("El número es correcto");
    server.problem = undefined;
    await user.click(screen.getByRole("button", { name: "Conectar" }));
    expect(await screen.findByText("Teléfono agregado")).toBeInTheDocument();
  });

  it("says that the code ran out", async () => {
    const server = new FakeServer();
    show(server);
    await screen.findByRole("img");
    server.state = "expired";
    expect(await screen.findByText("El código venció")).toBeInTheDocument();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("takes the code back when it is closed before the end", async () => {
    const server = new FakeServer();
    const user = userEvent.setup();
    const { onClose } = show(server);
    await screen.findByRole("img");
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(onClose).toHaveBeenCalledWith(false);
    expect(server.asked).toContain('POST /oauth/pairing/pr_1/approve {"matchCode":""}');
  });

  it("explains why there is no code", async () => {
    for (const [code, text] of [
      ["recent_password", /Cambiaste tu contraseña hace pocos días/],
      ["rateLimited", /Creaste muchos códigos/],
      ["verification_unavailable", /No se pudo crear el código/],
    ] as const) {
      const server = new FakeServer();
      server.refusal = { status: 403, code };
      const { unmount } = show(server);
      expect(await screen.findByText(text)).toBeInTheDocument();
      expect(screen.queryByRole("img")).toBeNull();
      unmount();
    }
  });

  it("stops asking once it is closed", async () => {
    const server = new FakeServer();
    const { unmount } = show(server);
    await waitFor(() => {
      expect(server.asked.some((a) => a.startsWith("GET"))).toBe(true);
    });
    unmount();
    const n = server.asked.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(server.asked).toHaveLength(n);
  });
});
