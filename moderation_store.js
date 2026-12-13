import { randomUUID } from "node:crypto";
import { pool } from "./streams_db.js";
import { inspectText } from "./moderation_rules.js";

const alertColumns = `id, created_at AS "createdAt", stream_id AS "streamId", user_id AS "userId",
  username, content_type AS "contentType", category, severity, snippet, status,
  message_id AS "messageId", room, auto_action AS "autoAction"`;

function cleanSnippet(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 240);
}

export async function createAlert(input) {
  const snippet = cleanSnippet(input.snippet);
  if (!snippet) return null;
  const row = {
    id: randomUUID(),
    streamId: input.streamId || null,
    userId: input.userId || null,
    username: String(input.username || "").slice(0, 32),
    contentType: String(input.contentType || "chat_message").slice(0, 40),
    category: String(input.category || "other").slice(0, 40),
    severity: input.severity === "high" ? "high" : "medium",
    snippet,
    messageId: input.messageId || null,
    room: input.room ? String(input.room).slice(0, 80) : null,
    autoAction: input.autoAction ? String(input.autoAction).slice(0, 40) : null
  };
  const { rows: [alert] } = await pool.query(
    `INSERT INTO moderation_alerts
       (id, stream_id, user_id, username, content_type, category, severity, snippet, message_id, room, auto_action)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING ${alertColumns}`,
    [row.id, row.streamId, row.userId, row.username, row.contentType, row.category, row.severity,
      row.snippet, row.messageId, row.room, row.autoAction]
  );
  await writeAudit({
    actorKind: "monitor",
    actorUsername: "Safety monitor",
    action: "monitor.flag",
    target: row.username || row.streamId || row.id,
    reason: `${row.category}: ${row.snippet}`
  });
  if (row.autoAction === "removed") {
    await writeAudit({
      actorKind: "monitor",
      actorUsername: "Safety monitor",
      action: "monitor.chat_removed",
      target: row.messageId || row.username,
      reason: row.category
    });
  }
  return alert;
}

export async function noteStreamText({ streamId, userId, username, title, description, category }) {
  const fields = [
    ["stream_title", title],
    ["stream_description", description],
    ["stream_category", category]
  ];
  const alerts = [];
  for (const [contentType, value] of fields) {
    const finding = inspectText(value);
    if (!finding) continue;
    const alert = await createAlert({
      streamId,
      userId,
      username,
      contentType,
      ...finding
    });
    if (alert) alerts.push(alert);
  }
  return alerts;
}

export async function writeAudit({ actorId = null, actorUsername = "", actorKind, action, target = "", reason = "" }) {
  const id = randomUUID();
  const { rows: [row] } = await pool.query(
    `INSERT INTO moderation_audit (id, actor_id, actor_username, actor_kind, action, target, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     RETURNING id, created_at AS "createdAt", actor_id AS "actorId", actor_username AS "actorUsername",
       actor_kind AS "actorKind", action, target, reason`,
    [id, actorId, String(actorUsername || "").slice(0, 32), actorKind, action,
      String(target || "").slice(0, 120), String(reason || "").slice(0, 240)]
  );
  return row;
}

export async function listOpenAlerts() {
  const { rows } = await pool.query(
    `SELECT ${alertColumns} FROM moderation_alerts
     WHERE status = 'open'
     ORDER BY CASE severity WHEN 'high' THEN 0 ELSE 1 END, created_at DESC
     LIMIT 100`
  );
  return rows;
}

export async function openAlertCounts(streamIds) {
  const ids = [...new Set((streamIds || []).filter(Boolean))];
  if (!ids.length) return new Map();
  const { rows } = await pool.query(
    `SELECT stream_id AS id, COUNT(*)::int AS count FROM moderation_alerts
     WHERE status = 'open' AND stream_id = ANY($1::text[]) GROUP BY stream_id`,
    [ids]
  );
  return new Map(rows.map((row) => [row.id, row.count]));
}

export async function getAlert(id) {
  const { rows } = await pool.query(`SELECT ${alertColumns} FROM moderation_alerts WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function setAlertStatus(id, status) {
  const { rows } = await pool.query(
    `UPDATE moderation_alerts SET status = $2 WHERE id = $1 AND status = 'open' RETURNING ${alertColumns}`,
    [id, status]
  );
  return rows[0] || null;
}

export async function listAudit() {
  const { rows } = await pool.query(
    `SELECT id, created_at AS "createdAt", actor_id AS "actorId", actor_username AS "actorUsername",
       actor_kind AS "actorKind", action, target, reason
     FROM moderation_audit ORDER BY created_at DESC LIMIT 80`
  );
  return rows;
}

export async function liveStreamIdFor(userId) {
  if (!userId) return null;
  const { rows } = await pool.query(
    "SELECT id FROM streams WHERE user_id = $1 AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1",
    [userId]
  );
  return rows[0]?.id || null;
}
