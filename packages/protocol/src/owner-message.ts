// The owner's message as a row, built in ONE place. The relay builds it live (`message.stored`) and the app builds it from a
// stored frame replayed in a catch-up batch; a field added to the `message` frame is added here and reaches both.
import type { FrameOf } from './frames.ts'
import type { MessageT } from './models.ts'

/**
 * @param frame a `message` frame that passed the app->relay schema
 * @param stamp what the relay stamped on it: `created_at` is its `received_at`; `seq` is absent on a frame that has none
 */
export function ownerMessageFromFrame(
  frame: FrameOf<'message'>,
  stamp: { seq?: number; created_at: string },
): MessageT {
  return {
    id: frame.client_msg_id,
    thread_id: frame.thread_id,
    ...(stamp.seq !== undefined ? { seq: stamp.seq } : {}),
    author: 'owner',
    kind: 'text',
    format: 'plain',
    attachments: frame.attachments,
    via: frame.handsfree ? 'voice' : 'app',
    receipt: 'sent',
    created_at: stamp.created_at,
    text: frame.text,
    ...(frame.reply_to ? { reply_to: frame.reply_to } : {}),
    ...(frame.refs ? { refs: frame.refs } : {}),
    ...(frame.share_content ? { share_content: frame.share_content } : {}),
  }
}
