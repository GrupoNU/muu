import { nativeWrite } from "../../modules/muu-write";
import { Arrivals } from "./arrivals";

/** What other apps ask this one to write. One for the life of the app: it may come before any screen. */
export const arrivals = new Arrivals(nativeWrite);
