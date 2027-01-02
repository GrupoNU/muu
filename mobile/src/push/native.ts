/**
 * What the phone does with notices without any JavaScript, and what the app asks of it
 * (modules/muu-push). The private keys never come here.
 */
export interface NativeNotices {
  /** `none`: this app was built without. `play-services`: the phone does not have what brings them. */
  obstacle(): "none" | "play-services" | null;
  /** Which service of Apple's knows this app. Android has only one, and does not say. */
  platform?(): "apns" | "apns-sandbox";
  /** The name of this phone for whoever brings them. Asked for only when somebody wants notices. */
  token(): Promise<string>;
  forgetToken(): Promise<null>;
  /** The person lets this app show notices, by what the system says. */
  isAllowed(): boolean;
  /** The system asks, if it still does. {@link isAllowed} says the answer. */
  ask(): Promise<unknown>;
  openSettings(): void;

  /** Those of this phone, whoever made them. One that does not open is not here. */
  subscriptions(): Promise<readonly NativeSubscription[]>;
  /** With keys of its own, that never come here. `accounts`: {@link NativeAccount}s, as JSON. */
  create(signIn: string, accounts: string): Promise<{ readonly id: string; readonly p256dh: string; readonly auth: string }>;
  /** The server took the code of this one. Another that comes later is one that somebody kept, and is not. */
  proved(id: string): Promise<void>;
  describe(signIn: string, accounts: string): Promise<void>;
  notRevoked(signIn: string): Promise<void>;
  /** The keys of one. True when nothing is left. */
  erase(id: string): Promise<boolean>;
  /** Takes the notices of a sign-in off the screen. */
  clear(signIn: string): Promise<void>;
  /** Everything of a sign-in: keys, notices, channels, and what was done from them. True when nothing is left. */
  eraseSignIn(signIn: string): Promise<boolean>;
  /** The keys of a sign-in, and nothing else of it: from here nobody can say what arrives for it. Where who shows it sees the orders to erase, it is not needed. */
  hush?(signIn: string): Promise<void>;
  /** Whether the button archives or deletes, and from when somebody should look at the subscriptions (0: never). */
  configure(removal: "archive" | "delete", renewAt: number): void;

  /** Somebody has the app in front of them. */
  used?(): void;
  /**
   * Nobody did, nor did anything from a notice, in 90 days. Then its sessions have to end, and nothing is
   * done with them by itself. Only where subscriptions are renewed with the app closed.
   */
  isUnused?(): boolean;

  /**
   * When the phone has to say that the notices are about to stop, if nobody opened the app before. 0: never.
   * Only where they are renewed with the app in front.
   */
  remind?(at: number): Promise<void>;

  /** What was done from notices and nobody took yet, as JSON of {@link Act}. Only for the first engine that asks. */
  acts(): Promise<readonly string[]>;
  actDone(id: string): Promise<void>;
  /** How an answer goes, or that anything else `failed`. Those that end as a draft get a notice that opens it. */
  say(act: string, how: Outcome | "waiting"): Promise<void>;
  /** Something is left for when there is a connection: the phone calls then, although the app is closed. */
  setWaiting(isWaiting: boolean): void;
  /** iOS has no task of its own for JavaScript: it is told with "onWork", and asks here if there is something to do. Once each time. */
  takeWork?(): Promise<boolean>;
  workDone?(): Promise<void>;
  /** How many are not read in an account. iOS has one number for the whole app, and nobody else puts it. */
  unread?(signIn: string, account: string, count: number): Promise<void>;
  /** What a tap on a notice asks for, once. */
  opening(): { readonly signIn: string; readonly account: string; readonly email?: string | null; readonly draft?: string | null } | null;
  /** The person had these in front of them, or put them away. */
  seen(signIn: string, account: string, ids: readonly string[]): Promise<void>;

  addListener(event: "onToken" | "onVerification" | "onOpening" | "onWork", listener: () => void): { remove(): void };
}

export interface NativeSubscription {
  readonly id: string;
  readonly signIn: string;
  /** What the server sent there, for this phone to give it back. Null again once it did ({@link NativeNotices.proved}). */
  readonly code: string | null;
  /** The server said that the session is over. Only the server, asked, can be believed. */
  readonly isRevoked: boolean;
  /** Its server counts again from an earlier number, or somebody repeats what it sent. Nothing of it is shown, and another one has to take its place. */
  readonly isBehind: boolean;
}

export interface NativeAccount {
  readonly id: string;
  readonly server: string;
  readonly address: string;
  /** Something can be sent from it. */
  readonly canWrite: boolean;
}

/**
 * How an answer ended. As a draft: `late`, it could not leave in time; `check`, it would go to
 * somebody whom the notice did not show; `failed`. `over`: the person has it in their hands.
 */
export type Outcome = "sent" | "late" | "check" | "failed" | "over";

export interface Act {
  /** Always the same for the same act, however many times it is taken. */
  readonly id: string;
  readonly verb: "archive" | "delete" | "read" | "reply";
  readonly signIn: string;
  readonly account: string;
  /** Oldest first, as the notice had them. */
  readonly emails: readonly ActEmail[];
  readonly text?: string;
  readonly at: number;
}

export interface ActEmail {
  readonly id: string;
  readonly threadId: string;
  readonly mailboxIds: readonly string[];
  readonly receivedAt?: string;
}
