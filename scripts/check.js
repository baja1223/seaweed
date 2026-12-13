import { spawn } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import "./standby.test.js";
import "./bots.test.js";
import "./moderation.test.js";

const authUrl = process.env.AUTH_URL || "http://127.0.0.1:4000";
const chatHealthUrl = process.env.CHAT_HEALTH_URL || "http://127.0.0.1:4001";
const chatUrl = process.env.CHAT_URL || "ws://127.0.0.1:4173/ws";
const streamsUrl = process.env.STREAMS_URL || "http://127.0.0.1:4002";
const contentUrl = process.env.CONTENT_URL || "http://127.0.0.1:4003";
const frontendUrl = process.env.FRONTEND_URL || "http://127.0.0.1:4173";

const stamp = Date.now().toString(36);
const user = {
  username: `demo${stamp}`.slice(0, 32),
  email: `demo${stamp}@example.com`,
  password: "Demo123!"
};

function fail(message) {
  console.error(`FAIL ${message}`);
  process.exitCode = 1;
}

async function json(url, options) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = text; }
  }
  return { response, body };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function checkHealth() {
  for (const [name, url] of [
    ["auth", `${authUrl}/health`],
    ["chat", `${chatHealthUrl}/health`],
    ["streams", `${streamsUrl}/health`],
    ["content", `${contentUrl}/health`],
    ["frontend", `${frontendUrl}/health`]
  ]) {
    const { response, body } = await json(url);
    assert(response.ok && body?.ok === true && body.service === name, `${name} health: ${response.status} ${JSON.stringify(body)}`);
    console.log(`ok  ${name} health`);
  }
}

async function checkAuth() {
  const registered = await json(`${frontendUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(user)
  });
  assert(registered.response.status === 201, `register ${registered.response.status} ${JSON.stringify(registered.body)}`);
  assert(registered.body.accessToken && registered.body.refreshToken, "register did not return tokens");
  assert(registered.body.user?.operator === false, "a public signup was marked as the operator");
  assert(registered.body.user?.moderator === false, "a public signup was marked as a moderator");
  console.log("ok  register via frontend proxy");

  const loggedIn = await json(`${authUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ emailOrUsername: user.email, password: user.password })
  });
  assert(loggedIn.response.ok && loggedIn.body.accessToken, `login ${loggedIn.response.status}`);
  console.log("ok  login");

  const profile = await json(`${frontendUrl}/api/auth/profile`, {
    headers: { Authorization: `Bearer ${loggedIn.body.accessToken}` }
  });
  assert(profile.response.ok && profile.body.user?.username === user.username, `profile ${profile.response.status} ${JSON.stringify(profile.body)}`);
  assert(profile.body.user?.moderator === false && profile.body.user?.suspended === false, "a public profile was marked as a moderator or suspended");
  console.log("ok  profile");
  return loggedIn.body.accessToken;
}

async function checkStreams(token) {
  const started = await json(`${streamsUrl}/api/stream/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ title: `Local ${stamp}`, source: "browser" })
  });
  assert(started.response.status === 201 && started.body.streamKey, `start stream ${started.response.status} ${JSON.stringify(started.body)}`);
  console.log("ok  stream start returned a key");

  const listed = await json(`${frontendUrl}/api/streams`);
  assert(listed.response.ok && !listed.body.streams?.some((stream) => stream.id === started.body.id), "a browser stream was listed before anything was publishing");
  console.log("ok  unpublished browser stream stays off the list");

  const denied = await json(`${frontendUrl}/api/stream/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ title: `Not operator ${stamp}` })
  });
  assert(denied.response.status === 403, `public OBS start should be forbidden, got ${denied.response.status}`);
  console.log("ok  public account cannot start an operator stream");
  return started.body;
}

