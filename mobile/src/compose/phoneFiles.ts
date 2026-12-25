import { nativeWrite, type MuuWriteModule } from "../../modules/muu-write";
import { DraftFiles } from "./draftFiles";
import type { Uploader } from "./fileBody";
import { MemoryWriting } from "./memoryWriting";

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

export const uploader = nativeWrite === undefined ? undefined : uploaderOf(nativeWrite);
