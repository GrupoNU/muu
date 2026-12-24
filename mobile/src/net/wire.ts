/**
 * The two ways out of the app to a server: requests, and the page in the
 * browser. A test build replaces this file with tools/test-tunnel/wire.ts to
 * reach a server that has no public name; no other build contains that one.
 */
export { fetch as wire } from "expo/fetch";

export const pageAddress = (url: string): string => url;
