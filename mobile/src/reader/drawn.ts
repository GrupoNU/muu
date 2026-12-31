import type { MailFiles } from "./files";

/**
 * The pictures that an open conversation has in clear on the disk, for its WebViews. They go
 * when it is left, but one that another app is using (modules/muu-mail, ClearFiles.kt).
 */
export class Drawn {
  private readonly paths = new Set<string>();
  private isLeft = false;

  constructor(private readonly files: MailFiles) {}

  /** Also one that arrives when nobody is there any more. */
  add(path: string): void {
    if (this.isLeft) this.release(path);
    else this.paths.add(path);
  }

  /** The way back, for whoever arrives twice at the same screen. */
  enter(): void {
    this.isLeft = false;
  }

  leave(): void {
    this.isLeft = true;
    for (const path of this.paths) this.release(path);
    this.paths.clear();
  }

  private release(path: string): void {
    // What does not go now goes with the next cleaning.
    this.files.release(path).catch(() => undefined);
  }
}
