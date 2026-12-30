# Spec L2: the list and triage on the phone (epic M7)

> **Status:** v1, built. The measurements of §4 (16) on a phone are pending. **Level:** L2.
> **Base:** `L3-mobile-app-plan.md` (M7, A-M3, P7), canon 08 §4, §5 and §7, canon 06 §2, and `L2-mobile-store.md` §8 and §12.1 for what comes under it.

## 1. What there is, and what is missing

| | There is | Missing |
|---|---|---|
| **Row** | Sender or participants, count, subject, preview, date, star, labels, attachment, company badge, large text | A mark for a muted conversation; when a snoozed one wakes |
| **Refresh** | Pull down | |
| **Selection** | Avatar and long press; archive, delete, read | Star, move, labels, snooze, mute, spam; select all |
| **Gestures** | One verb, archive, to both sides, and none where archiving means nothing | Two verbs to choose, one a side, with none among them |
| **Removing** | Archive and delete, both on the bar | Which of the two the gesture does; where the reader goes afterwards |
| **Archive** | In the Inbox and in the person's folders | From a search, a label or All mail |
| **Verbs** | Read, star, archive, delete | Move, labels, snooze, mute, spam and not spam: the menu of the reader names them and does nothing |
| **Undo** | Archive and delete | Everything |
| **A lost answer** | Archive and delete say the folder they go to, and nobody asks again: the row comes back although it may have left | Asking again, and believing the server afterwards |
| **Somebody else moved it** | A move takes the message out of wherever it is now | It stays where the other device put it (store §8.1) |
| **Where mail comes from** | `MailStore` calls the network in fifteen places | One interface, that the store of M6 implements too |

## 2. Decisions

| # | Decision | Why |
|---|---|---|
| ML-1 | **An action is a list of wishes**: which messages, and how they have to end up. Every wish can be asked for twice | Store §8.1. A phone loses answers every day |
| ML-2 | A wish names the messages the person saw. Mute is the exception: it is about the conversation | An answer that arrives later is not archived with the others |
| ML-3 | A move says where it leaves **from** and where it goes. The server refuses it when the message is in a third place, and that is an ending, not a failure | The last person who moved it wins |
| ML-4 | Snooze is asked for one time. If the answer is lost, `Snooze/get` says whether it is there before asking again | Asked for twice, a server up to 1.0 answers `forbidden` to the second |
| ML-5 | A failure to answer is asked again after 1 and 4 seconds, except erasing and waking, that asked for twice do something else. Then what was acted on goes back to how it was and is read again, wherever it is in the list, and the person is told that **nobody knows** whether it was done. That is not the same as a refusal, nor as a folder that is gone, and each has its words | Only until M6 keeps the action on the disk (S5) |
| ML-6 | Everything can be undone from the bar at the bottom, except erasing for good. Undoing is another list of wishes, taken from what each message was before | |
| ML-7 | Muting also archives what is in the Inbox | Canon 06 §2.2: a muted conversation is out of the Inbox. The server does it for what arrives |
| ML-8 | The gestures and "when removing" are of the phone. Where the reader goes afterwards is of the account, because the webmail has it already (`autoAdvance`) | Canon 08 §3.14 |
| ML-9 | Without a choice, both gestures do what "when removing" says | Canon 08 §5.4 |
| ML-10 | A gesture that means nothing for a row (archiving in Archive, muting without the capability) does not move the row | Better than a gesture that ends in an error |
| ML-12 | **One message can go to Trash without the rest of its conversation**, from the menu of that message. Deleting the conversation takes, as in Gmail, what is in the folder on the screen, and the bar says how many messages that was | It surprised the first person who used it |
| ML-13 | What is in Trash or in Spam is no part of a conversation seen from anywhere else. The reader says that there is some in Trash, and shows it if asked | If not, a message somebody has just deleted would go on being there |
| ML-14 | The bar counts messages when they moved, and conversations when they were only marked | It is what changed of each |
| ML-15 | What is painted is what the server said with the actions on their way on top, also for a page that comes later | Store §8.2, in memory |
| ML-16 | What went wrong has a line of its own in the bar. Of what was asked for only what was refused comes back, and the bar counts what was done | It may be of an action before the last one |
| ML-17 | The offer to undo lasts what it lasts, whatever screen is in front, and goes with the connection it was made through | It could be pressed minutes later, and undo something else |
| ML-18 | There is no Spam for one's own mail, in Sent nor in Drafts, and no Snooze in Spam nor in Trash | The filter of the server learns from what goes into Spam and what comes out |
| ML-11 | No new dependency. The settings of the phone go where the app already keeps small things (`expo-secure-store`) | |

