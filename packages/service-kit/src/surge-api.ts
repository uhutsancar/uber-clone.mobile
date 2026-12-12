/**
 * Redis contract between the analytics worker (writer) and the pricing
 * service (reader), docs/spec/06 §7.3. All keys share the {an} hash tag.
 *   health: we = end of the last closed window (ms), fu = fresh until (ms), v = policy version
 *   surge:  m = multiplier in thousandths (> 1000 only), we = window end, v = policy version
 * A missing or expired health key means stale aggregates: pricing uses the base policy.
 */
export const SURGE_HEALTH_KEY = "{an}:health";
export const surgeKey = (category: string, cell: string) => `{an}:surge:${category}|${cell}`;
