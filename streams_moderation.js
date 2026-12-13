import { internalJson } from "./internal_token.js";
import { listSuspendedAccounts, setAccountSuspension } from "./internal_accounts.js";
import { audienceViewers } from "./streams_audience.js";
import { snapshotLive } from "./streams_live.js";
import { closeStreamById } from "./streams_controllers.js";
import {
  createAlert, getAlert, listAudit, listOpenAlerts, liveStreamIdFor, openAlertCounts, setAlertStatus, writeAudit
} from "./moderation_store.js";
import { pool } from "./streams_db.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function actor(req) {
  return {
    actorId: req.userId,
    actorUsername: req.username || "",
    actorKind: req.operator ? "operator" : "moderator"
  };
}

async function endLiveStreams(userId) {
  const { rows } = await pool.query(
    "SELECT id FROM streams WHERE user_id = $1 AND ended_at IS NULL",
    [userId]
  );
  for (const row of rows) {
    await closeStreamById(row.id, null);
  }
}

export async function listModerationLive(_req, res) {
  const snapshot = await snapshotLive();
  const live = Array.isArray(snapshot.live) ? snapshot.live : [];
  const counts = await openAlertCounts(live.map((stream) => stream.id));
  res.set("Cache-Control", "no-store").json({
    streams: live.map((stream) => ({
      id: stream.id,
      title: stream.title,
      userId: stream.userId,
      username: stream.username || "",
      viewers: audienceViewers(stream.id),
      startedAt: stream.startedAt,
      alerts: counts.get(stream.id) || 0
    }))
  });
}

export async function listModerationAlerts(_req, res) {
  res.set("Cache-Control", "no-store").json({ alerts: await listOpenAlerts() });
}

export async function listModerationAudit(_req, res) {
  res.set("Cache-Control", "no-store").json({ audit: await listAudit() });
}

export async function listModerationSuspended(_req, res) {
  res.set("Cache-Control", "no-store").json({ accounts: await listSuspendedAccounts() });
}

export async function dismissAlert(req, res) {
  if (!uuid.test(req.params.id || "")) return res.status(400).json({ error: "That alert was not found." });
  const alert = await setAlertStatus(req.params.id, "dismissed");
  if (!alert) return res.status(404).json({ error: "That alert is no longer open." });
  await writeAudit({ ...actor(req), action: "moderation.dismiss", target: alert.id, reason: alert.category });
  res.set("Cache-Control", "no-store").json({ alert });
}

export async function deleteChatMessage(req, res) {
  const messageId = typeof req.body?.messageId === "string" ? req.body.messageId : "";
  const room = typeof req.body?.room === "string" ? req.body.room.trim() : "";
  if (!messageId || !room) return res.status(400).json({ error: "Choose a chat message to delete." });
  const host = process.env.CHAT_HOST || "127.0.0.1";
  const port = process.env.CHAT_PORT || 4001;
  const { response } = await internalJson(`http://${host}:${port}/internal/messages/delete`, {
    method: "POST",
    body: { room, messageId }
  });
  if (!response.ok && response.status !== 404) {
    return res.status(502).json({ error: "Chat could not delete that message." });
  }
  let alert = null;
  if (typeof req.body?.alertId === "string" && uuid.test(req.body.alertId)) {
    alert = await setAlertStatus(req.body.alertId, "resolved");
  }
  await writeAudit({
    ...actor(req),
    action: "moderation.delete_message",
    target: messageId,
    reason: room
  });
  res.set("Cache-Control", "no-store").json({ ok: true, alert });
}

export async function endModerationStream(req, res) {
  const id = req.params.id || "";
  if (!uuid.test(id)) return res.status(400).json({ error: "Invalid stream ID." });
  const { rows: [existing] } = await pool.query("SELECT ended_at FROM streams WHERE id = $1", [id]);
  if (!existing || existing.ended_at) return res.status(404).json({ error: "That broadcast is not live." });
  const result = await closeStreamById(id, null);
  if (!result.stream) return res.status(404).json({ error: "Stream not found." });
  if (result.error === "encoder") {
    return res.status(502).json({ error: "Broadcast is closed to viewers. Retry if the encoder is still connected." });
  }
  if (result.error === "recording") {
    return res.status(502).json({ error: "The broadcast ended, but the recording is not ready yet. Retry in a few seconds." });
  }
  await writeAudit({
    ...actor(req),
    action: "moderation.end_stream",
    target: id,
    reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 240) : ""
  });
  res.set("Cache-Control", "no-store").json({ ok: true, id });
}

export async function setModerationSuspension(req, res) {
  const id = req.params.id || "";
  if (!/^[a-f0-9]{24}$/.test(id)) return res.status(400).json({ error: "That account was not found." });
  if (typeof req.body?.suspended !== "boolean") {
    return res.status(400).json({ error: "Say whether the account should be suspended." });
  }
  const account = await setAccountSuspension(id, req.body.suspended, req.body?.reason);
  if (account.suspended) await endLiveStreams(id);
  await writeAudit({
    ...actor(req),
    action: account.suspended ? "moderation.suspend" : "moderation.unsuspend",
    target: account.username || id,
    reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 240) : ""
  });
  res.set("Cache-Control", "no-store").json({ account });
}

export async function receiveIncident(req, res) {
  const body = req.body || {};
  const snippet = typeof body.snippet === "string" ? body.snippet : "";
  const category = typeof body.category === "string" ? body.category : "";
  const contentType = typeof body.contentType === "string" ? body.contentType : "";
  if (!snippet || !category || !contentType) return res.status(400).json({ error: "Incident is incomplete." });
  let streamId = typeof body.streamId === "string" ? body.streamId : "";
  if (!streamId) streamId = await liveStreamIdFor(body.userId) || "";
  const alert = await createAlert({
    streamId: streamId || null,
    userId: body.userId || null,
    username: body.username || "",
    contentType,
    category,
    severity: body.severity,
    snippet,
    messageId: body.messageId || null,
    room: body.room || null,
    autoAction: body.autoAction || null
  });
  res.status(201).json({ alert });
}

