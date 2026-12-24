import { createContext, useContext, useEffect, useState } from "react";

/**
 * Which messages of a conversation have a WebView right now.
 *
 * Each one costs tens of megabytes, and somebody can open the thirty messages of
 * a long conversation. Only the few nearest to the screen have one; the others
 * keep their height, and get it back before they are seen again.
 */
export const MAX_WEB_VIEWS = 3;

/** The part of a view's ref that says where it is. */
export interface Place {
  readonly current: {
    measureInWindow(tell: (x: number, y: number, width: number, height: number) => void): void;
  } | null;
}

interface Watched {
  readonly place: Place;
  readonly tell: (near: boolean) => void;
  near: boolean;
}

export class Nearness {
  private readonly watched = new Set<Watched>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private height = 0;

  /** How tall the window is. The conversation tells it. */
  resize(height: number): void {
    this.height = height;
    this.changed();
  }

  watch(place: Place, tell: (near: boolean) => void): () => void {
    // The first ones do not wait for a measure: they are what was opened.
    const near = [...this.watched].filter((other) => other.near).length < MAX_WEB_VIEWS;
    const item: Watched = { place, tell, near };
    this.watched.add(item);
    tell(near);
    this.changed();
    return () => {
      this.watched.delete(item);
      this.changed();
    };
  }

  /** The conversation scrolled, or something in it changed size. */
  changed(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.look();
    }, 100);
  }

  private look(): void {
    if (this.height === 0) return;
    const measured: { readonly item: Watched; readonly distance: number }[] = [];
    const all = [...this.watched];
    let waiting = all.length;
    for (const item of all) {
      const done = (distance: number): void => {
        measured.push({ item, distance });
        waiting -= 1;
        if (waiting === 0) this.choose(measured);
      };
      if (item.place.current === null) done(Infinity);
      else {
        item.place.current.measureInWindow((_x, y, _width, height) => {
          done(Math.max(0, y - this.height, -(y + height)));
        });
      }
    }
  }

  private choose(measured: { readonly item: Watched; readonly distance: number }[]): void {
    const nearest = new Set(
      measured
        .filter(({ distance }) => distance <= this.height)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, MAX_WEB_VIEWS)
        .map(({ item }) => item),
    );
    // The ones that leave go first: never more than there can be.
    for (const wanted of [false, true]) {
      for (const { item } of measured) {
        if (nearest.has(item) !== wanted || item.near === wanted) continue;
        item.near = wanted;
        item.tell(wanted);
      }
    }
  }
}

const NearnessContext = createContext(new Nearness());
export const NearnessProvider = NearnessContext;
export const useNearnessChanged = (): (() => void) => {
  const nearness = useContext(NearnessContext);
  return () => {
    nearness.changed();
  };
};

/** Whether what is at `place` may have a WebView. */
export function useNear(place: Place): boolean {
  const nearness = useContext(NearnessContext);
  const [near, setNear] = useState(false);
  useEffect(() => nearness.watch(place, setNear), [nearness, place]);
  return near;
}
