# L2: search on the phone (epic M10)

Plan: [L3-mobile-app-plan.md](L3-mobile-app-plan.md) M10. Canon:
[08-gmail-mobile-canon.md](../research/08-gmail-mobile-canon.md) §9.

## 1. What there was

- A box that searched the active account by words while they were typed, on the same list as the folder behind it: leaving it read the folder again from the top.
- In `@muu/core`, shared with the PWA: the grammar (`searchQuery`), what the server can answer of it (`searchFilter`), suggestions and the history (`searchSuggestions`), and the marked words (`snippet`). The app used none.
- The people of the account, in memory, for the recipients of a message (`compose/addressBook`).

## 2. How it works

- **Typing suggests; the search key, a suggestion or a filter searches.** So one search is one request, and nothing private goes out half written.
- **The text of the box is the whole search.** A filter writes its operator there and reads itself from there. No filter has a state of its own.
- **A search is a view of the list** (`state/view.ts`), so selecting, gestures, undo and what does not go well are those of every list. The list behind is set aside whole and comes back as it was, with what was done meanwhile already on it.
- **Which accounts.** The one on screen. From "All inboxes", every account that can be used; the screen says so.
- **What the server cannot answer.** Filters alone (unread, starred, with an attachment, dates) are searched over the account since migration 0028, and a session says so (`…/ns/search`, `filtersAlone`). An older server refuses, and so does this one for what can be true of nothing at all, such as a size. Then the search is made in the Inbox, and the screen says it and how to reach the rest. An operator that cannot be used is named, never dropped in silence.
- **Marks** come after the rows, in a request of their own: finding the words costs the server more than finding the messages. They are split into text and never read as HTML.
- **News from the server does not take a result away** because it was read: only what left where it was looked for goes.

## 3. The history

Ten for each account, in the phone's own encrypted storage. Only what was searched for goes in, not what was typed. It goes with the sign-in, when the server says to erase, and with "Clear". The demonstration keeps its own in memory.

## 4. Without a connection

The screen says that a search needs one, and searches when it is back. Slice S7 of [L2-mobile-store.md](L2-mobile-store.md) §12.1 answers from the phone instead: it plugs in at `MailSource.page`, for a view of kind `search`.

## 5. Acceptance

1. Suggestions of people, recent searches, labels and operators appear with no request, except the first time people are read.
2. From, To, Label, Attachment, Date and Unread write an operator, show their value and go away with a tap.
3. Operators typed by hand give the filter that the PWA sends.
4. Results come by page and across the account, without Spam and Trash; one tap includes them.
5. The matched words are marked, and markup in a message is shown as text.
6. The results of a search are never on screen under another text.
7. Nothing found, no connection, a server that fails and a search that cannot be answered each say something different, with what to do next.
8. Everything that can be done to a conversation can be done in the results, one or several.
9. A search is in no URL, route, log or message of an error.
10. Another account does not see the history of this one. After signing out it is not on the phone.
11. Leaving the search shows the list where it was, at once.
12. On the owner's phone: suggestions within a frame or two of the key, and the results drawn within 300 ms of the answer.

## 6. Left out, and why

- **Order by relevance** (canon 9.5): the server cannot page a list of conversations by it.
- **Kinds of attachment** (canon 9.3): the server has no index of the names of files.
- **Marks for a word found only in an address or in a file name**: the server marks the subject and the text.
