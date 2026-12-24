import type { SignIn } from "../state/accounts";
import type { Connection } from "../state/mailStore";
import { demoServers } from "./data";
import { DemoServer } from "./server";

/** The drawings of the two invented companies, by server. See ui/CompanyLogo. */
export const DEMO_GLYPHS = ["sunrise", "waves"] as const;

/** Every sign-in of the demonstration, each over its own server in memory. */
export function demoConnections(now: number, olderCount?: number): readonly Connection[] {
  return demoServers(now, olderCount).map((data, index) => {
    const signIn: SignIn = { id: `demo-${index + 1}`, server: data.origin, status: "active" };
    return {
      signIn,
      fetchImpl: new DemoServer(data).fetch,
      token: "demo",
      glyph: DEMO_GLYPHS[index],
    };
  });
}
