import { between, GREETINGS, joinDelays, LINES, pickLine, shuffle } from "./bot_roster.js";

const ROOM = "lobby";

export function createAudience({
  roster = [],
  loadRoster,
  random = Math.random,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (timer) => clearTimeout(timer),
  connect,
  follow,
  config = {}
}) {
  const settings = {
    enabled: config.enabled !== false,
    joinMin: config.joinMin ?? 15000,
    joinMax: config.joinMax ?? 90000,
    greetMin: config.greetMin ?? 2000,
    greetMax: config.greetMax ?? 8000,
    followMin: config.followMin ?? 3000,
    followMax: config.followMax ?? 12000,
    chatMin: config.chatMin ?? 20000,
    chatMax: config.chatMax ?? 70000,
    chatChance: config.chatChance ?? 0.62,
    wanderMin: config.wanderMin ?? 25000,
    wanderMax: config.wanderMax ?? 50000,
    awayMin: config.awayMin ?? 8000,
    awayMax: config.awayMax ?? 20000
  };
  let people = [...roster];
  let enabled = settings.enabled;
  let last = { rows: [], live: [] };
  const sessions = new Map();
  const followed = new Set();

  function later(session, ms, fn) {
    let timer;
    timer = schedule(async () => {
      session.timers.delete(timer);
      if (!session.alive) return;
      await fn();
    }, ms);
    session.timers.add(timer);
  }

  function stopSession(id) {
    const session = sessions.get(id);
    if (!session) return;
    session.alive = false;
    for (const timer of session.timers) cancel(timer);
    session.timers.clear();
    for (const socket of session.sockets.values()) {
      try { socket.close(); } catch { /* already gone */ }
    }
    session.sockets.clear();
    session.present.clear();
    sessions.delete(id);
  }

  function stopAll() {
    for (const id of [...sessions.keys()]) stopSession(id);
  }

  async function ensurePeople() {
    if (people.length || !loadRoster) return;
    try {
      const loaded = await loadRoster();
      if (Array.isArray(loaded) && loaded.length) people = loaded;
    } catch {
      people = people.length ? people : [];
    }
  }

  async function openChat(session, bot) {
    if (!connect) return;
    try {
      const socket = await connect(bot, ROOM);
      if (!session.alive || !session.present.has(bot.id)) {
        socket.close();
        return;
      }
      session.sockets.set(bot.id, socket);
    } catch {
      if (!session.alive || !session.present.has(bot.id)) return;
      later(session, 5000, () => openChat(session, bot));
    }
  }

  function say(session, bot, pool, attempt = 0) {
    if (!session.alive || !session.present.has(bot.id)) return;
    const socket = session.sockets.get(bot.id);
    if (!socket) {
      if (attempt < 3) later(session, 1000, () => say(session, bot, pool, attempt + 1));
      return;
    }
    const recent = session.recent.get(bot.id) || [];
    const line = pickLine(pool, recent, random);
    session.recent.set(bot.id, recent);
    socket.send(line);
  }

  function talk(session, bot) {
    later(session, between(settings.chatMin, settings.chatMax, random), () => {
      if (!session.alive) return;
      if (session.present.has(bot.id) && random() < settings.chatChance) say(session, bot, LINES);
      talk(session, bot);
    });
  }

  function wander(session, stream, bot) {
    later(session, between(settings.wanderMin, settings.wanderMax, random), () => {
      if (!session.alive) return;
      const stepOut = session.present.has(bot.id) && session.present.size > 2 && random() < 0.45;
      if (stepOut) {
        session.present.delete(bot.id);
        const socket = session.sockets.get(bot.id);
        session.sockets.delete(bot.id);
        try { socket?.close(); } catch { /* already gone */ }
        later(session, between(settings.awayMin, settings.awayMax, random), () => enter(session, stream, bot, false));
      }
      wander(session, stream, bot);
    });
  }

  async function rememberFollow(session, bot, streamerId) {
    if (!follow || !streamerId) return;
    const key = `${bot.id}:${streamerId}`;
    if (followed.has(key) || !session.alive) return;
    try {
      await follow(bot.id, streamerId);
      followed.add(key);
    } catch {
      /* the next arrival can try again */
    }
  }

  async function enter(session, stream, bot, first) {
    if (!session.alive || session.present.has(bot.id)) return;
    session.present.add(bot.id);
    await openChat(session, bot);
    if (!first || !session.alive) return;
    later(session, between(settings.greetMin, settings.greetMax, random), () => say(session, bot, GREETINGS));
    later(session, between(settings.followMin, settings.followMax, random), () => rememberFollow(session, bot, stream.userId));
    talk(session, bot);
    wander(session, stream, bot);
  }

  function startSession(stream) {
    const session = {
      alive: true,
      present: new Set(),
      sockets: new Map(),
      timers: new Set(),
      recent: new Map()
    };
    sessions.set(stream.id, session);
    const arriving = shuffle(people, random);
    const delays = joinDelays(arriving.length, settings.joinMin, settings.joinMax, random);
    arriving.forEach((bot, index) => {
      later(session, delays[index] ?? settings.joinMin, () => enter(session, stream, bot, true));
    });
  }

  function reconcile() {
    const rowIds = new Set(last.rows.map((stream) => stream.id));
    const liveIds = new Set(Array.isArray(last.live) ? last.live.map((stream) => stream.id) : []);
    for (const id of [...sessions.keys()]) {
      if (!enabled || !rowIds.has(id) || (Array.isArray(last.live) && !liveIds.has(id))) stopSession(id);
    }
    if (!enabled || !people.length || !Array.isArray(last.live)) return;
    for (const stream of last.live) {
      if (!sessions.has(stream.id)) startSession(stream);
    }
  }

  return {
    async update(snapshot) {
      last = {
        rows: snapshot.rows || [],
        live: snapshot.live === undefined ? snapshot.rows || [] : snapshot.live
      };
      await ensurePeople();
      reconcile();
    },
    async poll(listLive) {
      if (!listLive) return;
      const snapshot = await listLive();
      await this.update(snapshot);
    },
    setEnabled(value) {
      enabled = Boolean(value);
      if (!enabled) stopAll();
      else reconcile();
      return enabled;
    },
    viewers(id) {
      return sessions.get(id)?.present.size || 0;
    },
    status() {
      return {
        enabled,
        accounts: people.map((bot) => ({
          id: bot.id,
          username: bot.username,
          displayName: bot.displayName || bot.username,
          bio: bot.bio || "",
          avatarHue: bot.avatarHue,
          watching: [...sessions.values()].some((session) => session.present.has(bot.id))
        }))
      };
    },
    stop: stopAll
  };
}
