/** Health-issue text that lists jobs (by name, or by id when they have none): it ends on whole names, never in the middle of one (issue #1755). */

/** The longest health-issue text (the protocol's cap). */
export const HEALTH_TEXT_MAX = 200

/**
 * `head` + as many of `ids` as fit + `tail`. When some are left out the list ends "and N more". When none fit, `none` is the
 * whole text. An id is either named in full or counted, never cut.
 */
export function listIds(head: string, ids: string[], tail: string, none: string, max = HEALTH_TEXT_MAX): string {
  for (let k = ids.length; k > 0; k--) {
    const rest = ids.length - k
    const text = `${head}${ids.slice(0, k).join(', ')}${rest ? ` and ${rest} more` : ''}${tail}`
    if (text.length <= max) return text
  }
  return none.length <= max ? none : none.slice(0, max)
}

/** "10 jobs changed outside the app and are on hold: a, b and 8 more." (one: "1 job changed outside the app and is on hold: x."). */
export function heldJobsText(names: string[]): string {
  const n = names.length
  const head =
    n === 1 ? '1 job changed outside the app and is on hold' : `${n} jobs changed outside the app and are on hold`
  return listIds(`${head}: `, names, '.', `${head}.`)
}

export const cannotRunText = (ids: string[]): string =>
  listIds("Some jobs can't run on this computer: ", ids, '.', "Some jobs can't run on this computer.")

/** Jobs the scheduler can't read, then the runs it can't read: the jobs get at most 130 characters when both are listed. */
export function unreadableText(jobs: string[], runs: string[]): string {
  const runsText = (max: number) =>
    listIds(
      " Some scheduled runs can't be read either (",
      runs,
      '); the rest still run.',
      " Some scheduled runs can't be read either.",
      max,
    )
  if (!jobs.length) return runsText(HEALTH_TEXT_MAX + 1).trim()
  const first = listIds(
    "Some of your scheduler's jobs can't be read: ",
    jobs,
    '.',
    "Some of your scheduler's jobs can't be read.",
    runs.length ? 130 : HEALTH_TEXT_MAX,
  )
  return runs.length ? `${first}${runsText(HEALTH_TEXT_MAX - first.length)}` : first
}
