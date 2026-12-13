import { connected, iceServers, mediaError, play, publish } from "./broadcast.js";
import { nextStandby, shuffleClips, STANDBY_SWITCH_MS } from "./standby_playlist.js";

const $ = (id) => document.getElementById(id);
const video = $("video");
let session;
let socket;
let safetyTimer = 0;
let player;
let selectedStream;
const sharedClipId = location.pathname.match(/^\/clip\/([0-9a-f-]{36})$/i)?.[1] || "";
let holdPlayback = sharedClipId ? "clip" : "";
let currentRecording = null;
let currentClip = null;
let currentLiveId = null;
let playbackNotice = "";
let playbackTimeout;
let standby = false;
const unplayableUntil = new Map();
let broadcast;
let pendingPreview = false;
let refreshRequest;

async function api(path, { body, authorized = false, retry = true, method } = {}) {
  const headers = {};
  if (authorized && session) headers.Authorization = `Bearer ${session.accessToken}`;
  if (body) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(`/api/${path}`, {
      headers, method: method || (body ? "POST" : "GET"), body: body ? JSON.stringify(body) : undefined
    });
  } catch {
    throw new Error("Server unreachable.");
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (response.status === 401 && authorized && retry && session?.refreshToken) {
    const previous = session;
    refreshRequest ??= api("auth/refresh", { body: { refreshToken: previous.refreshToken } })
      .then((tokens) => { if (session === previous) Object.assign(session, tokens); })
      .finally(() => { refreshRequest = undefined; });
    await refreshRequest;
    if (session !== previous) throw new Error("Sign in again to manage broadcasts.");
    return api(path, { body, authorized, retry: false, method });
  }
  if (!response.ok) {
    const error = new Error(!data || response.status >= 502 ? (data?.error || "Server unreachable.") : (data.error || "The request failed."));
    error.status = response.status;
    throw error;
  }
  return data;
}

function setAccount(data) {
  session = data;
  const signedIn = Boolean(session);
  $("account").hidden = signedIn;
  $("signInOpen").hidden = signedIn;
  $("chatSignIn").hidden = signedIn;
  $("logout").hidden = !signedIn;
  if (!signedIn) $("studio").hidden = true;
  const canModerate = Boolean(session?.user.operator || session?.user.moderator);
  $("operator").hidden = !session?.user.operator;
  $("safetyOpen").hidden = !canModerate;
  if (!canModerate) closeSafety();
  const roleLabel = session?.user.operator ? " (operator)" : session?.user.moderator ? " (moderator)" : "";
  const suspendedLabel = session?.user.suspended ? " (suspended)" : "";
  $("authStatus").textContent = session
    ? `Signed in as ${session.user.username}${roleLabel}${suspendedLabel}`
    : "Watching as guest";
  $("joinForm").hidden = !session;
  $("sendForm").hidden = !session;
  $("broadcasts").replaceChildren();
  $("studioBroadcasts").replaceChildren();
  if (session) {
    connectChat();
    refreshBroadcasts();
  } else {
    const oldSocket = socket;
    socket = undefined;
    oldSocket?.close();
    $("history").replaceChildren();
    $("chatStatus").textContent = "Sign in to join chat.";
    $("chatEmptyCopy").textContent = "Sign in to join the lobby and say hello.";
    $("newMessages").hidden = true;
  }
  syncClipControls();
  void refreshLibrary();
  void syncFanbase();
  void refreshAudience();
}

for (const action of ["login", "register"]) {
  $(`${action}Form`).addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector("button");
    submit.disabled = true;
    $("accountStatus").textContent = "";
    try {
      const data = await api(`auth/${action}`, { body: Object.fromEntries(new FormData(form)) });
      form.reset();
      setAccount(data);
      $("logout").focus();
    } catch (error) {
      $("accountStatus").textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
}

$("logout").addEventListener("click", async () => {
  $("logout").disabled = true;
  try {
    await stopBroadcast();
  } finally {
    $("logout").disabled = false;
  }
  setAccount(undefined);
  $("signIn").querySelector("summary").focus();
});

function openAccount() {
  $("account").hidden = false;
  $("signIn").querySelector("summary").focus();
}

$("signInOpen").addEventListener("click", openAccount);
$("chatSignIn").addEventListener("click", openAccount);
$("closeAccount").addEventListener("click", () => { $("account").hidden = true; });
$("account").addEventListener("click", (event) => {
  if (event.target === $("account")) $("account").hidden = true;
});
$("goLiveOpen").addEventListener("click", () => {
  if (!session) {
    openAccount();
    return;
  }
  $("studio").hidden = false;
  $("studioForm").elements.title.focus();
});
function closeStudio() {
  $("studio").hidden = true;
  $("goLiveOpen").focus();
}
$("closeStudio").addEventListener("click", closeStudio);
$("closeStudioBtn").addEventListener("click", closeStudio);
function setChatOpen(open) {
  document.body.classList.toggle("chat-open", open);
  $("chatToggle").setAttribute("aria-expanded", String(open));
}
$("chatToggle").addEventListener("click", () => setChatOpen(!document.body.classList.contains("chat-open")));
$("closeChat").addEventListener("click", () => setChatOpen(false));
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (!$("studio").hidden) closeStudio();
  else if (!$("safety").hidden) closeSafety();
  else if (!$("account").hidden) $("account").hidden = true;
  else if (document.body.classList.contains("chat-open")) setChatOpen(false);
});

function connectChat() {
  if (!session) return;
  socket?.close();
  const room = $("room").value.trim() || "lobby";
  const params = new URLSearchParams({ room, token: session.accessToken });
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const connection = new WebSocket(`${protocol}//${location.host}/ws?${params}`);
  socket = connection;
  $("history").replaceChildren();
  lastChat = null;
  $("newMessages").hidden = true;
  $("chatEmptyCopy").textContent = "Nobody has talked in this room yet. Say hello.";
  $("chatStatus").textContent = `Joining ${room}…`;
  connection.onopen = () => { $("chatStatus").textContent = `Joined ${room}.`; };
  connection.onclose = () => {
    if (socket === connection) $("chatStatus").textContent = "Chat disconnected. Rejoin the room or sign in again.";
  };
  connection.onmessage = ({ data }) => {
    if (socket !== connection) return;
    const message = JSON.parse(data);
    if (message.type === "delete") {
      if (message.messageId) document.querySelector(`[data-message-id="${CSS.escape(message.messageId)}"]`)?.remove();
      return;
    }
    if (message.type === "removed" || message.type === "error") {
      $("chatStatus").textContent = message.error || message.reason || "A message was removed.";
      return;
    }
    const batch = message.type === "history";
    const messages = batch ? message.data : [message];
    const stick = batch || nearChatBottom();
    for (const item of messages) appendChat(item);
    if (stick) scrollChat();
    else {
      $("newMessages").hidden = false;
      $("newMessages").textContent = "New messages";
    }
  };
}