## 3. One interface

`mobile/src/state/source.ts`. The list and the actions ask this, and nothing else. Today it is the network; epic M6 puts the store behind it.

```ts
interface MailSource {
  page(view, after: { row, position } | undefined, count): Promise<Page>;   // rows, newest first
  act(wishes, before): Acted;                    // on its way; `before`: the messages as the person saw them
  undo(id): Promise<Outcome> | undefined;        // the wishes that put it back, or nothing if there is no way
  again(view, rows): Promise<Map<key, Row | undefined>>;  // these conversations as they are now
}
interface Acted { id: ActionId; reversible: boolean; settled: Promise<Outcome> }
interface Outcome {
  refused: readonly string[];                    // the server did not want to
  missed: readonly string[];                     // another device moved them before, or they are gone
  folderGone: boolean;                           // refused because of where they had to go
  lost: boolean;                                 // nobody answered
}
```

- It differs from store §12.1 in one thing: `act` takes the wishes and not a verb. What a verb means for a row (which folder, which messages) is one function of `@muu/core` that both use, so the store does not decide it again. `before` is what §8.4 calls the same.
- `page` gets the last row, that is what the store looks for, and its position, that is what the network counts by.
- Which part of a conversation belongs to a view is `shownIn` (`state/view.ts`), pure, for whoever gives the rows.
- `settled` is there because the network can fail while the person looks. The store settles as soon as the action is on the disk.
- `watch`, `search`, `conversation` and `status` come with M6, that is who needs them.

What needs no phone is in `packages/core/src/mail/wishes.ts`: from a verb to its wishes, how a message looks with a wish done, the wishes that undo it, and asking the server for one.

## 4. Acceptance

**Wishes** (core, unit)
1. Each verb gives the same end asked for once or three times, with the answer lost before or after the server did it.
2. A message that another device moved meanwhile stays there, and the action does not count it as refused. One that is gone is no failure either.
3. The wishes of the undo leave every message as it was, one by one: which were read, starred, labelled, and in which folder each was.
4. Property: a message painted with a wish is what the server gives after doing it.

**List**
5. Two gestures, one for each side, with: archive, delete, read or unread, move, snooze, mute, none. They keep after closing the app. Move and snooze open their sheet, and the row comes back if it is closed.
6. Every verb of a gesture is also an accessible action of the row and is in the selection bar or its menu.
7. With several selected: read, star and mute decide once for all of them, as the web does.
8. Move offers every folder but the one it is in, and none that the system keeps for itself. Labels shows three states, and touches only what the person changed.
9. Spam takes the conversation to Spam; in Spam the verb is "Not spam", and it goes to Recibidos.
10. A snoozed conversation says when it wakes, can get another date, and can come back now.
11. Archiving works in search, in a label and in All mail for what is in the Inbox.
12. After archiving or deleting in the reader it goes where the account says: the list, the newer one or the older one.
13. A mailbox that is only for reading can put its mail in order: what it cannot do is send.

**Undo**
14. The bar says what was done and to how many, and undoes it, for every verb but erasing for good. A new action takes the place of the one before.
15. Undoing while the action has no answer yet waits for it.

**Smoothness** (P7)
16. Measured on the same emulator, with the same mail, before and after: frames late while scrolling, time to select a row, and memory. None gets worse by more than the noise of three runs. The numbers of a 32-bit phone with 2 GB are taken by whoever has one, with the same script.
17. Selecting a row draws again that row, and not the others.

## 5. Slices

| | What |
|---|---|
| **1** | `wishes.ts` in the core, with its tests against a server in memory |
| **2** | `source.ts`, and `MailStore` on top of it, with the verbs there are |
| **3** | The server takes a second snooze of the same message, and keeps where it came from |
| **4** | The other verbs: sheets for move, labels and snooze; selection bar and menus; undo for all |
| **5** | Gestures and settings; after removing |
| **6** | Measuring, before and after |
