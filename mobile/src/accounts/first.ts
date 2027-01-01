import { phoneMailOf } from "../mail/phoneMail";
import { thisSignIns } from "./thisSignIns";

/**
 * Asks the phone who is on it, before there is any screen: the Keystore and the disk answer
 * while the first one is made, and not after it. Nothing is opened nor shown by this. If it
 * fails, whoever needs it asks again (PhoneMail.load).
 */
phoneMailOf(thisSignIns)
  .load()
  .catch(() => undefined);