const chatColors = ["#e4d4ff", "#9ae6cf", "#ffd09a", "#b7d0ff", "#ffc2d4", "#e7f09a"];
let lastChat = null;

function chatColor(name) {
  let hash = 0;
  for (const char of name) hash = (hash * 33 + char.charCodeAt(0)) >>> 0;
  return chatColors[hash % chatColors.length];
}

function formatClock(value) {
  if (!value) return "";
  return new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function appendChat(item) {
  const handle = item.user?.username || "Guest";
  const name = item.user?.displayName || handle;
  const when = item.ts ? new Date(item.ts) : null;
  const grouped = Boolean(lastChat && lastChat.name === handle && when && lastChat.when && when - lastChat.when < 120000);
  const line = document.createElement("div");
  line.className = grouped ? "msg grouped" : "msg";
  if (item.id) line.dataset.messageId = item.id;
  if (!grouped) {
    const who = document.createElement("strong");
    who.textContent = name;
    who.style.color = chatColor(handle);
    const time = document.createElement("time");
    time.dateTime = when ? when.toISOString() : "";
    time.textContent = formatClock(when);
    const head = document.createElement("span");
    head.className = "msg-head";
    head.append(who, time);
    line.append(head);
  }
  const body = document.createElement("span");
  body.className = "msg-text";
  body.textContent = item.text;
  line.append(body);
  $("history").append(line);
  lastChat = { name: handle, when: when || lastChat?.when || null };
}

function nearChatBottom() {
  const box = $("history");
  return box.scrollHeight - box.scrollTop - box.clientHeight < 80;
}

function scrollChat() {
  $("history").scrollTop = $("history").scrollHeight;
  $("newMessages").hidden = true;
}

$("history").addEventListener("scroll", () => {
  if (nearChatBottom()) $("newMessages").hidden = true;
});
$("newMessages").addEventListener("click", scrollChat);
$("msg").addEventListener("input", () => {
  $("msgCount").textContent = `${$("msg").value.length}/1000`;
});

$("joinForm").addEventListener("submit", (event) => {
  event.preventDefault();
  connectChat();
});
$("sendForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const message = $("msg").value.trim();
  if (!message || socket?.readyState !== WebSocket.OPEN) return;
  socket.send(message);
  $("msg").value = "";
  $("msgCount").textContent = "0/1000";
});

let whepPeer;
let watchGeneration = 0;

let viewerMuted = true;
let viewerVolume = 1;
let draggingSeek = false;
let hlsLoader;

function applyAudio() {
  video.muted = viewerMuted || viewerVolume === 0;
  video.volume = viewerVolume;
}

function formatClockSeconds(total) {
  if (!Number.isFinite(total) || total < 0) return "0:00";
  const rounded = Math.floor(total);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

function syncControls() {
  const live = Boolean(video.srcObject);
  const duration = video.duration;
  const playable = Number.isFinite(duration) && duration > 0 && !live;
  $("playPause").textContent = video.paused ? "Play" : "Pause";
  $("playPause").setAttribute("aria-label", video.paused ? "Play" : "Pause");
  $("muteToggle").textContent = video.muted ? "Unmute" : "Mute";
  $("muteToggle").setAttribute("aria-pressed", String(video.muted));
  $("volume").value = String(video.muted ? 0 : video.volume);
  $("seek").disabled = !playable;
  $("timeReadout").textContent = playable
    ? `${formatClockSeconds(video.currentTime)} / ${formatClockSeconds(duration)}`
    : live ? "Live" : formatClockSeconds(video.currentTime);
  if (playable && !draggingSeek) $("seek").value = String(Math.round((video.currentTime / duration) * 1000));
  $("playerFrame").classList.toggle("is-paused", video.paused);
}

function loadHls() {
  if (window.Hls) return Promise.resolve();
  hlsLoader ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/hls.js";
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Could not load the HLS player."));
    document.head.append(script);
  });
  return hlsLoader;
}

$("playPause").addEventListener("click", () => {
  if (video.paused) void video.play().catch(() => {});
  else video.pause();
});
$("muteToggle").addEventListener("click", () => {
  viewerMuted = !video.muted;
  if (!viewerMuted && viewerVolume === 0) viewerVolume = 0.8;
  applyAudio();
  syncControls();
});
$("volume").addEventListener("input", () => {
  viewerVolume = Number($("volume").value);
  viewerMuted = viewerVolume === 0;
  applyAudio();
  syncControls();
});
$("seek").addEventListener("pointerdown", () => { draggingSeek = true; });
$("seek").addEventListener("input", () => {
  if (!Number.isFinite(video.duration)) return;
  video.currentTime = (Number($("seek").value) / 1000) * video.duration;
  syncControls();
});
$("seek").addEventListener("change", () => { draggingSeek = false; });
$("seek").addEventListener("pointerup", () => { draggingSeek = false; });
$("fullBtn").addEventListener("click", () => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void $("playerFrame").requestFullscreen();
});
$("pipBtn").addEventListener("click", async () => {
  if (document.pictureInPictureElement) {
    await document.exitPictureInPicture();
    return;
  }
  if (document.pictureInPictureEnabled) await video.requestPictureInPicture();
});
if (!document.pictureInPictureEnabled) $("pipBtn").hidden = true;
for (const eventName of ["play", "pause", "volumechange", "durationchange", "emptied"]) {
  video.addEventListener(eventName, syncControls);
}
video.addEventListener("timeupdate", () => {
  if (draggingSeek) return;
  syncControls();
});

function clearPlayback() {
  watchGeneration += 1;
  clearTimeout(playbackTimeout);
  video.onerror = null;
  video.onended = null;
  player?.destroy();
  player = undefined;
  whepPeer?.close();
  whepPeer = undefined;
  if (video.srcObject) video.srcObject = null;
  if (video.hasAttribute("src")) {
    video.removeAttribute("src");
    video.load();
  }
}

