import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { JmapClient } from "@muu/core/api/jmap";
import { fetchUnsent, type UnsentMessage } from "@muu/core/mail/unsent";
import { I18nProvider } from "../../i18n/I18nProvider";
import { UnsentBanner } from "./UnsentBanner";

vi.mock("@muu/core/mail/unsent", () => ({ fetchUnsent: vi.fn() }));

const client = new JmapClient({ username: "u", password: "p" });

function message(id: string, kind: UnsentMessage["kind"], more: Partial<UnsentMessage> = {}): UnsentMessage {
  return { id, emailId: `e${id}`, kind, subject: `Asunto ${id}`, recipients: ["ana@example.test"], ...more };
}

const banner = (refreshToken: number) => (
  <I18nProvider locale="es">
    <UnsentBanner client={client} accountId="a1" refreshToken={refreshToken} undoWindowSeconds={10} /* secret-guard:allow — a counter, not a credential */ />
  </I18nProvider>
);

const found = vi.mocked(fetchUnsent);
beforeEach(() => {
  localStorage.clear();
  found.mockReset();
});

describe("UnsentBanner", () => {
  it("is not there when everything left", async () => {
    found.mockResolvedValue([]);
    render(banner(0));
    await waitFor(() => {
      expect(found).toHaveBeenCalled();
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("says that one is being tried, with nothing to press, until it left", async () => {
    found.mockResolvedValueOnce([message("1", "retrying", { subject: "" })]).mockResolvedValueOnce([]);
    const { rerender } = render(banner(0));
    expect(await screen.findByText(/sin asunto.*todavía no salió/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    rerender(banner(1));
    await waitFor(() => {
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });
  });

  it("keeps a failure until it is seen, and does not bring it back", async () => {
    found.mockResolvedValue([message("1", "failed")]);
    const { unmount } = render(banner(0));
    expect(await screen.findByText(/“Asunto 1” no se envió a ana@example\.test/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Entendido" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    unmount();

    found.mockResolvedValue([message("2", "failed"), message("1", "failed")]);
    render(banner(0));
    expect(await screen.findByText(/Asunto 2/)).toBeInTheDocument();
    expect(screen.queryByText(/Asunto 1/)).not.toBeInTheDocument();
  });

  it("says of one that may have left where it is, until it is seen", async () => {
    found.mockResolvedValue([message("1", "undecided")]);
    render(banner(0));
    expect(await screen.findByText(/Asunto 1.*puede no haber salido.*Está en Programados/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Entendido" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("does not take for seen what was not on the screen", async () => {
    found.mockResolvedValue(["1", "2", "3", "4"].map((id) => message(id, "failed")));
    render(banner(0));
    expect(await screen.findByText("Y 1 más.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button"));
    expect(screen.getByText(/Asunto 4/)).toBeInTheDocument();
  });

  it("goes on saying what it knew when the server cannot be asked", async () => {
    found.mockResolvedValueOnce([message("1", "failed")]).mockRejectedValueOnce(new Error("offline"));
    const { rerender } = render(banner(0));
    await screen.findByText(/Asunto 1/);
    rerender(banner(1));
    await waitFor(() => {
      expect(found).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByText(/Asunto 1/)).toBeInTheDocument();
  });
});
