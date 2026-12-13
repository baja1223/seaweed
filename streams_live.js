import { pool } from "./streams_db.js";

export async function snapshotLive() {
  const { rows } = await pool.query(
    `SELECT id, user_id AS "userId", username, title, started_at AS "startedAt" FROM streams
     WHERE ended_at IS NULL AND (source IS NOT NULL OR user_id = $1)
     ORDER BY started_at DESC`,
    [process.env.OPERATOR_USER_ID ?? null]
  );
  const endpoint = process.env.MEDIA_CONTROL_URL;
  if (!endpoint) return { rows, live: rows };
  try {
    const response = await fetch(new URL("/v3/paths/list?itemsPerPage=10000", endpoint), {
      signal: AbortSignal.timeout(1500)
    });
    if (!response.ok) throw new Error("Media status unavailable.");
    const { items } = await response.json();
    const publishing = new Set((items || []).filter((path) => path.ready).map((path) => path.name));
    return { rows, live: rows.filter(({ id }) => publishing.has(id)) };
  } catch {
    return { rows, live: null };
  }
}