const clips = [
  {
    src: "/standby/hamsters.mp4",
    title: "Hamsters on a wheel",
    author: "Anna Frodesiak",
    license: "CC0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Dwarf_hamsters_running_on_disc.ogv"
  },
  {
    src: "/standby/kitten.mp4",
    title: "Kitten jumping on a mat",
    author: "Fumikas Sagisavas",
    license: "CC0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Kitten_jumping_on_bamboo_mat.webm"
  },
  {
    src: "/standby/otter.mp4",
    title: "Otter scrubbing up",
    author: "Uusijani",
    license: "CC0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Otter_scrubbing_up_at_Artis.ogv"
  },
  {
    src: "/standby/penguin.mp4",
    title: "Chinstrap penguin",
    author: "Aunuki",
    license: "Public domain",
    licenseUrl: "https://creativecommons.org/publicdomain/mark/1.0/",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Chinstrap_Penguin.ogv"
  },
  {
    src: "/standby/kitty.mp4",
    title: "Mr Kitty",
    author: "PseudoSkull",
    license: "CC0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:My_Cat_%22Mr_Kitty%22_or_%22Jellybelly%22.webm"
  },
  {
    src: "/standby/dogs.mp4",
    title: "Dogs in the grass",
    author: "Umngeni",
    license: "CC0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Africanis_Dogs_Resting_In_Grass.ogv"
  }
];
let standbyOrder = [];
let standbyPos = 0;
let standbyToken = 0;
let standbyTimer = 0;
let standbyFailures = 0;

function hideStandby() {
  $("standbyCredit").hidden = true;
  $("nextClip").hidden = true;
}

function leaveStandby() {
  standby = false;
  standbyToken += 1;
  clearTimeout(standbyTimer);
  standbyTimer = 0;
}

function showClip(clip) {
  const credit = $("standbyCredit");
  credit.hidden = false;
  $("nextClip").hidden = false;
  credit.replaceChildren(document.createTextNode(`${clip.title} · ${clip.author} · `));
  const license = document.createElement("a");
  license.href = clip.licenseUrl;
  license.rel = "noreferrer";
  license.target = "_blank";
  license.textContent = clip.license;
  const source = document.createElement("a");
  source.href = clip.sourceUrl;
  source.rel = "noreferrer";
  source.target = "_blank";
  source.textContent = "Wikimedia Commons";
  credit.append(license, document.createTextNode(" · "), source);
  $("playerStatus").textContent = playbackNotice || `Standby ${standbyPos + 1}/${clips.length}: ${clip.title}`;
}

function playStandby(position) {
  const token = ++standbyToken;
  clearTimeout(standbyTimer);
  standbyTimer = 0;
  clearPlayback();
  selectedStream = undefined;
  currentRecording = null;
  currentClip = null;
  currentLiveId = null;
  standby = true;
  syncClipControls();
  if (!standbyOrder.length) standbyOrder = shuffleClips(clips.length);
  standbyPos = ((position % standbyOrder.length) + standbyOrder.length) % standbyOrder.length;
  const clip = clips[standbyOrder[standbyPos]];
  video.loop = false;
  video.preload = "auto";
  applyAudio();
  showClip(clip);
  const advance = (failed) => {
    if (token !== standbyToken || !standby) return;
    if (failed) {
      standbyFailures += 1;
      if (standbyFailures >= clips.length) {
        clearTimeout(standbyTimer);
        standbyTimer = 0;
        $("playerStatus").textContent = "The standby clips are unavailable.";
        return;
      }
    } else {
      standbyFailures = 0;
    }
    const next = nextStandby(standbyOrder, standbyPos);
    standbyOrder = next.order;
    playStandby(next.position);
  };
  video.onerror = () => advance(true);
  video.onended = () => advance(false);
  video.src = clip.src;
  void video.play().catch(() => {});
  if (token === standbyToken) standbyTimer = setTimeout(() => advance(false), STANDBY_SWITCH_MS);
}

function watchStandby() {
  if (standby) return;
  standbyFailures = 0;
  playStandby(standbyPos);
}

async function watchHls(stream, generation) {
  const source = `/${stream.id}/index.m3u8`;
  const fail = () => {
    if (generation !== watchGeneration || selectedStream !== stream) return;
    unplayableUntil.set(stream.id, Date.now() + 15000);
    watchStandby();
  };
  video.onerror = fail;
  playbackTimeout = setTimeout(fail, 20000);
  try {
    await loadHls();
  } catch {
    if (video.canPlayType("application/vnd.apple.mpegurl")) video.src = source;
    else fail();
    return;
  }
  if (generation !== watchGeneration || selectedStream !== stream) return;
  if (window.Hls?.isSupported()) {
    player = new window.Hls({ lowLatencyMode: true, liveSyncDurationCount: 2 });
    player.on(window.Hls.Events.ERROR, (_event, error) => {
      if (error.fatal) fail();
    });
    player.loadSource(source);
    player.attachMedia(video);
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = source;
  } else {
    fail();
  }
}

async function watch(stream) {
  leaveStandby();
  clearPlayback();
  const generation = watchGeneration;
  selectedStream = stream;
  currentRecording = null;
  currentClip = null;
  currentLiveId = stream.id;
  syncClipControls();
  video.loop = false;
  applyAudio();
  hideStandby();
  $("playerStatus").textContent = `Connecting to ${stream.title}…`;
  const signal = AbortSignal.timeout(12000);
  try {
    const peer = await play(stream.id, signal);
    if (generation !== watchGeneration) {
      peer.close();
      return;
    }
    whepPeer = peer;
    video.srcObject = peer.remoteStream;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebRTC did not show a picture.")), 8000);
      const done = () => {
        if (video.srcObject !== peer.remoteStream || video.videoWidth === 0) return;
        clearTimeout(timer);
        video.removeEventListener("playing", done);
        resolve();
      };
      video.addEventListener("playing", done);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      done();
    });
    if (generation !== watchGeneration) return;
    void video.play().catch(() => {});
  } catch {
    if (generation !== watchGeneration) return;
    whepPeer?.close();
    whepPeer = undefined;
    if (video.srcObject) video.srcObject = null;
    $("playerStatus").textContent = `WebRTC is not reachable. Playing ${stream.title} over HLS…`;
    watchHls(stream, generation);
  }
}

video.addEventListener("canplay", () => {
  clearTimeout(playbackTimeout);
  if (video.autoplay) void video.play().catch(() => {
    $("playerStatus").textContent = "Select Play to begin watching.";
  });
});