async function checkOperator() {
  const username = process.env.OPERATOR_USERNAME || "operator";
  const password = process.env.OPERATOR_PASSWORD || "operator-local-change-me";
  const loggedIn = await json(`${frontendUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ emailOrUsername: username, password })
  });
  assert(loggedIn.response.ok && loggedIn.body.user?.operator === true, `operator login ${loggedIn.response.status} ${JSON.stringify(loggedIn.body)}`);
  const byEmail = await json(`${frontendUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: process.env.OPERATOR_EMAIL || "operator@example.com", password })
  });
  assert(byEmail.response.ok && byEmail.body.user?.operator === true, `operator email login ${byEmail.response.status}`);
  const mixedCase = username.slice(0, 1).toUpperCase() + username.slice(1);
  const byCase = await json(`${frontendUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: mixedCase, password })
  });
  assert(byCase.response.ok, `operator case-insensitive login ${byCase.response.status} ${JSON.stringify(byCase.body)}`);
  const missing = await json(`${frontendUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ emailOrUsername: `nobody-${stamp}`, password: "not-a-real-password" })
  });
  assert(missing.response.status === 401 && missing.body.reason === "no_such_user", `missing user ${missing.response.status} ${JSON.stringify(missing.body)}`);
  assert(!JSON.stringify(missing.body).includes(password), "a missing-user response included the operator password");
  const wrong = await json(`${frontendUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ emailOrUsername: username, password: "not-the-password" })
  });
  assert(wrong.response.status === 401 && wrong.body.reason === "wrong_password", `wrong password ${wrong.response.status} ${JSON.stringify(wrong.body)}`);
  assert(!JSON.stringify(wrong.body).includes(password), "a wrong-password response included the operator password");
  const started = await json(`${frontendUrl}/api/stream/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${loggedIn.body.accessToken}` },
    body: JSON.stringify({ title: `Operator ${stamp}` })
  });
  assert(started.response.status === 201 && started.body.streamKey && started.body.record === true, `operator stream ${started.response.status} ${JSON.stringify(started.body)}`);
  const listed = await json(`${frontendUrl}/api/streams`);
  assert(!listed.body.streams?.some((stream) => stream.id === started.body.id), "operator stream was listed before the encoder connected");
  console.log("ok  operator login and unpublished stream stays offline");
  return { token: loggedIn.body.accessToken, userId: String(loggedIn.body.user.id), stream: started.body };
}

function connectChat(token, room) {
  const messages = [];
  const url = new URL(chatUrl);
  url.searchParams.set("room", room);
  url.searchParams.set("token", token);
  const socket = new WebSocket(url);
  let waiter = null;
  socket.addEventListener("message", (event) => {
    messages.push(JSON.parse(event.data));
    if (waiter?.predicate(messages)) {
      const resolve = waiter.resolve;
      waiter = null;
      resolve(messages);
    }
  });
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("websocket connect timeout")), 5000);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("websocket error"));
    });
  });
  function until(predicate, timeoutMs = 5000) {
    if (predicate(messages)) return Promise.resolve(messages);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiter = null;
        reject(new Error(`timed out; saw ${JSON.stringify(messages)}`));
      }, timeoutMs);
      waiter = {
        predicate,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        }
      };
    });
  }
  return { socket, opened, until, messages };
}

async function checkChat(token) {
  const room = `room-${stamp}`;
  const first = connectChat(token, room);
  await first.opened;
  await first.until((messages) => messages.some((payload) => payload.type === "history"));
  first.socket.send(`hello-${stamp}`);
  const echoed = await first.until((messages) => messages.some((payload) => payload.type === "message" && payload.text === `hello-${stamp}`));
  assert(echoed.at(-1).user?.username === user.username, "broadcast missing username");

  const second = connectChat(token, room);
  await second.opened;
  const replay = await second.until((messages) => messages.some((payload) => payload.type === "history" && payload.data?.some((item) => item.text === `hello-${stamp}`)));
  assert(replay.some((payload) => payload.type === "history" && payload.data.some((item) => item.text === `hello-${stamp}`)), "history did not include the first message");

  const live = second.until((messages) => messages.some((payload) => payload.type === "message" && payload.text === `again-${stamp}`));
  first.socket.send(`again-${stamp}`);
  await live;
  first.socket.close();
  second.socket.close();
  console.log("ok  chat broadcast and history via /ws");
}

async function checkModeration(token, operator) {
  const password = process.env.MODERATOR_PASSWORD || "moderator-local-change-me";
  const username = process.env.MODERATOR_USERNAME || "moderator";
  const email = process.env.MODERATOR_EMAIL || "moderator@example.com";
  const loggedIn = await json(`${frontendUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ emailOrUsername: username, password })
  });
  assert(loggedIn.response.ok && loggedIn.body.user?.moderator === true && loggedIn.body.user?.operator === false, `moderator login ${loggedIn.response.status}`);
  assert(!JSON.stringify(loggedIn.body).includes(password), "moderator login response includes the password");
  const again = await json(`${frontendUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  assert(again.response.ok && String(again.body.user?.id) === String(loggedIn.body.user.id), "moderator seed created a second account");
  const profile = await json(`${frontendUrl}/api/auth/profile`, { headers: authHeaders(loggedIn.body.accessToken, false) });
  assert(profile.body.user?.moderator === true && profile.body.user?.suspended === false, "moderator profile is wrong");
  assert(!JSON.stringify(profile.body).includes(password), "moderator profile includes the password");
  const modToken = loggedIn.body.accessToken;

  const denied = await json(`${frontendUrl}/api/moderation/alerts`, { headers: authHeaders(token, false) });
  assert(denied.response.status === 403, `public alerts ${denied.response.status}`);
  const deniedLive = await json(`${frontendUrl}/api/moderation/live`, { headers: authHeaders(token, false) });
  assert(deniedLive.response.status === 403, `public live monitor ${deniedLive.response.status}`);
  const missing = await json(`${frontendUrl}/api/moderation/alerts`);
  assert(missing.response.status === 401, `anonymous alerts ${missing.response.status}`);
  const before = await json(`${frontendUrl}/api/audience`, { headers: authHeaders(operator.token, false) });
  const audienceDenied = await json(`${frontendUrl}/api/audience`, {
    method: "POST",
    headers: authHeaders(modToken),
    body: JSON.stringify({ enabled: false })
  });
  assert(audienceDenied.response.status === 403, `moderator audience ${audienceDenied.response.status}`);
  const after = await json(`${frontendUrl}/api/audience`, { headers: authHeaders(operator.token, false) });
  assert(after.body.enabled === before.body.enabled, "a moderator changed the live audience");
  const operatorAlerts = await json(`${frontendUrl}/api/moderation/alerts`, { headers: authHeaders(operator.token, false) });
  assert(operatorAlerts.response.ok, `operator alerts ${operatorAlerts.response.status}`);

  const viewer = await json(`${frontendUrl}/api/auth/profile`, { headers: authHeaders(token, false) });
  const userId = String(viewer.body.user.id);
  const managed = await json(`${frontendUrl}/api/stream/manage`, { headers: authHeaders(token, false) });
  for (const stream of managed.body.streams || []) {
    if (stream.source === "browser") await endBroadcast(token, stream.id);
  }

  const title = `selling cocaine ${stamp}`;
  const started = await json(`${frontendUrl}/api/stream/start`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ title, source: "browser", record: false })
  });
  assert(started.response.status === 201 && started.body.id, `flagged stream ${started.response.status} ${JSON.stringify(started.body)}`);
  let titleAlert;
  await waitUntil("title alert", async () => {
    const listed = await json(`${frontendUrl}/api/moderation/alerts`, { headers: authHeaders(modToken, false) });
    titleAlert = (listed.body.alerts || []).find((alert) => alert.streamId === started.body.id && alert.contentType === "stream_title");
    return titleAlert?.category === "illegal" && titleAlert.severity === "high" && titleAlert.snippet?.includes("cocaine") && titleAlert.status === "open";
  });

  const room = `safety-${stamp}`;
  const sockets = [];
  const chat = connectChat(token, room);
  sockets.push(chat.socket);
  try {
    await chat.opened;
    await chat.until((messages) => messages.some((payload) => payload.type === "history"));
    chat.socket.send(`selling cocaine ${stamp}`);
    await chat.until((messages) => messages.some((payload) => payload.type === "removed"), 8000);
    const other = connectChat(token, room);
    sockets.push(other.socket);
    await other.opened;
    const replay = await other.until((messages) => messages.some((payload) => payload.type === "history"));
    const history = replay.find((payload) => payload.type === "history");
    assert(!history.data?.some((item) => String(item.text || "").includes("cocaine")), "a removed chat message stayed in history");
    let severe;
    await waitUntil("chat removal alert", async () => {
      const listed = await json(`${frontendUrl}/api/moderation/alerts`, { headers: authHeaders(modToken, false) });
      severe = (listed.body.alerts || []).find((alert) => alert.contentType === "chat_message" && alert.autoAction === "removed" && alert.snippet?.includes("cocaine"));
      return Boolean(severe?.category === "illegal" && severe.severity === "high");
    });

    const mediumText = `nude pics ${stamp}`;
    chat.socket.send(mediumText);
    const seen = await chat.until((messages) => messages.some((payload) => payload.type === "message" && payload.text === mediumText), 8000);
    const mediumMessage = seen.find((payload) => payload.type === "message" && payload.text === mediumText);
    assert(mediumMessage?.id, "a kept chat message has no id");
    let mediumAlert;
    await waitUntil("medium chat alert", async () => {
      const listed = await json(`${frontendUrl}/api/moderation/alerts`, { headers: authHeaders(modToken, false) });
      mediumAlert = (listed.body.alerts || []).find((alert) => alert.messageId === mediumMessage.id);
      return mediumAlert?.category === "explicit" && mediumAlert.severity === "medium" && mediumAlert.status === "open";
    });
    const deleted = await json(`${frontendUrl}/api/moderation/messages/delete`, {
      method: "POST",
      headers: authHeaders(modToken),
      body: JSON.stringify({ room, messageId: mediumMessage.id, alertId: mediumAlert.id })
    });
    assert(deleted.response.ok, `delete message ${deleted.response.status} ${JSON.stringify(deleted.body)}`);
    const afterDelete = connectChat(token, room);
    sockets.push(afterDelete.socket);
    await afterDelete.opened;
    const cleaned = await afterDelete.until((messages) => messages.some((payload) => payload.type === "history"));
    const cleanedHistory = cleaned.find((payload) => payload.type === "history");
    assert(!cleanedHistory.data?.some((item) => item.text === mediumText || item.id === mediumMessage.id), "deleted chat message stayed in history");

    const ended = await json(`${frontendUrl}/api/moderation/streams/${started.body.id}/end`, {
      method: "POST",
      headers: authHeaders(modToken),
      body: JSON.stringify({ reason: "Ended from the safety check" })
    });
    assert(ended.response.ok, `force end ${ended.response.status} ${JSON.stringify(ended.body)}`);
    const stillOpen = await json(`${frontendUrl}/api/stream/manage`, { headers: authHeaders(token, false) });
    assert(!stillOpen.body.streams?.some((stream) => stream.id === started.body.id), "force-ended stream is still open");

    const dismissed = await json(`${frontendUrl}/api/moderation/alerts/${titleAlert.id}/dismiss`, {
      method: "POST",
      headers: authHeaders(modToken),
      body: JSON.stringify({})
    });
    assert(dismissed.response.ok && dismissed.body.alert?.status === "dismissed", `dismiss ${dismissed.response.status}`);

    const suspended = await json(`${frontendUrl}/api/moderation/users/${userId}/suspension`, {
      method: "POST",
      headers: authHeaders(modToken),
      body: JSON.stringify({ suspended: true, reason: "Safety check" })
    });
    assert(suspended.response.ok && suspended.body.account?.suspended === true, `suspend ${suspended.response.status} ${JSON.stringify(suspended.body)}`);
    const blocked = await json(`${frontendUrl}/api/stream/start`, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ title: `Blocked ${stamp}`, source: "browser", record: false })
    });
    assert(blocked.response.status === 403 && blocked.body.error === "This account is suspended.", `suspended start ${blocked.response.status} ${JSON.stringify(blocked.body)}`);
    const held = `held-${stamp}`;
    chat.socket.send(held);
    await chat.until((messages) => messages.some((payload) => payload.type === "error" && payload.error === "This account is suspended."), 8000);
    const witness = connectChat(operator.token, room);
    sockets.push(witness.socket);
    await witness.opened;
    const witnessHistory = await witness.until((messages) => messages.some((payload) => payload.type === "history"));
    assert(!witnessHistory.find((payload) => payload.type === "history")?.data?.some((item) => item.text === held), "a suspended account sent chat");

    const restored = await json(`${frontendUrl}/api/moderation/users/${userId}/suspension`, {
      method: "POST",
      headers: authHeaders(modToken),
      body: JSON.stringify({ suspended: false, reason: "Safety check restored the account" })
    });
    assert(restored.response.ok && restored.body.account?.suspended === false, `unsuspend ${restored.response.status}`);
    const resumed = await json(`${frontendUrl}/api/stream/start`, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ title: `Clear ${stamp}`, source: "browser", record: false })
    });
    assert(resumed.response.status === 201, `unsuspended start ${resumed.response.status} ${JSON.stringify(resumed.body)}`);
    const closed = await endBroadcast(token, resumed.body.id);
    assert(closed.response.ok, `cleanup stream ${closed.response.status}`);

    const audit = await json(`${frontendUrl}/api/moderation/audit`, { headers: authHeaders(modToken, false) });
    const actions = new Set((audit.body.audit || []).map((entry) => entry.action));
    for (const action of ["monitor.flag", "monitor.chat_removed", "moderation.dismiss", "moderation.delete_message", "moderation.end_stream", "moderation.suspend", "moderation.unsuspend"]) {
      assert(actions.has(action), `audit missing ${action}`);
    }
    console.log("ok  moderator seed, safety flags, and enforcement");
  } finally {
    await json(`${frontendUrl}/api/moderation/streams/${started.body.id}/end`, {
      method: "POST",
      headers: authHeaders(modToken),
      body: JSON.stringify({ reason: "Safety check cleanup" })
    }).catch(() => {});
    await json(`${frontendUrl}/api/moderation/users/${userId}/suspension`, {
      method: "POST",
      headers: authHeaders(modToken),
      body: JSON.stringify({ suspended: false, reason: "Safety check cleanup" })
    }).catch(() => {});
    for (const socket of sockets) socket.close();
  }
}

async function checkContent(token) {
  const created = await json(`${frontendUrl}/api/content/items`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ title: `Clip ${stamp}`, authorId: user.username })
  });
  assert(created.response.status === 201 && created.body.item?.title === `Clip ${stamp}`, `content create ${created.response.status}`);
  const listed = await json(`${contentUrl}/api/content/items`);
  assert(listed.response.ok && listed.body.items?.some((item) => item.title === `Clip ${stamp}`), "content item missing from list");
  console.log("ok  content create and list");
}

async function checkPage() {
  const response = await fetch(frontendUrl);
  const html = await response.text();
  assert(response.ok, `frontend page ${response.status}`);
  for (const marker of ["loginForm", "registerForm", "history", "goLiveBtn", "goLiveOpen", "cameraSelect", "recordBroadcast", "streamsList", "recordingsList", "clipsList", "nextClip", "chatPanel", "liveBadge", "playPause", "muteToggle", "volume", "fullBtn", "micMeter", "studioSteps", "chatEmpty", "offlineNote", "followBtn", "fanbase", "followerCount", "audienceToggle", "safetyOpen", "safetyLive", "safetyAlerts", "safetyAudit", "safetySuspended"]) {
    assert(html.includes(marker), `page missing ${marker}`);
  }
  assert(!html.includes('src="/hls.js"'), "the HLS player is still on the first load");
  assert(!html.includes("operator-local-change-me") && !html.includes("operator@example.com"), "the public page shows operator credentials");
  assert(!html.includes("moderator-local-change-me") && !html.includes("moderator@example.com") && !html.includes("MODERATOR_PASSWORD"), "the public page shows moderator credentials");
  assert(!/name="emailOrUsername"[^>]*\bvalue=/.test(html), "the sign-in form prefills a username");
  const script = await fetch(`${frontendUrl}/index.js`);
  assert(script.ok, "frontend script missing");
  const source = await script.text();
  assert(source.includes("/ws") && !source.includes(":4001") && !source.includes("127.0.0.1"), "page script still points at a fixed host or port");
  assert(source.includes("standby_playlist.js") && source.includes("leaveStandby") && source.includes("STANDBY_SWITCH_MS"), "standby rotation is missing from the page");
  assert(source.includes("canDelete") && source.includes("This clip was deleted.") && source.includes("window.confirm"), "delete confirmation is missing from the page");
  assert(source.includes('script.src = "/hls.js"') && source.includes("requestFullscreen"), "player controls or the deferred HLS loader are missing");
  assert(source.includes("follows/") && source.includes("audienceToggle") && !source.includes("BOT_PASSWORD"), "audience controls are missing from the page");
  assert(source.includes("safetyOpen") && source.includes("moderation/live") && !source.includes("MODERATOR_PASSWORD"), "the safety monitor is missing from the page");
  const css = await fetch(`${frontendUrl}/styles.css`);
  const cssText = await css.text();
  assert(css.ok && cssText.includes("--accent") && cssText.includes("chat-rail") && cssText.includes("catalog") && cssText.includes("Outfit") && cssText.includes(".controls") && cssText.includes(".empty") && cssText.includes(".safety-card"), `styles ${css.status}`);
  const playlist = await fetch(`${frontendUrl}/standby_playlist.js`);
  const playlistSource = await playlist.text();
  assert(playlist.ok && playlistSource.includes("export const STANDBY_SWITCH_MS = 9000"), `standby playlist ${playlist.status}`);
  assert(!source.includes("operator-local-change-me") && !source.includes("operator@example.com"), "the public script shows operator credentials");
  assert(!source.includes("moderator-local-change-me") && !source.includes("moderator@example.com"), "the public script shows moderator credentials");
  const clip = await fetch(`${frontendUrl}/standby/hamsters.mp4`);
  assert(clip.ok && (clip.headers.get("content-type") || "").includes("video"), `standby clip ${clip.status}`);
  console.log("ok  frontend page");
}

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => resolve({ code: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

const composeBin = (await run("docker", ["info"])).code === 0 ? ["docker"] : ["sudo", "docker"];

function compose(args) {
  return run(composeBin[0], [...composeBin.slice(1), "compose", ...args]);
}

async function authorize(body) {
  return json(`${streamsUrl}/api/media/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ip: "127.0.0.1", user: "", password: "", id: "", query: "", userAgent: "check", ...body })
  });
}

