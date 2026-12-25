import { nativeWrite, type MuuWriteModule } from "../../modules/muu-write";
import { DraftFiles } from "./draftFiles";
import type { Uploader } from "./fileBody";
import { MemoryWriting } from "./memoryWriting";
import { forgetPlace } from "./photoPlace";

/** What somebody is writing, on this phone. One for the life of the app. */
export const drafts = new DraftFiles(nativeWrite ?? new MemoryWriting());

const uploaderOf = (native: MuuWriteModule): Uploader => ({
  upload: async (id, path, url, headers, onProgress) => {
    const listener = native.addListener("onUpload", (event) => {
      if (event.id === id) onProgress(event.bytes);
    });
    try {
      return await native.upload(id, path, url, headers);
    } finally {
      listener.remove();
    }
  },
  cancelUpload: (id) => {
    native.cancelUpload(id);
  },
});

/** Takes the place out of our copy of a photo. Without the native half there are no files. */
export async function forgetPlaceOf(path: string, type: string): Promise<boolean> {
  const native = nativeWrite;
  if (native === undefined) return true;
  return forgetPlace(
    {
      size: await native.size(path),
      search: async (texts) => {
        const flat = await native.search(path, texts);
        return flat.flatMap((which, index) => (index % 2 === 0 ? [[which, flat[index + 1] ?? 0] as const] : []));
      },
      read: (at, length) => native.read(path, at, length),
      write: (at, bytes) => native.write(path, at, bytes),
    },
    type,
  );
}

export const uploader = nativeWrite === undefined ? undefined : uploaderOf(nativeWrite);
