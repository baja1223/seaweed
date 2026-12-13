import "dotenv/config";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import http from "http";
import { verifyAccess } from "./common_jwt.js";
import { createRedis, pushMessage, getHistory, removeMessage } from "./chat_history.js";
import { accountIsSuspended } from "./internal_accounts.js";
import { internalAuthorized, internalJson } from "./internal_token.js";
import { inspectText, reviewBurst } from "./moderation_rules.js";
import { assertProductionSecrets, err, log, requireEnv } from "./Common Utilities.js";

requireEnv(["REDIS_URL", "JWT_ACCESS_SECRET"]);
assertProductionSecrets();

const PORT = Number(process.env.CHAT_PORT || 4001);
const redis = await createRedis(process.env.REDIS_URL);

// naive in-memory room registry: { room => Set<socket> }
const rooms = new Map();

function joinRoom(ws, room) {
  if (!rooms.has(room)) rooms.set(room, new Set());
  rooms.get(room).add(ws);
  ws._room = room;
}

function leaveRoom(ws) {
  if (!ws._room) return;
  const set = rooms.get(ws._room);
  if (set) set.delete(ws);
  ws._room = null;
}

function broadcast(room, payload) {
  const set = rooms.get(room);
  if (!set) return;
  for (const sock of set) {
    if (sock.readyState === sock.OPEN) {
      sock.send(JSON.stringify(payload));
    }
  }
}

const bursts = new Map();

async function reportIncident(incident) {
  const host = process.env.STREAMS_HOST || "127.0.0.1";
  const port = process.env.STREAMS_PORT || 4002;
  const { response } = await internalJson(`http://${host}:${port}/internal/moderation/incidents`, {
    method: "POST",
    body: incident
  });
  if (!response.ok) throw new Error(`incident ${response.status}`);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => {
      chunks.push(chunk);
      if (Buffer.concat(chunks).length > 8000) reject(new Error("body too large"));
    });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); }
      catch (error) { reject(error); }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "chat" }));
    return;
  }
  if (req.method === "POST" && req.url === "/internal/messages/delete") {
    if (!internalAuthorized(req.headers["x-internal-token"])) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const body = await readJson(req);
      const room = typeof body.room === "string" ? body.room : "";
      const messageId = typeof body.messageId === "string" ? body.messageId : "";
      if (!room || !messageId) {
        res.writeHead(400);
        res.end();
        return;
      }
      const removed = await removeMessage(redis, room, messageId);
      if (removed) broadcast(room, { type: "delete", room, messageId });
      res.writeHead(removed ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: removed }));
    } catch {
      res.writeHead(400);
      res.end();
    }
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server });

wss.on("connection", async (ws, req) => {
  try {
    // Expect: ws://host:4001?room=<room>&token=<JWT>
    const params = new URL(req.url, `http://${req.headers.host}`).searchParams;
    const room = params.get("room");
    const token = params.get("token");
    if (!room || !token) return ws.close(1008, "room and token required");

    const decoded = verifyAccess(token); // throws if invalid
    const displayName = typeof decoded.displayName === "string" ? decoded.displayName.replace(/\s+/g, " ").trim().slice(0, 40) : "";
    ws._user = { id: decoded.sub, username: decoded.username, displayName: displayName || decoded.username };
    joinRoom(ws, room);

    ws.on("message", async (buf) => {
      let text = "";
      try { text = buf.toString(); } catch { return; }
      text = text.replace(/\s+/g, " ").trim();
      if (!text) return;
      try {
        if (await accountIsSuspended(ws._user.id)) {
          ws.send(JSON.stringify({ type: "error", error: "This account is suspended." }));
          return;
        }
      } catch {
        ws.send(JSON.stringify({ type: "error", error: "Chat is unavailable." }));
        return;
      }

      const burst = reviewBurst(bursts.get(ws._user.id), Date.now());
      bursts.set(ws._user.id, burst.recent);
      if (bursts.size > 1000) bursts.clear();
      const textFinding = inspectText(text);
      const finding = textFinding?.severity === "high" ? textFinding : (burst.finding || textFinding);
      const messageId = randomUUID();
      if (finding?.severity === "high") {
        try {
          await reportIncident({
            userId: ws._user.id,
            username: ws._user.username,
            contentType: "chat_message",
            category: finding.category,
            severity: "high",
            reason: finding.reason,
            snippet: finding.snippet || text.slice(0, 240),
            messageId,
            room,
            autoAction: "removed"
          });
        } catch (error) {
          log("[chat] could not store a safety alert", error?.message || error);
        }
        ws.send(JSON.stringify({ type: "removed", category: finding.category, reason: finding.reason }));
        return;
      }

      const msg = {
        id: messageId,
        type: "message",
        room,
        user: { id: ws._user.id, username: ws._user.username, displayName: ws._user.displayName },
        text,
        ts: Date.now()
      };
      await pushMessage(redis, room, msg);
      broadcast(room, msg);
      if (finding) {
        try {
          await reportIncident({
            userId: ws._user.id,
            username: ws._user.username,
            contentType: "chat_message",
            category: finding.category,
            severity: finding.severity,
            reason: finding.reason,
            snippet: text.slice(0, 240),
            messageId,
            room
          });
        } catch (error) {
          log("[chat] could not store a safety alert", error?.message || error);
        }
      }
    });

    ws.on("close", () => leaveRoom(ws));

    const history = await getHistory(redis, room);
    ws.send(JSON.stringify({ type: "history", data: history }));
  } catch {
    ws.close(1008, "invalid token");
  }
});

server.listen(PORT, process.env.LOCAL_BIND || undefined, () => log(`[chat] ws://localhost:${PORT}`));
server.on("error", (error) => {
  err("[chat] failed to listen", error.message);
  process.exit(1);
});