function syncBadge() {
  const badge = $("liveBadge");
  let mode = "standby";
  let label = "Standby";
  if (holdPlayback === "recording") {
    mode = "vod";
    label = "Replay";
  } else if (holdPlayback === "clip") {
    mode = "vod";
    label = "Clip";
  } else if (selectedStream && !standby) {
    mode = "live";
    label = "Live";
  }
  badge.className = `badge ${mode}`;
  badge.textContent = label;
}

new MutationObserver(syncBadge).observe($("playerStatus"), { childList: true, characterData: true, subtree: true });

function writeLiveStatus() {
  if (standby || !selectedStream) return;
  const via = whepPeer ? "Low-latency WebRTC" : "HLS";
  const viewers = selectedStream.viewers || 0;
  const people = viewers === 1 ? "1 watching" : `${viewers} watching`;
  $("playerStatus").textContent = `Live: ${selectedStream.title}. ${people}. Unmute for sound. ${via}.`;
}

function watchLabel(stream) {
  const viewers = stream.viewers || 0;
  const people = viewers === 1 ? "1 watching" : `${viewers} watching`;
  return `Watch ${stream.title} · ${people}`;
}

let fanbaseFor = "";
async function syncFanbase() {
  const stream = !standby && selectedStream?.userId ? selectedStream : null;
  const box = $("fanbase");
  if (!stream) {
    box.hidden = true;
    fanbaseFor = "";
    return;
  }
  box.hidden = false;
  const count = stream.followers || 0;
  $("followerCount").textContent = count === 1 ? "1 follower" : `${count} followers`;
  const button = $("followBtn");
  const mine = Boolean(session?.user?.id && session.user.id === stream.userId);
  button.hidden = !session || mine;
  if (!session || mine) return;
  if (fanbaseFor === stream.userId && button.dataset.following) return;
  fanbaseFor = stream.userId;
  try {
    const state = await api(`follows/${stream.userId}`, { authorized: true });
    if (selectedStream?.userId !== stream.userId) return;
    button.textContent = state.following ? "Following" : "Follow";
    button.dataset.following = state.following ? "1" : "0";
    button.setAttribute("aria-pressed", state.following ? "true" : "false");
  } catch {
    button.hidden = true;
  }
}

$("followBtn").addEventListener("click", async () => {
  const id = selectedStream?.userId;
  if (!id || !session) return;
  const following = $("followBtn").dataset.following === "1";
  $("followBtn").disabled = true;
  try {
    await api(`follows/${id}`, { authorized: true, method: following ? "DELETE" : "POST" });
    fanbaseFor = "";
    await refreshStreams();
  } catch (error) {
    $("playerStatus").textContent = error.message;
  } finally {
    $("followBtn").disabled = false;
  }
});

let audienceSaving = false;
async function refreshAudience() {
  if (!session?.user?.operator || audienceSaving) return;
  try {
    const report = await api("audience", { authorized: true });
    $("audienceToggle").checked = Boolean(report.enabled);
    const watching = (report.accounts || []).filter((account) => account.watching).length;
    $("audienceStatus").textContent = report.enabled
      ? `${report.accounts.length} accounts. ${watching} in a live stream.`
      : `${report.accounts.length} accounts. Joining is off.`;
    $("audienceList").replaceChildren(...(report.accounts || []).map((account) => {
      const item = document.createElement("li");
      const who = document.createElement("span");
      who.className = "audience-who";
      const avatar = document.createElement("span");
      avatar.className = "avatar";
      avatar.setAttribute("aria-hidden", "true");
      avatar.style.background = `hsl(${Number(account.avatarHue) || 220} 42% 42%)`;
      avatar.textContent = (account.displayName || account.username || "?").slice(0, 1);
      const name = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = account.displayName || account.username;
      const bio = document.createElement("small");
      bio.textContent = account.bio || "";
      name.append(title, bio);
      who.append(avatar, name);
      const state = document.createElement("span");
      state.textContent = `${account.watching ? "Watching" : "Idle"} · ${account.follows || 0} following`;
      item.append(who, state);
      return item;
    }));
  } catch (error) {
    $("audienceStatus").textContent = error.message;
  }
}

