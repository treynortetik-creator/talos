import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { Ulid } from './ids.ts'

// Only the onboarding measurements leave the computer. The optional install status is
// supplied by the local installer. The phone can observe it but cannot launch it.
export const ReadinessReport = z.object({
  claude: z.object({
    found: z.boolean(),
    tooOld: z.boolean().nullable(),
    install: z
      .object({
        phase: z.enum(['checking', 'installing', 'verifying', 'done', 'failed']),
        reason: z.string().max(200).nullable(),
      })
      .nullish(),
  }),
  account: z.object({
    signedIn: z.boolean().nullable(),
    planLabel: z.string().max(120).nullable(),
    problem: z.string().max(400).nullable(),
  }),
})
export type ReadinessReport = z.infer<typeof ReadinessReport>
// The installer's version check (up to 20 s) can precede the SDK account check (up to 25 s).
export const READINESS_ANSWER_MS = 55_000
export const READINESS_FEATURE = 'readiness/1'
export const ReadinessRequestFrame = ownerFrame('readiness.request', { request_id: Ulid })
export const ReadinessResponseFrame = frame('readiness.response', { request_id: Ulid, report: ReadinessReport })
