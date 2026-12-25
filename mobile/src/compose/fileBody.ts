import { pageAddress } from "../net/wire";

/** A file of ours to be sent as it is read, without ever holding it whole in memory. */
export interface FileUpload {
  /** Inside the private folder of modules/muu-write. */
  readonly path: string;
  readonly size: number;
  readonly onProgress: (bytes: number) => void;
}

/** What the phone does with one. Rejects with ERR_FILE when there is no such file. */
export interface Uploader {
  upload(
    id: string,
    path: string,
    url: string,
    headers: Readonly<Record<string, string>>,
    onProgress: (bytes: number) => void,
  ): Promise<{ readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string }>;
  cancelUpload(id: string): void;
}

/** Travels as the body of a request through whatever signs it, down to {@link sendingFiles}. */
export class FileBody {
  constructor(readonly file: FileUpload) {}
}

export const fileBody = (file: FileUpload): BodyInit => new FileBody(file) as unknown as BodyInit;

let uploads = 0;

/**
 * A `fetch` that also takes a {@link FileBody}. React Native's has no way to say
 * how much of a body went out, and reads the file into memory first.
 */
export function sendingFiles(fetchImpl: typeof fetch, uploader: Uploader | undefined): typeof fetch {
  return async (input, init) => {
    const body: unknown = init?.body;
    if (!(body instanceof FileBody)) return fetchImpl(input, init);
    if (uploader === undefined) throw new Error("This phone cannot upload files yet.");
    const signal = init?.signal;
    const aborted = (): Error => Object.assign(new Error("The request was cancelled."), { name: "AbortError" });
    if (signal?.aborted === true) throw aborted();
    uploads += 1;
    const id = String(uploads);
    const stop = (): void => {
      uploader.cancelUpload(id);
    };
    signal?.addEventListener("abort", stop);
    try {
      const answer = await uploader.upload(
        id,
        body.file.path,
        pageAddress(input as string),
        init?.headers as Record<string, string>,
        body.file.onProgress,
      );
      return new Response(answer.body, { status: answer.status, headers: answer.headers });
    } catch (error) {
      if (signal?.aborted) throw aborted();
      if ((error as { readonly code?: unknown }).code === "ERR_FILE") throw error;
      throw new TypeError("The server could not be reached.", { cause: error });
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  };
}
