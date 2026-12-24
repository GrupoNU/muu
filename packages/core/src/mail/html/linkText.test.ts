import { describe, expect, it } from "vitest";

import { approveLink, misleadingHost, shownHosts } from "./linkText";

describe("what is opened", () => {
  it("is the address the decision was made on", () => {
    expect(approveLink("https:\\\\GOOD.example\\@evil.example/")).toEqual({
      kind: "web",
      address: "https://good.example/@evil.example/",
      host: "good.example",
      hasUser: false,
    });
    expect(approveLink("https://good.example@evil.example/")).toMatchObject({ host: "evil.example", hasUser: true });
    expect(approveLink("mailto:Ana%20<ana@Example.com>?subject=x")).toMatchObject({ kind: "app", host: "" });
    expect(approveLink("mailto:ana@Example.com?subject=x")).toMatchObject({ kind: "app", host: "example.com" });
    expect(approveLink("tel:+54342")).toMatchObject({ kind: "app", address: "tel:+54342", host: "" });
  });

  it("is nothing for anything else", () => {
    for (const href of ["javascript:x", "intent://x#Intent;end", "file:///x", "content://a/b", "/x", "https://", "data:text/html,x"]) {
      expect(approveLink(href), href).toBeUndefined();
    }
  });
});

describe("the hosts a text shows", () => {
  it.each([
    ["Entrá a https://correo.example.com/ingreso", ["correo.example.com"]],
    ["www.banco.example.ar", ["www.banco.example.ar"]],
    ["EXAMPLE.COM", ["example.com"]],
    ["ana@example.org", ["example.org"]],
    ["https://bank.example@other.example/", ["other.example"]],
    ["ba\u200bnco\u00ad.com", ["banco.com"]],
    ["b\u0430nco.com", ["xn--bnco-53d.com"]],
    ["banco\uff0ecom", ["banco.com"]],
    ["informe.pdf, versión 2.1, etc.", []],
    ["paypal.finance", ["paypal.finance"]],
    ["Entrá a bank.tech/login", ["bank.tech"]],
    ["una.terminacion-nueva", []],
    ["algo.loquesea", ["algo.loquesea"]],
    ["Node.js", []],
    ["planos.rar", []],
    ["planos.zip", ["planos.zip"]],
    ["recorrido.mov", ["recorrido.mov"]],
    ["banco\u2024com", ["banco.com"]],
    ["banco\u2027com", ["banco.com"]],
    ["bank.zip/login", ["bank.zip"]],
    ["bank.rar/login", ["bank.rar"]],
    ["https://bank.zip", ["bank.zip"]],
    ["Muebles Paz S.A.", []],
    ["192.0.2.1", []],
    ["http://192.0.2.1/", ["192.0.2.1"]],
    ["Ver las cinco casas", []],
    ["", []],
  ])("%s", (text, hosts) => {
    expect(shownHosts(text)).toEqual(hosts);
  });
});

it("takes no longer than the text is long", () => {
  const start = Date.now();
  for (const piece of ["a", "a.", "@", "a@", "https://", "-"]) shownHosts(piece.repeat(200_000 / piece.length));
  expect(Date.now() - start).toBeLessThan(5000);
});

describe("a link that says one thing and does another", () => {
  const said = (text: string, href: string): string | undefined => misleadingHost(text, approveLink(href)!);

  it("is told apart by the host", () => {
    expect(said("https://correo.example.com", "https://evil.example/entrar")).toBe("correo.example.com");
    expect(said("example.com", "https://example.com.evil.example/")).toBe("example.com");
    expect(said("example.com", "https://notexample.com/")).toBe("example.com");
    expect(said("b\u0430nco.com", "https://banco.com/")).toBe("xn--bnco-53d.com");
    expect(said("soporte@example.com", "mailto:x@evil.example")).toBe("example.com");
    expect(said("https://example.com", "tel:0800")).toBe("example.com");
    expect(said("paypal.finance", "https://evil.example/")).toBe("paypal.finance");
    expect(said("bank.tech/login", "https://evil.example/")).toBe("bank.tech");
  });

  it("is not one that keeps its word, or gives none", () => {
    expect(said("example.com/casas", "https://www.example.com/casas?utm=1")).toBeUndefined();
    expect(said("https://www.example.com", "http://example.com/")).toBeUndefined();
    expect(said("shop.example.com", "https://example.com/")).toBeUndefined();
    expect(said("ana@example.com", "mailto:ana@example.com")).toBeUndefined();
    expect(said("Ver las cinco", "https://evil.example/")).toBeUndefined();
    expect(said("factura.pdf", "https://files.example/x")).toBeUndefined();
  });
});