async function checkPublish(token, stream) {
  const good = await authorize({ action: "publish", path: stream.id, protocol: "webrtc", token: stream.streamKey });
  assert(good.response.status === 204, `webrtc publish ${good.response.status}`);
  const bad = await authorize({ action: "publish", path: stream.id, protocol: "webrtc", token: "0".repeat(48) });
  assert(bad.response.status === 403, `bad stream key ${bad.response.status}`);
  const rtmp = await authorize({ action: "publish", path: stream.id, protocol: "rtmp", query: `key=${stream.streamKey}` });
  assert(rtmp.response.status === 403, `rtmp on a browser stream ${rtmp.response.status}`);
  const readWeb = await authorize({ action: "read", path: stream.id, protocol: "webrtc", token: "" });
  assert(readWeb.response.status === 204, `webrtc read ${readWeb.response.status}`);
  const readHls = await authorize({ action: "read", path: stream.id, protocol: "hls", token: "" });
  assert(readHls.response.status === 204, `hls read ${readHls.response.status}`);
  const whip = await fetch(`${frontendUrl}/${stream.id}/whip`, {
    method: "POST",
    headers: { "Content-Type": "application/sdp", Authorization: `Bearer ${stream.streamKey}` },
    body: "v=0\r\n"
  });
  assert(![401, 502].includes(whip.status), `whip proxy ${whip.status}`);
  const ended = await json(`${frontendUrl}/api/stream/end`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ id: stream.id })
  });
  assert(ended.response.ok, `end browser stream ${ended.response.status} ${JSON.stringify(ended.body)}`);
  const closed = await authorize({ action: "publish", path: stream.id, protocol: "webrtc", token: stream.streamKey });
  assert(closed.response.status === 403, `publish after end ${closed.response.status}`);
  console.log("ok  publish auth accepts a stream key and rejects a bad or ended one");
}

