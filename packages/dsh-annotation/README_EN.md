# Selection Quotes and Notes

[简体中文](README.md)

`@eduwork/dsh-annotation` is an optional DSH plugin. Select text in a completed response, add a note, see non-invasive inline highlights and floating number badges on the quoted span alongside numbered badges below the source response, jump directly back to any annotated span with a brief active pulse, and send annotations with your question. References, draft persistence, and submission use native DSH mechanisms.

## Installation

Choose “Add plugin” on the EduWork Plugins page, enter `@eduwork/dsh-annotation`, install and enable it. Disable or remove it on the same page. Other compatible DSH clients can also install this independent npm package through their plugin manager.

Requires a DSH client providing the official Chat view and composer extensions (`>=0.2.1-rc.2 <0.3.0-0`). Numbered buttons above sent bubbles require EduWork's `conversation.chat.user.decorate` extension seat. Clients without it independently render quote cards through official user-text slots; native text surfaces such as queued messages also use these cards.

Version 0.1.2 supports DSH `0.2.2-rc.1` and extends its native text-interaction surface with Quote, Annotate and optional side chat in one toolbar. Native quotes and annotations can coexist across editing, Undo and draft restoration. Older hosts retain the existing selection adapter.

The host owns selection and basic quotes; annotations use its native draft and submission APIs. This plugin adds per-excerpt comments, numbering and editing. On newer hosts, selected visible text comes from the official projection. Sent-annotation detail placement and outside-pointer dismissal reuse official UI primitives. Existing messages, comment payloads and source numbers remain compatible; the plugin does not maintain a separate conversation or draft store.

## Usage

1. Select text in the final response of a completed turn and choose “Annotate” in the floating toolbar.
2. Write a note (optional), then click “Add to message” or press Enter; Shift+Enter inserts a newline. During IME composition, Enter confirms the candidate only; press Enter again after composition to add the note.
3. Quoted text inside the source response is highlighted verbatim via the CSS Custom Highlight API (falling back to non-mutating overlay rectangles when `CSS.highlights` is absent), with floating inline number badges anchored to `Range.getClientRects()`. Numbered annotations also appear below the source response, while the composer retains its native references and shows “N annotations”. Clicking an inline badge, bottom badge, composer reference chip, “Jump to source” in a preview, or a sent annotation card smoothly scrolls the source span into view and pulses the active highlight.
4. Add more annotations and send them together with your question, or send annotations alone. Pending draft counts clear after submission while sent annotations retain inline highlights and source jump-back on loaded replies.
5. Sent messages show “Annotation 1, 2…” above the bubble. Hover, click, or focus a number to view its quote and note and jump back to the source reply. The bubble displays only the question; annotation-only messages create no empty bubble.

References are saved with the draft and can be mixed with ordinary text and file references. Reloading restores pending annotations and source numbers. Numbers follow the current composer order; deletion and native Undo update both views. Sending uses the client's native flow, so queueing or steering into a running turn follows your settings.

Editing a note preserves other composer content. Cancel keeps the original note, and changing focus does not dismiss an unfinished edit. If the reference changed or the composer is in command/submission mode, editing or deletion is rejected and your input stays available for retry. Read-only previews close on outside clicks, window changes, or Escape.

If the composer cannot accept a reference yet, the editor keeps the quote and note for retry. Floating controls follow the selected text as you scroll and as the layout changes, for example when an image loads.

## Scope

The optional side-chat plugin also accepts selections from intermediate and streaming assistant text without waiting for the turn to finish. These selections offer only the side-chat action; ordinary annotation badges still bind to completed final responses. Live excerpts never invent message IDs or change the submission protocol.

Since `0.1.1`, the selection toolbar supports optional extensions. Separately install and enable `@eduwork/dsh-side-chat@0.1.0` to add “Ask in side chat”: the quote becomes an unsent annotation in that chat's composer, available for editing, deletion or further selections without changing the source draft. Side chat requires compatible APIs starting in DSH `0.2.1-rc.3`. Both packages can be enabled or disabled independently; annotation retains its existing functionality when installed alone.

- Verbatim inline highlights and floating number badges never mutate DSH's React or Markdown DOM. Pending and sent annotations resolve strictly inside their source `[data-chat-node-key]` row with deterministic `context.before` / `context.after` disambiguation for duplicate quotes. No idle timers or observers run when no annotations exist, and overlays stay clear of window drag regions and inputs.
- Pending numbers appear below the source response. Sent annotations are reconstructed from a structured prefix in the user message and displayed above that message's bubble, without a separate annotation database.
- New annotations target final responses of completed turns in official Chat, not streaming content, tool output, user input, or sidebar files.
- Quotes are complete snapshots. New references also retain source message IDs and up to 320 visible characters before and after the selection, without implying access to the full source. Quotes remain viewable and sendable when the source is not loaded. Older references without source metadata stay compatible; existing Markdown quote messages remain unchanged.

## Development

```sh
node scripts/packages/manage.mjs install dsh-annotation
node scripts/packages/manage.mjs check dsh-annotation
```

The plugin adds UI through official `conversation.chat.turnTail`, `conversation.input.left`, and `conversation.input.overlay` slots. Pending notes and their order come from public `InputState.occurrences`; editing and deletion use revision-guarded native input span operations, without changing Lexical directly or replacing the entire draft. `src/client/draft.js` isolates reference-coordinate conversion and source resolution through public Chat snapshots.

The rc.1 public `InputState` omits native Quote spans. Editing/deleting an annotation therefore reads the input facade’s `draftSnapshot` getter, verifies that its text and references match the live state, and translates the coordinates. This getter is not yet part of the upstream public `SessionInput` type contract: it is a narrow adapter to recheck on upgrades. Missing or inconsistent snapshots reject the edit and preserve the draft. The plugin does not inspect editor internals or browser storage.

Selection reads the official Chat row's `data-chat-node-key` to identify its message and uses DOM Range to capture bounded surrounding text in that row. There is no message DOM rewriting or global text matching. Hosts with different Chat row markup must revalidate this adapter rather than guess the source.

On submission, the reference codec emits versioned intermediate fragments. The host's `agent/pre-step` hook gathers them within each user message into one fixed prompt, `<eduwork-response-annotations>` JSON, and the question body. Role, message ID, attachments, and native Queue/Steer behavior are preserved. JSON escapes XML boundaries and native reference symbols; selections and context are explicitly quoted source material. Retries do not wrap an envelope twice.

The official Agent persists the content returned by `agent/pre-step` in conversation history; it is not confined to a temporary model request. The renderer projects message text, restoring numbers, quotes, notes, and context from the message itself without a second store. Unknown versions, unknown fields, malformed data, and code examples remain visible instead of silently dropping data. `src/protocol.js` implements the shared send/display protocol. Native text cards use `uiConversation.userText` and `conversation.user.text.node`, retaining compatibility with older test messages.

`scripts/patch-chat-user-content-runtime.mjs` adds a generic decoration seat to a copy of the pinned Runtime and records the patch in the build receipt. It contains no annotation logic and falls back to native rendering when the plugin is disabled; native components retain ownership of body text, attachments, and message actions. The patch verifies the package version and file SHA-256. Upstream changes stop assembly and require re-evaluation or removal rather than bypassing verification. Unpatched official clients use the card fallback above. Retire this patch when upstream provides an equivalent extension seat.

Primary license: Mulan PSL v2; historical MIT code and scope are described in [LICENSING.md](LICENSING.md).
