// The 0.2 user slot passes seq directly. The 0.3 user slot and the
// assistant slot pass a durable message ID scoped to this conversation.
export const messageActionSlots = [
  'conversation.chat.user.actions',
  'conversation.chat.user-actions',
  'conversation.chat.assistant-actions',
]

export function messageBoundary(snapshot, seq, messageId) {
  if (Number.isSafeInteger(seq) && seq >= 0) return seq
  if (!messageId) return undefined
  for (const node of snapshot?.views.get('chat')?.nodes.values() ?? []) {
    if ((node.kind === 'user' && node.data.messageId === messageId)
      || (node.kind === 'turn-tail' && node.data.closing?.finalNode?.messageId === messageId)) {
      // Use the event that owns this row. The end of the conversation may
      // already contain replies or later turns that the user did not select.
      const boundary = node.data.seq
      return Number.isSafeInteger(boundary) && boundary >= 0 ? boundary : undefined
    }
  }
}
