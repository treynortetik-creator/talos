// Stamps for the tests of the frame handlers (src/lib/socket-frames-*.ts).
export const STAMP = (seq: number) => ({
  relay: { seq, received_at: new Date(Date.UTC(2026, 9, 31, 12, 0)).toISOString() },
})
export const AT = new Date(Date.UTC(2026, 9, 31, 12, 0)).toISOString()
