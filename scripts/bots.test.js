import assert from "node:assert/strict";
import { AUDIENCE, GREETINGS, LINES, joinDelays, pickLine } from "../bot_roster.js";
import { ensureAudience } from "../auth_audience.js";
import { createAudience } from "../bot_engagement.js";

assert.equal(AUDIENCE.length, 10);
assert.equal(new Set(AUDIENCE.map((persona) => persona.username)).size, 10);
assert.equal(new Set(AUDIENCE.map((persona) => persona.email)).size, 10);
for (const persona of AUDIENCE) {
  assert.match(persona.username, /^[a-z0-9._-]{3,32}$/);
  assert.ok(persona.displayName && persona.bio && !/\bbot\b/i.test(`${persona.displayName} ${persona.bio} ${persona.username}`));
}
for (const line of [...GREETINGS, ...LINES]) assert.equal(/\bbot\b/i.test(line), false);
assert.ok(new Set([...GREETINGS, ...LINES]).size >= 30);

const spread = joinDelays(10, 15000, 90000, () => 0.5);
assert.equal(spread.length, 10);
assert.equal(spread[0], 15000);
assert.equal(spread[9], 90000);
assert.ok(spread.every((delay, index) => delay >= 15000 && delay <= 90000 && (index === 0 || delay >= spread[index - 1])));
assert.notEqual(spread[0], spread[9]);

const recent = [];
const spoken = new Set();
for (let index = 0; index < 20; index += 1) spoken.add(pickLine(LINES, recent, Math.random));
assert.ok(spoken.size > 5);

function memoryStore(seed = []) {
  const users = [...seed];
  return {
    users,
    findByEmail: async (email) => users.find((user) => user.email === email) || null,
    findByUsername: async (username) => users.find((user) => user.username === username) || null,
    create: async (doc) => {
      const user = { ...doc, id: `id-${users.length}` };
      users.push(user);
      return user;
    },
    save: async (user) => user
  };
}

const plains = [];
const logs = [];
let hashes = 0;
const store = memoryStore();
const password = "audience-secret-value";
const seeded = await ensureAudience({
  ...store,
  hash: async (plain) => {
    hashes += 1;
    assert.equal(plains.includes(plain) || plain === password, true);
    return `hashed-${plain.length}`;
  },
  password: "",
  randomPassword: () => {
    const value = `pw-${plains.length}-secret`;
    plains.push(value);
    return value;
  },
  log: (message) => logs.push(message)
});
assert.equal(seeded.length, 10);
assert.equal(hashes, 10);
assert.equal(JSON.stringify(store.users).includes("secret"), false);
assert.ok(store.users.every((user) => user.bot === true && user.passwordHash.startsWith("hashed-") && user.password === undefined));
const again = await ensureAudience({
  ...store,
  hash: async () => { hashes += 1; return "hashed-again"; },
  password: "",
  randomPassword: () => { throw new Error("a second seed asked for a new password"); },
  log: (message) => logs.push(message)
});
assert.equal(again.length, 10);
assert.equal(hashes, 10);
assert.deepEqual(again.map((account) => account.username), seeded.map((account) => account.username));
assert.ok(logs.every((line) => !line.includes(password) && !line.includes("secret")));

hashes = 0;
const withPassword = memoryStore();
const logsWithPassword = [];
await ensureAudience({
  ...withPassword,
  hash: async (plain) => {
    hashes += 1;
    assert.equal(plain, password);
    return "hashed-password";
  },
  password,
  randomPassword: () => { throw new Error("an env password should be used"); },
  log: (message) => logsWithPassword.push(message)
});
await ensureAudience({
  ...withPassword,
  hash: async (plain) => {
    hashes += 1;
    assert.equal(plain, password);
    return "hashed-password";
  },
  password,
  randomPassword: () => { throw new Error("an env password should be used"); },
  log: (message) => logsWithPassword.push(message)
});
assert.equal(hashes, 20);
assert.ok(logsWithPassword.every((line) => !line.includes(password)));
assert.equal(JSON.stringify(withPassword.users).includes(password), false);

const takenEmail = memoryStore([{ id: "human", email: AUDIENCE[0].email, username: AUDIENCE[0].username, bot: false }]);
const skipped = await ensureAudience({
  ...takenEmail,
  hash: async () => "hashed",
  randomPassword: () => "unused-secret",
  log: () => {}
});
assert.equal(skipped.length, 9);
assert.equal(takenEmail.users[0].bot, false);

