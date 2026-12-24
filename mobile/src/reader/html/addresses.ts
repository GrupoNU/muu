/**
 * The addresses inside a message's document. The document and its images are
 * asked for at hosts that cannot exist (RFC 2606), and answered by the app
 * (modules/muu-mail): the message never holds the address of anything.
 */
const IMAGES = "https://image.invalid/";

export const imageAddress = (index: number): string => `${IMAGES}${index}`;

export const isImageAddress = (address: string): boolean => /^https:\/\/image\.invalid\/\d+$/.test(address);

/** What the document may load, for its CSP. */
export const IMAGE_ORIGIN = IMAGES;
