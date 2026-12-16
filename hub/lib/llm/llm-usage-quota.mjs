// Daily token quota for the shared LLM proxy, counted in SQLite `llm_usage` per subject and UTC
// day. Subjects are user emails, or `ip:<address>` for anonymous readers when that is enabled.
// Only token counts are stored; never prompts or answers.

/** UTC day, e.g. 2026-12-04. */
export const utcDay = (date = new Date()) => date.toISOString().slice(0, 10);

/** @param {import('node:sqlite').DatabaseSync} db */
export function createLlmUsageQuota(db) {
  const q = {
    get: db.prepare('SELECT tokens FROM llm_usage WHERE user = ? AND day = ?'),
    add: db.prepare('INSERT INTO llm_usage (user, day, tokens) VALUES (?, ?, ?) ON CONFLICT (user, day) DO UPDATE SET tokens = tokens + excluded.tokens'),
    purge: db.prepare('DELETE FROM llm_usage WHERE day < ?'),
  };
  return {
    /** Tokens used today by `subject`. */
    used: (subject, day = utcDay()) => Number(q.get.get(subject, day)?.tokens ?? 0),
    /** Record tokens used (input + output) by `subject`. */
    add(subject, tokens, day = utcDay()) {
      if (Number.isFinite(tokens) && tokens > 0) q.add.run(subject, day, Math.ceil(tokens));
    },
    /** Drop rows older than `keepDays` days. */
    purge(keepDays = 90) {
      return q.purge.run(utcDay(new Date(Date.now() - keepDays * 86400000))).changes;
    },
  };
}