const takenName = memoryStore([{ id: "human", email: "person@example.com", username: AUDIENCE[0].username, bot: false }]);
const renamed = await ensureAudience({
  ...takenName,
  hash: async () => "hashed",
  randomPassword: () => "unused-secret",
  log: () => {}
});
assert.equal(renamed[0].username, `${AUDIENCE[0].username}2`);
assert.equal(takenName.users[0].bot, false);

function harness(config, random = () => 0) {
  let clock = 0;
  const queue = [];
  const sockets = [];
  const sent = [];
  const follows = [];
  const schedule = (fn, ms) => {
    const job = { fn, at: clock + ms, cancelled: false };
    queue.push(job);
    return job;
  };
  const audience = createAudience({
    roster: AUDIENCE.map((persona, index) => ({ ...persona, id: `bot${index}` })),
    random,
    schedule,
    cancel: (job) => { job.cancelled = true; },
    connect: async (bot) => {
      const socket = {
        closed: false,
        send(text) { sent.push({ id: bot.id, text }); },
        close() { socket.closed = true; }
      };
      sockets.push(socket);
      return socket;
    },
    follow: async (followerId, followeeId) => {
      follows.push(`${followerId}:${followeeId}`);
      return true;
    },
    config
  });
  return {
    audience,
    sockets,
    sent,
    follows,
    async advance(ms) {
      const end = clock + ms;
      while (true) {
        const due = queue.filter((job) => !job.cancelled && job.at <= end).sort((left, right) => left.at - right.at);
        if (!due.length) break;
        const job = due[0];
        queue.splice(queue.indexOf(job), 1);
        clock = job.at;
        await job.fn();
      }
      clock = end;
    }
  };
}

const stream = { id: "stream-1", userId: "abc123abc123abc123abc123", title: "Evening desk" };
const quiet = { enabled: true, joinMin: 0, joinMax: 0, greetMin: 100000, greetMax: 100000, followMin: 100000, followMax: 100000, chatMin: 100000, chatMax: 100000, chatChance: 0, wanderMin: 100000, wanderMax: 100000, awayMin: 5000, awayMax: 5000 };
const joined = harness({ ...quiet, wanderMin: 1000, wanderMax: 1000, awayMin: 500, awayMax: 500 });
await joined.audience.update({ rows: [stream], live: [stream] });
await joined.advance(0);
assert.equal(joined.audience.viewers(stream.id), 10);
assert.equal(joined.sockets.length, 10);
await joined.advance(1000);
assert.equal(joined.audience.viewers(stream.id), 2);
await joined.advance(500);
assert.equal(joined.audience.viewers(stream.id), 10);

const followed = harness({ ...quiet, followMin: 0, followMax: 0, wanderMin: 100000, wanderMax: 100000 });
await followed.audience.update({ rows: [stream], live: [stream] });
await followed.advance(0);
assert.equal(followed.follows.length, 10);
assert.equal(new Set(followed.follows).size, 10);
followed.audience.setEnabled(false);
followed.audience.setEnabled(true);
await followed.advance(0);
assert.equal(followed.follows.length, 10);

const chatting = harness({ ...quiet, greetMin: 0, greetMax: 0, wanderMin: 100000, wanderMax: 100000 });
await chatting.audience.update({ rows: [stream], live: [stream] });
await chatting.advance(0);
assert.equal(chatting.sent.length, 10);
assert.ok(chatting.sent.every((message) => GREETINGS.includes(message.text) && !/bot/i.test(message.text)));
await chatting.audience.update({ rows: [], live: [] });
assert.equal(chatting.audience.viewers(stream.id), 0);
assert.ok(chatting.sockets.every((socket) => socket.closed));
const sentBefore = chatting.sent.length;
await chatting.advance(10000);
assert.equal(chatting.sent.length, sentBefore);
assert.ok(chatting.audience.status().accounts.every((account) => account.watching === false));

const paused = harness(quiet);
paused.audience.setEnabled(false);
await paused.audience.update({ rows: [stream], live: [stream] });
await paused.advance(0);
assert.equal(paused.audience.viewers(stream.id), 0);
assert.equal(paused.sockets.length, 0);
paused.audience.setEnabled(true);
await paused.advance(0);
assert.equal(paused.audience.viewers(stream.id), 10);
paused.audience.setEnabled(false);
assert.equal(paused.audience.viewers(stream.id), 0);
assert.ok(paused.sockets.every((socket) => socket.closed));
