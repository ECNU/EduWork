# Message editing

[简体中文](README.md) | **English**

`@eduwork/dsh-message-edit` lets users change a message they already sent and resend it from there, like editing a message in the Codex App. After the edit is sent, the conversation continues from that message with the new content; the old messages and replies after it are no longer shown.

A DSH session log is append-only and cannot change in place, so the plugin uses DSH's native fork. It forks a new conversation just before the message, sends the edited message as the new conversation's next turn, and lets the new conversation take the original's place. The original is left unchanged and moved to the archive, where it can be restored. The plugin does not patch the DSH Runtime or UI bundles.

## Usage

A pencil button sits next to the copy button under each user message. Clicking it replaces the message bubble with an editor:

- Edit the text directly. Enter sends, Shift+Enter adds a line, Esc cancels. While an input method is choosing a candidate, Enter and Esc belong to it.
- The message's images and files are listed above the text and can be removed one by one. New files and images can be picked, pasted or dropped in. They upload to the current conversation first and are checked like the native composer's, so a refused file fails before any new conversation exists. With no text and no attachments left, sending is disabled.
- Conversations the message references (`@conversation`) stay referenced. The editor shows "Referenced conversations · …" under the text, matching the sent message. A reference is dropped when its text is changed, deleted or typed over. Whenever that cannot be told for certain the reference is dropped, so a reference the user removed is never sent.
- Once sent, the new conversation takes over: a title the user set is carried over, a pinned conversation stays pinned, anyone viewing the original moves to the new one, and the original is archived.

Particular cases:

- While a reply is generating, the pencil is unavailable and an open editor cannot send; both work again once the reply finishes or is stopped.
- A message merged into the running turn (a steered message) cannot be edited on its own. It joined the turn partway, possibly after tools had run, and a turn cannot be restarted from its middle. It has no pencil; when a user message started the turn, editing that message warns "This turn has N more message(s) sent mid-reply; sending replaces them too". A message queued during a reply for the next turn is not steered and can be edited as usual.
- When nothing precedes a conversation's first turn to fork at, its first message cannot be edited: if the turn starts the session log itself (as in a conversation imported from the DeepSeek website) the message has no pencil; otherwise (say the log opens with queued input only) sending says why and creates no conversation.
- Several messages of one conversation can be edited at once. When one edit is sent, drafts of messages the new conversation still has move to it, uploads in flight included; drafts of messages it no longer has close. One edit of a conversation is sent at a time; the other editors wait.
- Drafts and uploads survive scrolling the editor out of view and switching conversations.
- Subagent conversations get no pencil, nor does a Peer without fork, prompt or archive access (an edit archives the original conversation, which a live share's viewers may not). Nor does a message someone else sent in a shared conversation (DSH records its sender): an edit would resend it as the owner's.

The plugin does not undo file changes or other actions already carried out; the editor says so.

## Installation

In a compatible DSH client, open the Plugins page, add `@eduwork/dsh-message-edit`, install and enable it. It requires DSH `>=0.3.0-rc.1 <0.3.1-0`; this version is verified on the official `0.3.0-rc.1` and `0.3.0-rc.3` Runtimes. For DSH 0.2.2, use 0.1.0.

## Implementation

- **Host** (`src/index.js`, `src/remote.js`): the Typert Remote `eduworkMessageEdit/stageAttachments`. It re-stages attachments stored in the original conversation as upload receipts of the new conversation inside the Host, so their bytes never pass through the browser. As with DSH's own attachment reads, a stored reference is honoured within the caller's access to the conversations involved. The call reads from the original and writes to the new conversation, so access control checks both. Callers other than the owner can call it only when an access policy explicitly allows this method.
- **Client** (`src/client/`):
  - `index.jsx` forks, resends and replaces the original. The cut follows the rule the DSH Host applies when no cut is given (`fork-boundary.js`), and input queued before the cut is cleared before the send.
  - `editor.jsx` is the pencil and the editor.
  - `drafts.js` keeps drafts and uploads outside React, because DSH's chat list is virtualized and unmounts rows.
  - `mentions.js` follows the references to other conversations.

The pencil and the editor use two seats DSH gives user messages:

- The pencil is an entry in `conversation.chat.user-actions`, which DSH places after the copy button and tells the message id. Steered messages and messages not yet in the session log do not render this seat, so they have no pencil.
- The editor sits in the `conversation.chat.user.before` seat above the bubble. That seat is told the message's `source` and row kind, not its id; `source` is the very object in the message record, and the plugin finds the message by it. While editing, the seat's outer `[data-slot]` wrapper hides the bubble and action row after it.
- `conversation.chat.user.before` shows its first matching entry, trying entries by ascending priority. The editor's priority is 1000, so source decorations at the default priority come first; if a plugin decorates some kind of message, messages of that kind cannot be edited in place.

If DSH changes these contracts the browser acceptance fails; conversations themselves are unaffected.

## Development

Run in this package directory. Building and testing use the DSH 0.3 Runtime; first prepare `dist/dsh030-rc4` at the repository root as [DSH 0.3 plugin integration](../../docs/DSH-0.3.md) describes:

```sh
npm ci
export EDUWORK_MESSAGE_EDIT_RUNTIME=../../dist/dsh030-rc4
npm run check
```

The browser acceptance starts a separate DSH web app from that Runtime with a synthetic model and runs the main scenarios in headless Chromium:

- editing a middle message;
- generating, steered and queued messages;
- removing and adding attachments;
- a send that fails on a lost attachment, then succeeds once fixed;
- referencing other conversations;
- several editors;
- a pinned conversation with a title the user set;
- a reload afterwards.

It makes no live model requests and keeps the DSH data, HOME and default workspace inside its output directory. It needs a Chromium matching the `playwright-core` in this package's devDependencies:

```sh
node scripts/browser-test.mjs --output <new empty directory>
```
