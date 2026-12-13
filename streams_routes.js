import { Router } from "express";
import { authorizeMedia, createClip, deleteClip, deleteRecording, endStream, getClip, listClips, listRecordings, listStreams, manageStreams, requireStreamer, setStreamRecording, startStream } from "./streams_controllers.js";
import { deleteFollow, getAudience, getFollow, postFollow, setAudience } from "./streams_audience.js";
import { deleteChatMessage, dismissAlert, endModerationStream, listModerationAlerts, listModerationAudit, listModerationLive, listModerationSuspended, setModerationSuspension } from "./streams_moderation.js";

const r = Router();
const handle = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const uuid = ":id([0-9a-f-]{36})";
const accountId = ":id([a-f0-9]{24})";

function requireOperator(req, res, next) {
  requireStreamer(req, res, () => {
    if (!req.operator) return res.status(403).json({ error: "Operator only." });
    next();
  });
}

function requireModerator(req, res, next) {
  requireStreamer(req, res, () => {
    if (!req.operator && !req.moderator) return res.status(403).json({ error: "Moderation only." });
    next();
  });
}

r.post("/stream/start", requireStreamer, handle(startStream));
r.post("/stream/end", requireStreamer, handle(endStream));
r.post("/stream/record", requireStreamer, handle(setStreamRecording));
r.get("/stream/manage", requireStreamer, handle(manageStreams));
r.get("/streams", handle(listStreams));
r.get("/moderation/live", requireModerator, handle(listModerationLive));
r.get("/moderation/alerts", requireModerator, handle(listModerationAlerts));
r.get("/moderation/audit", requireModerator, handle(listModerationAudit));
r.get("/moderation/suspended", requireModerator, handle(listModerationSuspended));
r.post("/moderation/alerts/:id/dismiss", requireModerator, handle(dismissAlert));
r.post("/moderation/messages/delete", requireModerator, handle(deleteChatMessage));
r.post("/moderation/streams/:id/end", requireModerator, handle(endModerationStream));
r.post("/moderation/users/:id/suspension", requireModerator, handle(setModerationSuspension));
r.get("/audience", requireOperator, handle(getAudience));
r.post("/audience", requireOperator, handle(setAudience));
r.get(`/follows/${accountId}`, handle(getFollow));
r.post(`/follows/${accountId}`, requireStreamer, handle(postFollow));
r.delete(`/follows/${accountId}`, requireStreamer, handle(deleteFollow));
r.get("/recordings", handle(listRecordings));
r.delete(`/recordings/${uuid}`, requireStreamer, handle(deleteRecording));
r.get("/clips", handle(listClips));
r.get(`/clips/${uuid}`, handle(getClip));
r.delete(`/clips/${uuid}`, requireStreamer, handle(deleteClip));
r.post("/clips", requireStreamer, handle(createClip));
r.post("/media/authorize", handle(authorizeMedia));

export default r;
