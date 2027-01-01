import { AppRegistry } from "react-native";

import { thisSignIns } from "../accounts/thisSignIns";
import { phoneMailOf } from "../mail/phoneMail";
import { thisPhonesSettings } from "../settings/thisPhone";
import { noticesOf } from "./noticesOf";
import { onWork } from "./onWork";

/**
 * What the phone runs when something was done from a notice, or was left for when there is a
 * connection. The screens may be there or not: it is the same engine and the same mail, and the
 * phone waits for this for less than half a minute. What is not done by then is on the disk.
 */
async function work(): Promise<void> {
  const notices = noticesOf(phoneMailOf(thisSignIns), thisPhonesSettings);
  // What cannot even be read is left for another time.
  const isLeft = (await notices?.work().catch(() => true)) ?? false;
  thisSignIns.notices?.setWaiting(isLeft);
}

// Android: modules/muu-push, Acting.kt.
AppRegistry.registerHeadlessTask("MuuPush", () => work);

// iOS: Work.swift.
if (thisSignIns.notices !== undefined) onWork(thisSignIns.notices, work);
