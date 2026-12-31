import { thisPhone } from "./phone";
import { SignIns } from "./signIns";

/** One for the life of the app, whatever happens to the screens, and also when there are none (push/task.ts). */
export const thisSignIns = new SignIns(thisPhone);
