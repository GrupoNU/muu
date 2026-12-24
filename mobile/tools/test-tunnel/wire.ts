import { fetch as expoFetch } from "expo/fetch";

/**
 * For a phone on a cable and a test server without a public name.
 *
 * MUU_TEST_TUNNEL names the servers, as `host=port` separated by commas: what
 * the app asks of https://host goes to http://localhost:port on the phone, where
 * `adb reverse` and SSH take it to the server's edge. Everything above this file
 * still believes in https and the real host: the proofs, the checks and what
 * is shown.
 *
 * The page opens on that same local address, because the phone's browser would
 * not believe the test server's certificate.
 */
const SETTING = process.env.EXPO_PUBLIC_MUU_TEST_TUNNEL as string | undefined;
const PORTS = new Map(
  (SETTING ?? "")
    .split(",")
    .map((pair) => pair.split("="))
    .map(([host = "", port = ""]) => [host, port] as const),
);

const local = (url: string): string | undefined => {
  const [, host = "", rest = ""] = /^https:\/\/([^/]+)(.*)$/.exec(url) ?? [];
  const port = PORTS.get(host);
  return port === undefined ? undefined : `http://localhost:${port}${rest}`;
};

export const pageAddress = (url: string): string => local(url) ?? url;

export const wire: typeof expoFetch = async (input, init) => {
  const url = input as string;
  // What the domain's own website would answer.
  for (const host of PORTS.keys()) {
    if (url === `https://${host.split(".").slice(1).join(".")}/.well-known/jmap`) {
      const headers = { Location: `https://${host}/.well-known/jmap` };
      return new Response(null, { status: 302, headers }) as unknown as ReturnType<typeof expoFetch>;
    }
  }
  const there = local(url);
  if (there === undefined) return expoFetch(input, init);
  const response = await expoFetch(there, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
};