function closeSafety() {
  $("safety").hidden = true;
  if (safetyTimer) clearInterval(safetyTimer);
  safetyTimer = 0;
}
function openSafety() {
  if (!(session?.user.operator || session?.user.moderator)) return;
  $("safety").hidden = false;
  void refreshSafety();
  if (!safetyTimer) safetyTimer = setInterval(() => { void refreshSafety(); }, 4000);
}
function safetyCard(title, body) {
  const item = document.createElement("li");
  item.className = "safety-card";
  const heading = document.createElement("strong");
  heading.textContent = title;
  item.append(heading);
  if (body) item.append(body);
  return item;
}
function emptySafety(text) {
  const item = document.createElement("li");
  item.className = "hint";
  item.textContent = text;
  return item;
}
async function refreshSafety() {
  if ($("safety").hidden || !(session?.user.operator || session?.user.moderator)) return;
  try {
    const [live, alerts, suspended, audit] = await Promise.all([
      api("moderation/live", { authorized: true }),
      api("moderation/alerts", { authorized: true }),
      api("moderation/suspended", { authorized: true }),
      api("moderation/audit", { authorized: true })
    ]);
    const streams = live.streams || [];
    $("safetyLive").replaceChildren(...(streams.length ? streams.map((stream) => {
      const copy = document.createElement("p");
      const name = stream.username || "Broadcaster";
      const viewers = stream.viewers || 0;
      copy.textContent = `${name} · ${viewers === 1 ? "1 watching" : `${viewers} watching`} · ${stream.alerts || 0} open alerts`;
      const actions = document.createElement("div");
      actions.className = "mod-actions";
      const watchBtn = document.createElement("button");
      watchBtn.type = "button";
      watchBtn.textContent = "Watch";
      watchBtn.addEventListener("click", () => {
        closeSafety();
        holdPlayback = "";
        watch(stream);
      });
      const endBtn = document.createElement("button");
      endBtn.type = "button";
      endBtn.className = "danger";
      endBtn.textContent = "End stream";
      endBtn.addEventListener("click", () => moderate("moderation/streams/" + stream.id + "/end", { reason: "Ended from the live list" }, endBtn));
      actions.append(watchBtn, endBtn);
      const card = safetyCard(stream.title || "Untitled", copy);
      card.append(actions);
      return card;
    }) : [emptySafety("No broadcasts are live.")]));
    const openAlerts = alerts.alerts || [];
    $("safetyAlerts").replaceChildren(...(openAlerts.length ? openAlerts.map((alert) => {
      const copy = document.createElement("p");
      const when = alert.createdAt ? new Date(alert.createdAt).toLocaleString() : "";
      copy.textContent = `${alert.username || "Account"} · ${alert.contentType || "item"} · ${when}`;
      const snippet = document.createElement("p");
      snippet.textContent = alert.snippet || "";
      const severity = document.createElement("p");
      severity.className = alert.severity === "high" ? "severity-high" : "severity-medium";
      severity.textContent = `${alert.severity || "medium"} · ${alert.reason || alert.category}`;
      const actions = document.createElement("div");
      actions.className = "mod-actions";
      const dismiss = document.createElement("button");
      dismiss.type = "button";
      dismiss.textContent = "Dismiss";
      dismiss.addEventListener("click", () => moderate(`moderation/alerts/${alert.id}/dismiss`, {}, dismiss));
      actions.append(dismiss);
      if (alert.messageId && alert.room) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "danger";
        remove.textContent = "Delete message";
        remove.addEventListener("click", () => moderate("moderation/messages/delete", {
          room: alert.room, messageId: alert.messageId, alertId: alert.id
        }, remove));
        actions.append(remove);
      }
      if (alert.streamId) {
        const end = document.createElement("button");
        end.type = "button";
        end.className = "danger";
        end.textContent = "End stream";
        end.addEventListener("click", () => moderate(`moderation/streams/${alert.streamId}/end`, { reason: alert.category }, end));
        actions.append(end);
      }
      if (alert.userId) {
        const suspend = document.createElement("button");
        suspend.type = "button";
        suspend.textContent = "Suspend";
        suspend.addEventListener("click", () => moderate(`moderation/users/${alert.userId}/suspension`, {
          suspended: true, reason: alert.category
        }, suspend));
        actions.append(suspend);
      }
      const card = safetyCard(alert.category || "Alert", copy);
      card.append(severity, snippet, actions);
      return card;
    }) : [emptySafety("No open alerts.")]));
    const held = suspended.accounts || [];
    $("safetySuspended").replaceChildren(...(held.length ? held.map((account) => {
      const actions = document.createElement("div");
      actions.className = "mod-actions";
      const restore = document.createElement("button");
      restore.type = "button";
      restore.textContent = "Unsuspend";
      restore.addEventListener("click", () => moderate(`moderation/users/${account.id}/suspension`, {
        suspended: false, reason: "Restored from the safety monitor"
      }, restore));
      actions.append(restore);
      const card = safetyCard(account.username || account.id, null);
      card.append(actions);
      return card;
    }) : [emptySafety("Nobody is suspended.")]));
    const entries = audit.audit || [];
    $("safetyAudit").replaceChildren(...(entries.length ? entries.map((entry) => {
      const copy = document.createElement("p");
      const when = entry.createdAt ? new Date(entry.createdAt).toLocaleString() : "";
      copy.textContent = `${entry.actorUsername || entry.actorKind || "Safety monitor"} · ${entry.target || ""} · ${when}`;
      const reason = document.createElement("p");
      reason.textContent = entry.reason || "";
      const card = safetyCard(entry.action || "Action", copy);
      if (entry.reason) card.append(reason);
      return card;
    }) : [emptySafety("No moderation actions yet.")]));
    $("safetyStatus").textContent = `${streams.length} live. ${openAlerts.length} open alerts.`;
  } catch (error) {
    $("safetyStatus").textContent = error.message;
  }
}
async function moderate(path, body, button) {
  if (button) button.disabled = true;
  try {
    await api(path, { authorized: true, body });
    await refreshSafety();
  } catch (error) {
    $("safetyStatus").textContent = error.message;
  } finally {
    if (button) button.disabled = false;
  }
}
$("safetyOpen").addEventListener("click", openSafety);
$("closeSafety").addEventListener("click", closeSafety);
$("closeSafetyBtn").addEventListener("click", closeSafety);

$("audienceToggle").addEventListener("change", async () => {
  if (!session?.user?.operator) return;
  audienceSaving = true;
  const enabled = $("audienceToggle").checked;
  try {
    await api("audience", { authorized: true, body: { enabled } });
  } catch (error) {
    $("audienceStatus").textContent = error.message;
    $("audienceToggle").checked = !enabled;
  } finally {
    audienceSaving = false;
    void refreshAudience();
  }
});

video.addEventListener("playing", () => {
  if (standby) {
    standbyFailures = 0;
    const clip = clips[standbyOrder[standbyPos]];
    $("playerStatus").textContent = playbackNotice || `Standby ${standbyPos + 1}/${clips.length}: ${clip.title}`;
    playbackNotice = "";
  } else if (selectedStream) writeLiveStatus();
});
$("nextClip").addEventListener("click", () => {
  if (!standby) return;
  standbyFailures = 0;
  const next = nextStandby(standbyOrder, standbyPos);
  standbyOrder = next.order;
  playStandby(next.position);
});

let displayedStreamIds;
async function refreshStreams() {
  try {
    const { streams } = await api("streams");
    if (!holdPlayback && !streams.some(({ id }) => id === selectedStream?.id)) {
      const available = streams.find(({ id }) => (unplayableUntil.get(id) ?? 0) <= Date.now());
      if (available) watch(available);
      else watchStandby();
    }
    for (const id of unplayableUntil.keys()) {
      if (!streams.some((stream) => stream.id === id)) unplayableUntil.delete(id);
    }
    $("offlineNote").hidden = streams.length > 0;
    const fresh = streams.find(({ id }) => id === selectedStream?.id);
    if (fresh) selectedStream = fresh;
    if ($("playerStatus").textContent.startsWith("Live:")) writeLiveStatus();
    void syncFanbase();
    if (session?.user?.operator) void refreshAudience();
    const ids = streams.map(({ id }) => id).join(",");
    if (displayedStreamIds === ids) {
      const buttons = [...$("streamsList").querySelectorAll("button")];
      if (buttons.length === streams.length) {
        streams.forEach((stream, index) => { buttons[index].textContent = watchLabel(stream); });
      }
      return;
    }
    displayedStreamIds = ids;
    const focusWasInList = $("streamsList").contains(document.activeElement);
    $("streamsList").replaceChildren(...streams.map((stream) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.textContent = watchLabel(stream);
      button.addEventListener("click", () => {
        holdPlayback = "";
        watch(stream);
      });
      item.append(button);
      return item;
    }));
    if (focusWasInList) $("refreshStreams").focus();
    void refreshLibrary();
  } catch {
    if (!selectedStream && !holdPlayback) watchStandby();
  }
}

