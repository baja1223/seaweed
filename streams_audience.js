import { WebSocket } from "ws";
import { signAccess, verifyAccess } from "./common_jwt.js";
import { createAudience } from "./bot_engagement.js";
import { addFollow, followState, followingCountMap, removeFollow } from "./follows.js";
import { snapshotLive } from "./streams_live.js";
import { log } from "./Common Utilities.js";

let audience;

function envEnabled() {
  const value = (process.env.BOT_ENGAGEMENT_ENABLED || "").trim().toLowerCase();
  if (!value) return true;
  return !["0", "false", "no", "off"].includes(value);
}

function numberEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function actorId(req) {
  const token = req.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return "";
  try {
    const decoded = verifyAccess(token);
    return typeof decoded.sub === "string" ? decoded.sub : "";
  } catch {
    return "";
  }
}

async function loadRoster() {
  const token = process.env.INTERNAL_API_TOKEN || "";
  if (!token) return [];
  const host = process.env.AUTH_HOST || "127.0.0.1";
  const port = process.env.AUTH_PORT || 4000;
  const response = await fetch(`http://${host}:${port}/internal/audience`, {
    headers: { "x-internal-token": token },
    signal: AbortSignal.timeout(2000)
  });
  if (!response.ok) return [];
  const body = await response.json();
  return (body.accounts || []).filter((account) => account?.id && account.username);
}

function connectChat(bot, room) {
  const token = signAccess({
    sub: bot.id,
    username: bot.username,
    displayName: bot.displayName || bot.username,
    operator: false
  });
  const host = process.env.CHAT_HOST || "127.0.0.1";
  const port = process.env.CHAT_PORT || 4001;
  const url = `ws://${host}:${port}/?room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`;
  const socket = new WebSocket(url);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error("chat timed out"));
    }, 4000);
    socket.once("open", () => {
      clearTimeout(timer);
      resolve({
        send(text) {
          if (socket.readyState === socket.OPEN) socket.send(text);
        },
        close() {
          socket.close();
        }
      });
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export function audienceViewers(id) {
  return audience?.viewers(id) || 0;
}

export function startAudience() {
  audience = createAudience({
    loadRoster,
    connect: connectChat,
    follow: (followerId, followeeId) => addFollow(followerId, followeeId),
    config: {
      enabled: envEnabled(),
      joinMin: numberEnv("BOT_JOIN_MIN_MS", 15000),
      joinMax: numberEnv("BOT_JOIN_MAX_MS", 90000),
      greetMin: numberEnv("BOT_GREET_MIN_MS", 2000),
      greetMax: numberEnv("BOT_GREET_MAX_MS", 8000),
      followMin: numberEnv("BOT_FOLLOW_MIN_MS", 3000),
      followMax: numberEnv("BOT_FOLLOW_MAX_MS", 12000),
      chatMin: numberEnv("BOT_CHAT_MIN_MS", 20000),
      chatMax: numberEnv("BOT_CHAT_MAX_MS", 70000)
    }
  });
  const tick = () => audience.poll(snapshotLive).catch((error) => log("[streams] audience", error?.message || error));
  void tick();
  const timer = setInterval(tick, 2000);
  timer.unref?.();
  return audience;
}

async function decorate(status) {
  const follows = await followingCountMap(status.accounts.map((account) => account.id));
  return {
    enabled: status.enabled,
    accounts: status.accounts.map((account) => ({
      username: account.username,
      displayName: account.displayName,
      bio: account.bio,
      avatarHue: account.avatarHue,
      watching: account.watching,
      follows: follows.get(account.id) || 0
    }))
  };
}

export async function getAudience(_req, res) {
  const status = audience?.status() || { enabled: envEnabled(), accounts: [] };
  res.set("Cache-Control", "no-store").json(await decorate(status));
}

export async function setAudience(req, res) {
  if (typeof req.body?.enabled !== "boolean") {
    return res.status(400).json({ error: "Say whether the live audience should be on." });
  }
  const enabled = audience ? audience.setEnabled(req.body.enabled) : req.body.enabled;
  const status = audience?.status() || { enabled, accounts: [] };
  res.set("Cache-Control", "no-store").json(await decorate({ ...status, enabled }));
}

export async function getFollow(req, res) {
  res.set("Cache-Control", "no-store").json(await followState(req.params.id, actorId(req)));
}

export async function postFollow(req, res) {
  await addFollow(req.userId, req.params.id);
  res.set("Cache-Control", "no-store").json(await followState(req.params.id, req.userId));
}

export async function deleteFollow(req, res) {
  await removeFollow(req.userId, req.params.id);
  res.set("Cache-Control", "no-store").json(await followState(req.params.id, req.userId));
}
