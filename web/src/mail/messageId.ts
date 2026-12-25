import { newMessageId } from "@muu/core/mail/delivery";

/** A Message-ID of ours, for a message about to be sent from this address. */
export function messageIdFor(address: string): string {
  // Not randomUUID: a page served without TLS does not have it.
  const random = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return newMessageId(random, address);
}