async function refreshBroadcasts() {
  const activeSession = session;
  try {
    const { streams } = await api("stream/manage", { authorized: true });
    if (session !== activeSession) return;
    $("studioBroadcasts").replaceChildren(...streams.filter((stream) => stream.source === "browser").map((stream) => {
      const end = document.createElement("button");
      end.className = "danger";
      end.textContent = `End ${stream.title}`;
      end.hidden = broadcast?.stream?.id === stream.id;
      end.addEventListener("click", async () => {
        try {
          await api("stream/end", { authorized: true, body: { id: stream.id } });
          await Promise.all([refreshBroadcasts(), refreshStreams()]);
        } catch (error) {
          $("studioStatus").textContent = error.message;
        }
      });
      return end;
    }));
    $("broadcasts").replaceChildren(...streams.filter((stream) => stream.source === "obs").map((stream) => {
      const card = document.createElement("section");
      const title = document.createElement("h3");
      title.textContent = stream.title;
      const credentials = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Show OBS settings";
      const instructions = document.createElement("pre");
      instructions.className = "keybox";
      instructions.textContent = `Service: Custom\nServer: rtmp://${location.hostname}:1935\nStream key: ${stream.id}?key=${stream.streamKey}`;
      credentials.append(summary, instructions);
      const end = document.createElement("button");
      end.className = "danger";
      end.textContent = "End broadcast";
      end.addEventListener("click", async () => {
        end.disabled = true;
        try {
          await api("stream/end", { authorized: true, body: { id: stream.id } });
          $("operatorStatus").textContent = `Ended ${stream.title}.`;
          await Promise.all([refreshBroadcasts(), refreshStreams()]);
          $("startForm").elements.title.focus();
        } catch (error) {
          $("operatorStatus").textContent = error.message;
        } finally {
          end.disabled = false;
        }
      });
      const recordBtn = document.createElement("button");
      recordBtn.type = "button";
      recordBtn.className = "secondary";
      recordBtn.textContent = stream.record ? "Stop recording" : "Record";
      recordBtn.addEventListener("click", async () => {
        recordBtn.disabled = true;
        try {
          await api("stream/record", { authorized: true, body: { id: stream.id, record: !stream.record } });
          await refreshBroadcasts();
        } catch (error) {
          $("operatorStatus").textContent = error.message;
          recordBtn.disabled = false;
        }
      });
      card.append(title, credentials, recordBtn, end);
      return card;
    }));
  } catch (error) {
    $("studioStatus").textContent = error.message;
  }
}

$("startForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button");
  submit.disabled = true;
  try {
    await api("stream/start", { authorized: true, body: { title: form.elements.title.value, record: $("recordObs").checked } });
    form.reset();
    $("operatorStatus").textContent = "Broadcast created. Open its OBS settings to connect your encoder.";
    await Promise.all([refreshBroadcasts(), refreshStreams()]);
  } catch (error) {
    $("operatorStatus").textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

$("refreshStreams").addEventListener("click", () => {
  holdPlayback = "";
  selectedStream = undefined;
  leaveStandby();
  void refreshStreams();
});
refreshStreams();
setInterval(refreshStreams, 2000);

const studioForm = $("studioForm");
const preview = $("previewVideo");
const studioStatus = $("studioStatus");

function fillDeviceSelect(select, devices, selectedId, emptyLabel) {
  const previous = select.value;
  select.replaceChildren();
  if (!devices.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = emptyLabel;
    select.append(option);
    return;
  }
  for (const device of devices) {
    const option = document.createElement("option");
    option.value = device.deviceId;
    option.textContent = device.label || `${emptyLabel} ${select.length + 1}`;
    select.append(option);
  }
  if ([...select.options].some((option) => option.value === (selectedId || previous))) {
    select.value = selectedId || previous;
  }
}

function deviceConstraints() {
  const video = $("cameraSelect").value ? { deviceId: { exact: $("cameraSelect").value } } : true;
  const audio = $("micSelect").value ? { deviceId: { exact: $("micSelect").value } } : true;
  return { video, audio };
}

let stopMeter = () => {};

function startMeter(stream) {
  stopMeter();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx || !stream.getAudioTracks().length) return;
  const ctx = new AudioCtx();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  const bar = $("micLevel");
  $("micMeter").hidden = false;
  let frame = 0;
  const tick = () => {
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    let count = 0;
    for (let index = 0; index < data.length; index += 8) {
      const sample = (data[index] - 128) / 128;
      sum += sample * sample;
      count += 1;
    }
    const level = Math.min(1, Math.sqrt(sum / count) * 5);
    bar.style.transform = `scaleX(${level.toFixed(3)})`;
    frame = requestAnimationFrame(tick);
  };
  void ctx.resume();
  tick();
  stopMeter = () => {
    cancelAnimationFrame(frame);
    source.disconnect();
    void ctx.close().catch(() => {});
    $("micMeter").hidden = true;
    stopMeter = () => {};
  };
}

function markStep(element, state) {
  element.classList.toggle("is-done", state === "done");
  element.classList.toggle("is-current", state === "current");
}

function syncSteps() {
  const named = studioForm.elements.title.value.trim().length > 0;
  const previewing = Boolean(broadcast);
  const live = Boolean(broadcast?.stream);
  markStep($("stepName"), named || previewing ? "done" : "current");
  markStep($("stepPreview"), previewing ? "done" : "current");
  markStep($("stepLive"), live ? "done" : previewing ? "current" : "");
  $("previewPlaceholder").hidden = !preview.hidden;
}

function syncStudio() {
  const live = Boolean(broadcast?.stream);
  $("previewBtn").disabled = pendingPreview || live;
  $("cameraSelect").disabled = pendingPreview || live || !broadcast;
  $("micSelect").disabled = pendingPreview || live || !broadcast;
  $("goLiveBtn").disabled = !broadcast || broadcast.starting || live;
  $("stopCaptureBtn").disabled = !broadcast;
  $("stopCaptureBtn").textContent = live ? "Stop streaming" : "Stop preview";
  $("muteBtn").hidden = !broadcast?.media.getAudioTracks().length;
  $("cameraOffBtn").hidden = !broadcast?.media.getVideoTracks().length;
  syncSteps();
}