async function waitUntil(label, predicate, timeoutMs = 25000) {
  const started = Date.now();
  let detail = "";
  while (Date.now() - started < timeoutMs) {
    detail = await predicate();
    if (detail === true) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${label} timed out (${detail})`);
}

async function playlistMedia(url) {
  const response = await fetch(url);
  const text = await response.text();
  if (!response.ok || !text.includes("#EXTM3U")) return { ok: false, detail: `${response.status} ${text.slice(0, 120)}` };
  const plain = text.split("\n").map((item) => item.trim()).find((item) => item && !item.startsWith("#"));
  const line = plain || text.match(/URI="([^"]+)"/)?.[1];
  if (!line) return { ok: false, detail: "playlist has no media yet" };
  const next = new URL(line, url);
  if (next.pathname.endsWith(".m3u8")) return playlistMedia(next.href);
  const media = await fetch(next);
  if (!media.ok) return { ok: false, detail: `segment ${media.status}` };
  const bytes = Buffer.from(await media.arrayBuffer());
  return bytes.length > 100 ? true : { ok: false, detail: `segment is ${bytes.length} bytes` };
}

async function stopEncoder(encoder) {
  try { process.kill(-encoder.pid, "SIGKILL"); } catch { encoder.kill("SIGKILL"); }
  encoder.stderr.destroy();
  encoder.unref();
  await compose(["exec", "-T", "media", "sh", "-c", "kill $(pidof ffmpeg) >/dev/null 2>&1 || true"]);
}

function authHeaders(token, jsonBody = true) {
  const headers = { Authorization: `Bearer ${token}` };
  if (jsonBody) headers["Content-Type"] = "application/json";
  return headers;
}

async function setRecording(token, id, record) {
  return json(`${frontendUrl}/api/stream/record`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ id, record })
  });
}

async function endBroadcast(token, id) {
  return json(`${frontendUrl}/api/stream/end`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ id })
  });
}

function probeValue(file, args) {
  return new Promise((resolve) => {
    const child = spawn("ffprobe", ["-v", "error", ...args, file], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", () => resolve({ ok: false, detail: "ffprobe missing" }));
    child.on("exit", (code) => resolve(code === 0 ? { ok: true, value: out.trim() } : { ok: false, detail: err.slice(-200) || out }));
  });
}

function probeFile(file) {
  return probeValue(file, ["-show_entries", "format=duration", "-of", "csv=p=0"]).then((result) => (
    result.ok && Number(result.value) > 0 ? { ok: true, duration: Number(result.value) } : { ok: false, detail: result.detail || result.value }
  ));
}

async function audioCodec(file) {
  const result = await probeValue(file, ["-select_streams", "a:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0"]);
  return result.ok ? result.value.split("\n")[0] : "";
}

async function assertRange(url) {
  const response = await fetch(url, { headers: { Range: "bytes=0-1" } });
  const type = response.headers.get("content-type") || "";
  assert(response.status === 206, `range ${response.status} for ${url}`);
  assert(type.includes("video/mp4"), `range content-type ${type}`);
  assert((response.headers.get("accept-ranges") || "").toLowerCase().includes("bytes"), "missing accept-ranges");
  assert(response.headers.get("content-range"), "missing content-range");
  assert(Number(response.headers.get("content-length")) === 2, `range content-length ${response.headers.get("content-length")}`);
}

async function checkAudience(operator, publicToken) {
  const headers = authHeaders(operator.token, false);
  const first = await json(`${frontendUrl}/api/audience`, { headers });
  assert(first.response.ok && first.body.enabled === true && first.body.accounts?.length === 10, `audience ${first.response.status} ${JSON.stringify(first.body)}`);
  const names = first.body.accounts.map((account) => account.username);
  assert(new Set(names).size === 10, "audience usernames are not unique");
  const dumped = JSON.stringify(first.body);
  assert(!dumped.includes("password") && !dumped.includes("@") && !/\bbot\b/i.test(dumped), "audience status exposed a secret or a bot label");
  assert(first.body.accounts.every((account) => account.displayName && account.bio), "an audience account is missing its profile");
  const second = await json(`${frontendUrl}/api/audience`, { headers });
  assert(JSON.stringify(second.body.accounts.map((account) => account.username)) === JSON.stringify(names), "audience seed changed between reads");
  const denied = await json(`${frontendUrl}/api/audience`, { headers: authHeaders(publicToken, false) });
  assert(denied.response.status === 403, `public audience ${denied.response.status}`);
  const missing = await json(`${frontendUrl}/api/audience`);
  assert(missing.response.status === 401, `guest audience ${missing.response.status}`);
  const off = await json(`${frontendUrl}/api/audience`, {
    method: "POST",
    headers: authHeaders(operator.token),
    body: JSON.stringify({ enabled: false })
  });
  assert(off.response.ok && off.body.enabled === false, `audience toggle off ${off.response.status} ${JSON.stringify(off.body)}`);
  const on = await json(`${frontendUrl}/api/audience`, {
    method: "POST",
    headers: authHeaders(operator.token),
    body: JSON.stringify({ enabled: true })
  });
  assert(on.response.ok && on.body.enabled === true, `audience toggle on ${on.response.status}`);
  assert(/^[a-f0-9]{24}$/.test(operator.userId), `operator id ${operator.userId}`);
  const followed = await json(`${frontendUrl}/api/follows/${operator.userId}`, {
    method: "POST",
    headers: authHeaders(publicToken)
  });
  assert(followed.response.ok && followed.body.following === true && followed.body.count >= 1, `follow ${followed.response.status} ${JSON.stringify(followed.body)}`);
  const unfollowed = await json(`${frontendUrl}/api/follows/${operator.userId}`, {
    method: "DELETE",
    headers: authHeaders(publicToken, false)
  });
  assert(unfollowed.response.ok && unfollowed.body.following === false, `unfollow ${unfollowed.response.status} ${JSON.stringify(unfollowed.body)}`);
  console.log("ok  audience accounts stay seeded and the operator can toggle them");
  return first.body.accounts;
}

async function checkEngagement(operator, streamId) {
  const names = new Set(operator.accounts.map((account) => account.username));
  await waitUntil("an audience account joined", async () => {
    const listed = await json(`${frontendUrl}/api/streams`);
    const stream = listed.body.streams?.find((item) => item.id === streamId);
    if (!stream) return "stream dropped";
    if (Object.hasOwn(stream, "bot")) return "public stream was marked bot";
    return (stream.viewers || 0) >= 1 ? true : `viewers ${stream.viewers}`;
  }, 40000);
  await waitUntil("an audience account followed", async () => {
    const state = await json(`${frontendUrl}/api/follows/${operator.userId}`);
    return (state.body.count || 0) >= 1 ? true : `followers ${state.body.count}`;
  }, 20000);
  const chat = connectChat(operator.token, "lobby");
  await chat.opened;
  await chat.until((messages) => messages.some((payload) => {
    const lines = payload.type === "history" ? payload.data || [] : [payload];
    return lines.some((line) => names.has(line.user?.username) && !/\bbot\b/i.test(`${line.user?.displayName || ""} ${line.text || ""}`));
  }), 45000);
  chat.socket.close();
  const off = await json(`${frontendUrl}/api/audience`, {
    method: "POST",
    headers: authHeaders(operator.token),
    body: JSON.stringify({ enabled: false })
  });
  assert(off.response.ok && off.body.enabled === false, `audience off during live ${off.response.status}`);
  await waitUntil("audience left when turned off", async () => {
    const listed = await json(`${frontendUrl}/api/streams`);
    const stream = listed.body.streams?.find((item) => item.id === streamId);
    const report = await json(`${frontendUrl}/api/audience`, { headers: authHeaders(operator.token, false) });
    const watching = report.body.accounts?.some((account) => account.watching);
    return (stream?.viewers || 0) === 0 && !watching ? true : `viewers ${stream?.viewers} watching ${watching}`;
  }, 8000);
  const on = await json(`${frontendUrl}/api/audience`, {
    method: "POST",
    headers: authHeaders(operator.token),
    body: JSON.stringify({ enabled: true })
  });
  assert(on.response.ok && on.body.enabled === true, `audience back on ${on.response.status}`);
  console.log("ok  audience joins, chats, follows, and leaves when turned off");
}

async function checkLive(operator, publicToken) {
  const { id, streamKey } = operator.stream;
  const playback = await authorize({ action: "playback", path: id, protocol: "hls" });
  assert(playback.response.status === 204, `playback auth ${playback.response.status}`);
  const stranger = await authorize({ action: "playback", path: "00000000-0000-4000-8000-000000000099", protocol: "hls" });
  assert(stranger.response.status === 403, `unknown playback ${stranger.response.status}`);
  const off = await setRecording(operator.token, id, false);
  assert(off.response.ok && off.body.record === false, `recording off ${off.response.status} ${JSON.stringify(off.body)}`);
  const on = await setRecording(operator.token, id, true);
  assert(on.response.ok && on.body.record === true, `recording on ${on.response.status} ${JSON.stringify(on.body)}`);
  console.log("ok  recording can be turned off and back on");
  const encoder = spawn(composeBin[0], [...composeBin.slice(1), "compose", "exec", "-T", "media",
    "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "warning", "-re",
    "-f", "lavfi", "-i", "testsrc=size=320x180:rate=15",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-tune", "zerolatency", "-g", "15",
    "-c:a", "aac", "-b:a", "64k", "-t", "120",
    "-f", "flv", `rtmp://127.0.0.1:1935/${id}?key=${streamKey}`
  ], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  let encoderLog = "";
  encoder.stderr.on("data", (chunk) => { encoderLog += chunk; });
  let liveClip = null;
  try {
    await waitUntil("stream became live", async () => {
      const listed = await json(`${frontendUrl}/api/streams`);
      if (listed.body.streams?.some((stream) => stream.id === id)) return true;
      return encoder.exitCode === null ? "not listed yet" : `ffmpeg exited ${encoder.exitCode}: ${encoderLog.slice(-400)}`;
    });
    console.log("ok  publishing marks the stream live");
    await checkEngagement(operator, id);
    await waitUntil("hls playlist", async () => {
      const media = await playlistMedia(`${frontendUrl}/${id}/index.m3u8`);
      return media === true ? true : media.detail;
    });
    console.log("ok  hls plays through port 4173");
    await waitUntil("live clip", async () => {
      const created = await json(`${frontendUrl}/api/clips`, {
        method: "POST",
        headers: authHeaders(operator.token),
        body: JSON.stringify({ streamId: id, seconds: 30, title: `Live ${stamp}` })
      });
      if (created.response.status === 201 && created.body.id) {
        liveClip = created.body;
        return true;
      }
      return `${created.response.status} ${JSON.stringify(created.body)}`;
    }, 20000);
    console.log("ok  a signed-in viewer can clip the live recording");
  } finally {
    await stopEncoder(encoder);
  }
  let ended = await endBroadcast(operator.token, id);
  if (!ended.response.ok || !ended.body.recording) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    ended = await endBroadcast(operator.token, id);
  }
  assert(ended.response.ok && ended.body.recording?.id, `recording was not saved ${ended.response.status} ${JSON.stringify(ended.body)}`);
  const recording = ended.body.recording;
  console.log("ok  ending the broadcast saves the recording");
  await waitUntil("stream went offline", async () => {
    const listed = await json(`${frontendUrl}/api/streams`);
    return listed.body.streams?.some((stream) => stream.id === id) ? "still listed" : true;
  });
  const playlist = await fetch(`${frontendUrl}/${id}/index.m3u8`);
  assert(!playlist.ok, `hls stayed available after the stream ended (${playlist.status})`);
  console.log("ok  ending the stream marks it offline");
  await waitUntil("audience left the ended stream", async () => {
    const report = await json(`${frontendUrl}/api/audience`, { headers: authHeaders(operator.token, false) });
    return report.body.accounts?.every((account) => !account.watching) ? true : "still watching";
  }, 8000);
  const listedRecordings = await json(`${frontendUrl}/api/recordings`, { headers: authHeaders(operator.token, false) });
  assert(listedRecordings.body.recordings?.some((item) => item.id === recording.id && item.owned === true && item.canDelete === true), "recording missing from past streams");
  const playbackUrl = `${frontendUrl}/recordings/${id}/final.mp4`;
  const video = await fetch(playbackUrl);
  const bytes = Buffer.from(await video.arrayBuffer());
  assert(video.status === 200 && (video.headers.get("content-type") || "").includes("video/mp4") && bytes.length > 1000 && video.headers.get("content-length"), `playback ${video.status} ${bytes.length} bytes ${video.headers.get("content-type")}`);
  const playbackFile = `/tmp/pulseplay-recording-${id}.mp4`;
  await import("node:fs/promises").then(({ writeFile }) => writeFile(playbackFile, bytes));
  const probed = await probeFile(playbackFile);
  assert(probed.ok, `playback file did not decode (${probed.detail})`);
  assert(await audioCodec(playbackFile) === "aac", "rtmp recording audio was not kept as AAC");
  await assertRange(playbackUrl);
  console.log("ok  past stream plays through port 4173 with byte ranges");
  const windowMs = Math.min(recording.durationMs, 8000);
  const vod = await json(`${frontendUrl}/api/clips`, {
    method: "POST",
    headers: authHeaders(operator.token),
    body: JSON.stringify({ recordingId: recording.id, startMs: 0, endMs: windowMs, title: `VOD ${stamp}` })
  });
  assert(vod.response.status === 201 && vod.body.id, `vod clip ${vod.response.status} ${JSON.stringify(vod.body)}`);
  const clipPage = await fetch(`${frontendUrl}/clip/${vod.body.id}`);
  const html = await clipPage.text();
  assert(clipPage.ok && html.includes('src="/index.js"'), `clip page ${clipPage.status}`);
  const clipFile = await fetch(`${frontendUrl}/clips/${vod.body.id}.mp4`);
  const clipBytes = Buffer.from(await clipFile.arrayBuffer());
  assert(clipFile.ok && (clipFile.headers.get("content-type") || "").includes("video") && clipBytes.length > 1000, `clip file ${clipFile.status} ${clipBytes.length}`);
  const clipPath = `/tmp/pulseplay-clip-${vod.body.id}.mp4`;
  await import("node:fs/promises").then(({ writeFile }) => writeFile(clipPath, clipBytes));
  const clipProbe = await probeFile(clipPath);
  assert(clipProbe.ok, `clip file did not decode (${clipProbe.detail})`);
  assert(await audioCodec(clipPath) === "aac", "clip audio was not AAC");
  await assertRange(`${frontendUrl}/clips/${vod.body.id}.mp4`);
  assert(liveClip?.id, "live clip id missing");
  const liveFile = await fetch(`${frontendUrl}/clips/${liveClip.id}.mp4`);
  assert(liveFile.ok, `live clip file ${liveFile.status}`);
  console.log("ok  clip page and file play without a token");
  const guestList = await json(`${frontendUrl}/api/recordings`);
  assert(guestList.body.recordings?.some((item) => item.id === recording.id && item.owned === false && item.canDelete === false), "a guest was offered delete on a recording");
  const strangerRecording = await json(`${frontendUrl}/api/recordings/${recording.id}`, {
    method: "DELETE",
    headers: authHeaders(publicToken, false)
  });
  assert(strangerRecording.response.status === 403, `a stranger deleted a recording (${strangerRecording.response.status})`);
  const strangerClip = await json(`${frontendUrl}/api/clips/${vod.body.id}`, {
    method: "DELETE",
    headers: authHeaders(publicToken, false)
  });
  assert(strangerClip.response.status === 403, `a stranger deleted a clip (${strangerClip.response.status})`);
  const viewerClip = await json(`${frontendUrl}/api/clips`, {
    method: "POST",
    headers: authHeaders(publicToken),
    body: JSON.stringify({ recordingId: recording.id, startMs: 0, endMs: windowMs, title: `Viewer ${stamp}` })
  });
  assert(viewerClip.response.status === 201 && viewerClip.body.id, `viewer clip ${viewerClip.response.status} ${JSON.stringify(viewerClip.body)}`);
  const operatorClips = await json(`${frontendUrl}/api/clips`, { headers: authHeaders(operator.token, false) });
  assert(operatorClips.body.clips?.some((item) => item.id === viewerClip.body.id && item.owned === false && item.canDelete === true), "the operator was not allowed to delete someone else's clip");
  const removedViewer = await json(`${frontendUrl}/api/clips/${viewerClip.body.id}`, {
    method: "DELETE",
    headers: authHeaders(operator.token, false)
  });
  assert(removedViewer.response.ok, `operator clip delete ${removedViewer.response.status} ${JSON.stringify(removedViewer.body)}`);
  const viewerFile = await fetch(`${frontendUrl}/clips/${viewerClip.body.id}.mp4`);
  assert(viewerFile.status === 404, `deleted clip file stayed (${viewerFile.status})`);
  const deletedClip = await json(`${frontendUrl}/api/clips/${viewerClip.body.id}`);
  assert(deletedClip.response.status === 404 && deletedClip.body.error === "This clip was deleted.", `deleted clip ${deletedClip.response.status} ${JSON.stringify(deletedClip.body)}`);
  const deletedPage = await fetch(`${frontendUrl}/clip/${viewerClip.body.id}`);
  assert(deletedPage.ok && (await deletedPage.text()).includes('src="/index.js"'), `deleted clip page ${deletedPage.status}`);
  const recordingKept = await json(`${frontendUrl}/api/recordings`, { headers: authHeaders(operator.token, false) });
  assert(recordingKept.body.recordings?.some((item) => item.id === recording.id), "deleting a clip removed the recording");
  const keptFile = await fetch(playbackUrl);
  assert(keptFile.status === 200, `recording file disappeared with the clip (${keptFile.status})`);
  const ownerClip = await json(`${frontendUrl}/api/clips/${liveClip.id}`, {
    method: "DELETE",
    headers: authHeaders(operator.token, false)
  });
  assert(ownerClip.response.ok, `owner clip delete ${ownerClip.response.status} ${JSON.stringify(ownerClip.body)}`);
  const liveGone = await fetch(`${frontendUrl}/clips/${liveClip.id}.mp4`);
  assert(liveGone.status === 404, `owner clip file stayed (${liveGone.status})`);
  const vodKept = await fetch(`${frontendUrl}/clips/${vod.body.id}.mp4`);
  assert(vodKept.status === 200, `deleting one clip removed another (${vodKept.status})`);
  console.log("ok  the owner and the operator can delete a clip without removing the recording");
  const removed = await json(`${frontendUrl}/api/recordings/${recording.id}`, {
    method: "DELETE",
    headers: authHeaders(operator.token, false)
  });
  assert(removed.response.ok, `delete recording ${removed.response.status} ${JSON.stringify(removed.body)}`);
  const after = await json(`${frontendUrl}/api/recordings`);
  assert(!after.body.recordings?.some((item) => item.id === recording.id), "deleted recording is still listed");
  const clipGone = await fetch(`${frontendUrl}/clips/${vod.body.id}.mp4`);
  assert(clipGone.status === 404, `clip file stayed after delete (${clipGone.status})`);
  console.log("ok  the owner can delete a recording and its clips");
}

