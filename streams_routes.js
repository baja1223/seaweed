import { Router } from "express";
import { authorizeMedia, createClip, deleteClip, deleteRecording, endStream, getClip, listClips, listRecordings, listStreams, manageStreams, requireStreamer, setStreamRecording, startStream } from "./streams_controllers.js";
import { deleteFollow, getAudience, getFollow, postFollow, setAudience } from "./streams_audience.js";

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

r.post("/stream/start", requireStreamer, handle(startStream));
r.post("/stream/end", requireStreamer, handle(endStream));
r.post("/stream/record", requireStreamer, handle(setStreamRecording));
r.get("/stream/manage", requireStreamer, handle(manageStreams));
r.get("/streams", handle(listStreams));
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