async function stopBroadcast(message = "Streaming stopped.") {
  const current = broadcast;
  if (!current) return;
  broadcast = undefined;
  current.cancel.abort();
  current.peer?.close();
  current.media.getTracks().forEach((track) => track.stop());
  stopMeter();
  preview.srcObject = null;
  preview.hidden = true;
  studioStatus.textContent = message;
  syncStudio();
  try {
    const stream = current.stream ?? await current.creation?.catch(() => undefined);
    if (!stream) return;
    await api("stream/end", { authorized: true, body: { id: stream.id } });
  } catch (error) {
    studioStatus.textContent = error.message;
  }
  await Promise.all([refreshBroadcasts(), refreshStreams()]);
}

async function openPreview() {
  const owner = session;
  pendingPreview = true;
  syncStudio();
  const previous = broadcast;
  try {
    const media = await navigator.mediaDevices.getUserMedia(previous ? deviceConstraints() : { video: true, audio: true });
    if (session !== owner) {
      media.getTracks().forEach((track) => track.stop());
      return;
    }
    previous?.cancel.abort();
    previous?.media.getTracks().forEach((track) => track.stop());
    const devices = await navigator.mediaDevices.enumerateDevices();
    const settings = {
      video: media.getVideoTracks()[0]?.getSettings().deviceId,
      audio: media.getAudioTracks()[0]?.getSettings().deviceId
    };
    fillDeviceSelect($("cameraSelect"), devices.filter((device) => device.kind === "videoinput"), settings.video, "Camera");
    fillDeviceSelect($("micSelect"), devices.filter((device) => device.kind === "audioinput"), settings.audio, "Microphone");
    broadcast = { media, cancel: new AbortController() };
    for (const track of media.getTracks()) {
      track.addEventListener("ended", () => {
        if (broadcast?.media === media) void stopBroadcast("The camera or microphone stopped.");
      }, { once: true });
    }
    preview.srcObject = media;
    preview.hidden = false;
    try { startMeter(media); } catch { $("micMeter").hidden = true; }
    $("muteBtn").textContent = "Mute";
    $("cameraOffBtn").textContent = "Camera off";
    studioStatus.textContent = "Preview is only on this computer. Start streaming when you are ready.";
  } catch (error) {
    studioStatus.textContent = mediaError(error);
  } finally {
    pendingPreview = false;
    syncStudio();
  }
}

studioForm.elements.title.addEventListener("input", syncSteps);
$("previewBtn").addEventListener("click", () => void openPreview());
for (const select of [$("cameraSelect"), $("micSelect")]) {
  select.addEventListener("change", () => {
    if (broadcast && !broadcast.stream && !pendingPreview) void openPreview();
  });
}
$("muteBtn").addEventListener("click", () => {
  const track = broadcast?.media.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  $("muteBtn").textContent = track.enabled ? "Mute" : "Unmute";
});
$("cameraOffBtn").addEventListener("click", () => {
  const track = broadcast?.media.getVideoTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  $("cameraOffBtn").textContent = track.enabled ? "Camera off" : "Camera on";
});

studioForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const current = broadcast;
  if (!current || current.starting || current.stream) return;
  const title = studioForm.elements.title.value.trim();
  if (!title) {
    studioStatus.textContent = "Enter a title first.";
    return;
  }
  current.starting = true;
  syncStudio();
  studioStatus.textContent = "Connecting to the media server…";
  try {
    current.creation = api("stream/start", {
      authorized: true,
      body: { title, source: "browser", record: $("recordBroadcast").checked }
    });
    current.stream = await current.creation;
    if (broadcast !== current) return;
    current.peer = new RTCPeerConnection({ iceServers });
    const signal = AbortSignal.any([current.cancel.signal, AbortSignal.timeout(20000)]);
    await publish(current.peer, current.media, current.stream, signal);
    await connected(current.peer, signal);
    if (broadcast !== current) return;
    studioStatus.textContent = "You are live. Viewers switch from the standby clips to this camera.";
    current.peer.addEventListener("connectionstatechange", () => {
      if (broadcast === current && current.peer.connectionState === "failed") void stopBroadcast("The stream connection was lost.");
    });
    await Promise.all([refreshBroadcasts(), refreshStreams()]);
  } catch (error) {
    if (broadcast === current) await stopBroadcast(error.message || "Could not start the stream.");
  } finally {
    if (broadcast === current) {
      current.starting = false;
      syncStudio();
    }
  }
});

$("stopCaptureBtn").addEventListener("click", () => void stopBroadcast());
$("recordBroadcast").addEventListener("change", async () => {
  if (!broadcast?.stream) return;
  const record = $("recordBroadcast").checked;
  try {
    await api("stream/record", { authorized: true, body: { id: broadcast.stream.id, record } });
    studioStatus.textContent = record ? "Recording is on." : "Recording is off. Anything already saved is kept.";
  } catch (error) {
    $("recordBroadcast").checked = !record;
    studioStatus.textContent = error.message;
  }
});

function syncClipControls() {
  $("clipControls").hidden = !session || !currentLiveId;
  $("vodClip").hidden = !session || !currentRecording;
}

