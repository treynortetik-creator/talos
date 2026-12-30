// `retry_attachment`: brings back an owner attachment whose download failed (see ../attachment-retry.ts).
import { retryAttachment } from '../attachment-retry.ts'
import { needStr, ok } from './common.ts'
import { NOT_FOR_WORKERS, type ToolRecord } from './define.ts'

export const retryAttachmentTool: ToolRecord = {
  name: 'retry_attachment',
  group: 'attachment',
  headless: false,
  ...NOT_FOR_WORKERS,
  liveOnly: true,
  description:
    'Try again to download an attachment the owner sent that could not be downloaded (the note in the message names its media_id). Answers with the file path, or why it still failed: then tell the owner.',
  inputSchema: {
    type: 'object',
    properties: { media_id: { type: 'string', description: 'The media_id named in the message note.' } },
    required: ['media_id'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    return ok(await retryAttachment(ctx, needStr(args, 'media_id', 64)))
  },
}