async function checkOpus(token) {
  const managed = await json(`${frontendUrl}/api/stream/manage`, { headers: authHeaders(token, false) });
  for (const stream of managed.body.streams || []) {
    if (stream.source === "browser") await endBroadcast(token, stream.id);
  }
  const started = await json(`${frontendUrl}/api/stream/start`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ title: `Opus ${stamp}`, source: "browser", record: true })
  });
  assert(started.response.status === 201, `opus stream ${started.response.status} ${JSON.stringify(started.body)}`);
  const { id, streamKey } = started.body;
  const encoder = spawn(composeBin[0], [...composeBin.slice(1), "compose", "exec", "-T", "media",
    "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "warning", "-re",
    "-f", "lavfi", "-i", "testsrc=size=320x180:rate=15",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-tune", "zerolatency", "-g", "15", "-bf", "0",
    "-c:a", "libopus", "-b:a", "64k", "-ar", "48000", "-ac", "2", "-t", "8",
    "-f", "whip", "-authorization", streamKey,
    `http://127.0.0.1:8889/${id}/whip`
  ], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  let encoderLog = "";
  encoder.stderr.on("data", (chunk) => { encoderLog += chunk; });
  try {
    await waitUntil("opus stream became live", async () => {
      const listed = await json(`${frontendUrl}/api/streams`);
      if (listed.body.streams?.some((stream) => stream.id === id)) return true;
      return encoder.exitCode === null ? "not listed yet" : `ffmpeg exited ${encoder.exitCode}: ${encoderLog.slice(-500)}`;
    });
    await new Promise((resolve) => setTimeout(resolve, 4000));
  } finally {
    await stopEncoder(encoder);
  }
  let ended = await endBroadcast(token, id);
  if (!ended.response.ok || !ended.body.recording) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    ended = await endBroadcast(token, id);
  }
  assert(ended.response.ok && ended.body.recording?.url, `opus recording ${ended.response.status} ${JSON.stringify(ended.body)}`);
  const fileUrl = `${frontendUrl}${ended.body.recording.url}`;
  const video = await fetch(fileUrl);
  const bytes = Buffer.from(await video.arrayBuffer());
  const file = `/tmp/pulseplay-opus-${id}.mp4`;
  await import("node:fs/promises").then(({ writeFile }) => writeFile(file, bytes));
  const probed = await probeFile(file);
  assert(video.status === 200 && probed.ok, `opus final.mp4 ${video.status} ${probed.detail || bytes.length}`);
  assert(await audioCodec(file) === "aac", `opus recording was not transcoded to AAC (${await audioCodec(file)})`);
  await assertRange(fileUrl);
  const removed = await json(`${frontendUrl}/api/recordings/${ended.body.recording.id}`, {
    method: "DELETE",
    headers: authHeaders(token, false)
  });
  assert(removed.response.ok, `delete opus recording ${removed.response.status}`);
  console.log("ok  an Opus browser recording plays as AAC with byte ranges");
}