function mediaCard({ title, when, duration, onOpen, href }) {
  const item = document.createElement("li");
  item.className = "card";
  const open = href ? document.createElement("a") : document.createElement("button");
  open.className = "card-hit";
  if (href) open.href = href;
  else {
    open.type = "button";
    open.addEventListener("click", onOpen);
  }
  const thumb = document.createElement("span");
  thumb.className = "thumb";
  thumb.setAttribute("aria-hidden", "true");
  const length = document.createElement("span");
  length.className = "duration";
  length.textContent = duration;
  thumb.append(length);
  const meta = document.createElement("span");
  meta.className = "card-meta";
  const name = document.createElement("span");
  name.className = "card-title";
  name.textContent = title;
  const date = document.createElement("span");
  date.className = "card-date";
  date.textContent = when;
  meta.append(name, date);
  open.append(thumb, meta);
  item.append(open);
  return item;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function playFile(src, status, kind) {
  holdPlayback = kind;
  currentLiveId = null;
  leaveStandby();
  clearPlayback();
  selectedStream = undefined;
  hideStandby();
  video.loop = false;
  video.preload = "auto";
  applyAudio();
  video.src = src;
  $("playerStatus").textContent = status;
  syncClipControls();
  void video.play().catch(() => {});
}

function returnToStandby(notice = "") {
  holdPlayback = "";
  currentRecording = null;
  currentClip = null;
  playbackNotice = notice;
  watchStandby();
}

function playRecording(recording) {
  currentClip = null;
  currentRecording = recording;
  const seconds = Math.max(1, Math.round(recording.durationMs / 1000));
  $("clipStart").value = "0";
  $("clipEnd").max = String(seconds);
  $("clipEnd").value = String(Math.min(15, seconds));
  playFile(recording.url || `/recordings/${recording.streamId}/final.mp4`, `Recording: ${recording.title}. Unmute for sound.`, "recording");
}

async function refreshLibrary() {
  try {
    const headers = session ? { Authorization: `Bearer ${session.accessToken}` } : {};
    const [recordingsResponse, clipsResponse] = await Promise.all([
      fetch("/api/recordings", { headers }),
      fetch("/api/clips", { headers })
    ]);
    if (!recordingsResponse.ok || !clipsResponse.ok) return;
    const { recordings } = await recordingsResponse.json();
    const { clips: saved } = await clipsResponse.json();
    $("recordingsList").replaceChildren(...(recordings.length ? recordings : [{ empty: true }]).map((recording) => {
      if (recording.empty) {
        return emptyState("No past streams yet", "When a broadcast ends, it shows up here with its length. Delete stays with the owner and the operator.");
      }
      const when = new Date(recording.startedAt).toLocaleString();
      const item = mediaCard({
        title: recording.title,
        when,
        duration: formatDuration(recording.durationMs),
        onOpen: () => playRecording(recording)
      });
      if (recording.canDelete) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "danger card-delete";
        remove.textContent = "Delete";
        remove.addEventListener("click", async () => {
          if (!window.confirm(`Delete “${recording.title}” and the clips made from it?`)) return;
          remove.disabled = true;
          try {
            await api(`recordings/${recording.id}`, { authorized: true, method: "DELETE" });
            const playing = currentRecording?.id === recording.id || currentClip?.recordingId === recording.id;
            if (playing) returnToStandby("This recording was deleted.");
            await refreshLibrary();
          } catch (error) {
            $("clipStatus").textContent = error.message;
            remove.disabled = false;
          }
        });
        item.append(remove);
      }
      return item;
    }));
    $("clipsList").replaceChildren(...(saved.length ? saved : [{ empty: true }]).map((clip) => {
      if (clip.empty) {
        return emptyState("No clips yet", "A signed-in viewer can save up to 60 seconds. The link plays for anyone.");
      }
      const item = mediaCard({
        title: clip.title,
        when: clip.createdAt ? new Date(clip.createdAt).toLocaleString() : "",
        duration: formatDuration(clip.durationMs),
        href: `/clip/${clip.id}`
      });
      if (clip.canDelete) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "danger card-delete";
        remove.textContent = "Delete";
        remove.addEventListener("click", async () => {
          if (!window.confirm(`Delete “${clip.title}”?`)) return;
          remove.disabled = true;
          try {
            await api(`clips/${clip.id}`, { authorized: true, method: "DELETE" });
            if (currentClip?.id === clip.id) returnToStandby("This clip was deleted.");
            await refreshLibrary();
          } catch (error) {
            $("clipStatus").textContent = error.message;
            remove.disabled = false;
          }
        });
        item.append(remove);
      }
      return item;
    }));
  } catch {
    if ($("recordingsList").querySelector(".skeleton")) {
      $("recordingsList").replaceChildren(emptyState("Past streams are unavailable", "Refresh the page when the connection is back."));
    }
    if ($("clipsList").querySelector(".skeleton")) {
      $("clipsList").replaceChildren(emptyState("Clips are unavailable", "Refresh the page when the connection is back."));
    }
  }
}

function emptyState(title, copy) {
  const item = document.createElement("li");
  item.className = "empty";
  const icon = document.createElement("span");
  icon.className = "empty-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "▶";
  const heading = document.createElement("strong");
  heading.textContent = title;
  const detail = document.createElement("p");
  detail.textContent = copy;
  item.append(icon, heading, detail);
  return item;
}

async function saveLiveClip(seconds) {
  if (!currentLiveId) return;
  $("clipStatus").textContent = "Cutting the clip…";
  try {
    const clip = await api("clips", { authorized: true, body: { streamId: currentLiveId, seconds } });
    $("clipStatus").textContent = `Saved. Share ${location.origin}/clip/${clip.id}`;
    await refreshLibrary();
  } catch (error) {
    $("clipStatus").textContent = error.message;
  }
}

$("clip30").addEventListener("click", () => void saveLiveClip(30));
$("clip60").addEventListener("click", () => void saveLiveClip(60));
$("vodClip").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentRecording) return;
  const startMs = Math.round(Number($("clipStart").value) * 1000);
  const endMs = Math.round(Number($("clipEnd").value) * 1000);
  $("clipStatus").textContent = "Cutting the clip…";
  try {
    const clip = await api("clips", {
      authorized: true,
      body: { recordingId: currentRecording.id, startMs, endMs, title: `${currentRecording.title} clip` }
    });
    $("clipStatus").textContent = `Saved. Share ${location.origin}/clip/${clip.id}`;
    await refreshLibrary();
  } catch (error) {
    $("clipStatus").textContent = error.message;
  }
});

async function playSharedClip(id) {
  try {
    const clip = await api(`clips/${id}`);
    currentRecording = null;
    playFile(clip.url, `Clip: ${clip.title}. Unmute for sound.`, "clip");
    currentClip = { id: clip.id, recordingId: clip.recordingId || null };
  } catch (error) {
    if (error.status === 404) {
      returnToStandby("This clip was deleted.");
      return;
    }
    holdPlayback = "";
    $("playerStatus").textContent = error.message;
  }
}

if (sharedClipId) void playSharedClip(sharedClipId);
window.addEventListener("pagehide", () => {
  if (!broadcast) return;
  broadcast.peer?.close();
  broadcast.media.getTracks().forEach((track) => track.stop());
  if (broadcast.stream && session) {
    void fetch("/api/stream/end", {
      keepalive: true,
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.accessToken}` },
      body: JSON.stringify({ id: broadcast.stream.id })
    }).catch(() => {});
  }
});