function segmentStarted(name) {
  const match = name.match(/(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})-(\d+)/);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, fraction] = match;
  const milliseconds = Number(fraction.slice(0, 3).padEnd(3, "0"));
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), milliseconds);
}

async function playedSeconds(file) {
  const video = await probeValue(file, ["-select_streams", "v:0", "-show_entries", "stream=duration", "-of", "csv=p=0"]);
  const videoDuration = Number(video.value);
  if (video.ok && videoDuration > 0) return videoDuration;
  const format = await probeFile(file);
  return format.ok ? format.duration : 0;
}

function startPublisher(id, streamKey) {
  const encoder = spawn(composeBin[0], [...composeBin.slice(1), "compose", "exec", "-T", "media",
    "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "warning", "-re",
    "-f", "lavfi", "-i", "testsrc=size=320x180:rate=15",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-tune", "zerolatency", "-g", "15",
    "-c:a", "aac", "-b:a", "64k",
    "-f", "flv", `rtmp://127.0.0.1:1935/${id}?key=${streamKey}`
  ], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  let encoderLog = "";
  encoder.stderr.on("data", (chunk) => { encoderLog += chunk; });
  return { encoder, log: () => encoderLog };
}

async function checkGap(token) {
  const started = await json(`${frontendUrl}/api/stream/start`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ title: `Gap ${stamp}`, record: true })
  });
  assert(started.response.status === 201, `gap stream ${started.response.status} ${JSON.stringify(started.body)}`);
  const { id, streamKey } = started.body;
  const publish = async (label) => {
    const { encoder, log } = startPublisher(id, streamKey);
    try {
      await waitUntil(label, async () => {
        const listed = await json(`${frontendUrl}/api/streams`);
        if (listed.body.streams?.some((stream) => stream.id === id)) return true;
        return encoder.exitCode === null ? "not listed yet" : `ffmpeg exited ${encoder.exitCode}: ${log().slice(-400)}`;
      });
      await new Promise((resolve) => setTimeout(resolve, 3000));
    } finally {
      await stopEncoder(encoder);
    }
  };
  try {
    await publish("gap part 1 became live");
    await waitUntil("publisher paused", async () => {
      const listed = await json(`${frontendUrl}/api/streams`);
      return listed.body.streams?.some((stream) => stream.id === id) ? "still listed" : true;
    });
    await new Promise((resolve) => setTimeout(resolve, 4000));
    await publish("gap part 2 became live");
  } catch (error) {
    await endBroadcast(token, id);
    throw error;
  }
  let ended = await endBroadcast(token, id);
  if (!ended.response.ok || !ended.body.recording) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    ended = await endBroadcast(token, id);
  }
  assert(ended.response.ok && ended.body.recording?.url, `gap recording ${ended.response.status} ${JSON.stringify(ended.body)}`);
  const names = (await readdir(`media/recordings/${id}`))
    .filter((name) => name.endsWith(".mp4") && !name.startsWith("final"))
    .sort();
  const starts = names.map(segmentStarted).filter((value) => value !== null);
  const paused = starts.slice(1).some((value, index) => value - starts[index] >= 3000);
  assert(names.length >= 2 && paused, `segments did not keep a pause: ${names.join(", ")}`);
  let segmentTotal = 0;
  for (const name of names) segmentTotal += await playedSeconds(`media/recordings/${id}/${name}`);
  const playbackUrl = `${frontendUrl}/recordings/${id}/final.mp4`;
  const video = await fetch(playbackUrl);
  const bytes = Buffer.from(await video.arrayBuffer());
  const file = `/tmp/pulseplay-gap-${id}.mp4`;
  await writeFile(file, bytes);
  const duration = await playedSeconds(file);
  assert(video.status === 200 && duration > 0, `gap final.mp4 ${video.status} ${bytes.length}`);
  assert(segmentTotal > 4 && duration >= segmentTotal * 0.8, `final.mp4 is ${duration.toFixed(2)}s and the segments total ${segmentTotal.toFixed(2)}s`);
  assert(await audioCodec(file) === "aac", "gapped recording audio was not AAC");
  const endMs = Math.min(ended.body.recording.durationMs, 60000);
  const vod = await json(`${frontendUrl}/api/clips`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ recordingId: ended.body.recording.id, startMs: 0, endMs, title: `Gap clip ${stamp}` })
  });
  assert(vod.response.status === 201 && vod.body.id, `gap clip ${vod.response.status} ${JSON.stringify(vod.body)}`);
  const clipResponse = await fetch(`${frontendUrl}/clips/${vod.body.id}.mp4`);
  const clipFile = `/tmp/pulseplay-gap-clip-${vod.body.id}.mp4`;
  await writeFile(clipFile, Buffer.from(await clipResponse.arrayBuffer()));
  const clipDuration = await playedSeconds(clipFile);
  assert(clipResponse.ok && clipDuration >= (endMs / 1000) * 0.8, `gap clip is ${clipDuration.toFixed(2)}s for a ${endMs}ms range`);
  const removed = await json(`${frontendUrl}/api/recordings/${ended.body.recording.id}`, {
    method: "DELETE",
    headers: authHeaders(token, false)
  });
  assert(removed.response.ok, `delete gap recording ${removed.response.status}`);
  console.log("ok  a pause in the broadcast stays in final.mp4 and the clip");
}

try {
  await checkHealth();
  const token = await checkAuth();
  const operator = await checkOperator();
  operator.accounts = await checkAudience(operator, token);
  const browserStream = await checkStreams(token);
  await checkPublish(token, browserStream);
  await checkLive(operator, token);
  await checkOpus(operator.token);
  await checkGap(operator.token);
  await checkChat(token);
  await checkModeration(token, operator);
  await checkContent(token);
  await checkPage();
  if (process.exitCode) process.exit(process.exitCode);
  console.log("All checks passed.");
} catch (error) {
  fail(error?.stack || error?.message || error);
}
