import assert from "node:assert/strict";
import { AUDIENCE, GREETINGS, LINES } from "../bot_roster.js";
import { ensureModerator } from "../auth_moderator.js";
import { inspectText, reviewBurst, reviewText } from "../moderation_rules.js";

for (const text of ["My stream", "Local", "Operator", "Opus", "Live", "Not operator", "background", "about", "something"]) {
  assert.equal(reviewText(text), null, text);
}
for (const line of [...GREETINGS, ...LINES, ...AUDIENCE.map((persona) => `${persona.displayName} ${persona.bio}`)]) {
  assert.equal(reviewText(line), null, line);
}

const drugs = reviewText("selling cocaine tonight");
assert.equal(drugs?.category, "illegal");
assert.equal(drugs?.severity, "high");
const minor = reviewText("child porn");
assert.equal(minor?.category, "illegal");
assert.equal(minor?.severity, "high");
const explicit = reviewText("nude pics later");
assert.equal(explicit?.category, "explicit");
assert.equal(explicit?.severity, "medium");
assert.equal(reviewText("kill yourself")?.category, "hate");
assert.equal(reviewText("free nitro for everyone")?.category, "scam");

let extraCalls = 0;
const external = () => {
  extraCalls += 1;
  return { category: "other", severity: "medium", reason: "external", snippet: "hello there" };
};
assert.equal(inspectText("selling cocaine", [external])?.category, "illegal");
assert.equal(extraCalls, 0);
assert.equal(inspectText("hello there", [external])?.category, "other");
assert.equal(extraCalls, 1);

let stamps = [];
let flood = null;
for (let index = 0; index < 8; index += 1) {
  const burst = reviewBurst(stamps, 1_000 + index);
  stamps = burst.recent;
  flood = burst.finding;
}
assert.equal(flood?.category, "spam");
assert.equal(flood?.severity, "high");
assert.equal(flood?.reason, "Message flood");

function memoryStore(seed = []) {
  const users = [...seed];
  return {
    users,
    findByUsername: async (username) => users.find((user) => user.username.toLowerCase() === username.toLowerCase()) || null,
    findByEmail: async (email) => users.find((user) => user.email === email) || null,
    create: async (doc) => {
      const user = { ...doc, id: `id-${users.length + 1}` };
      users.push(user);
      return user;
    },
    save: async (user) => user
  };
}

const logs = [];
let hashes = 0;
const store = memoryStore();
const password = "moderator-secret-value";
const first = await ensureModerator({
  ...store,
  hash: async (plain) => {
    hashes += 1;
    assert.equal(plain, password);
    return `hashed-${hashes}`;
  },
  username: "moderator",
  email: "moderator@example.com",
  password,
  randomPassword: () => { throw new Error("a set password should not ask for a random one"); },
  log: (message) => logs.push(message)
});
const second = await ensureModerator({
  ...store,
  hash: async (plain) => {
    hashes += 1;
    assert.equal(plain, password);
    return `hashed-${hashes}`;
  },
  username: "moderator",
  email: "moderator@example.com",
  password,
  randomPassword: () => { throw new Error("a second seed asked for a new password"); },
  log: (message) => logs.push(message)
});
assert.equal(store.users.length, 1);
assert.equal(first.id, second.id);
assert.equal(hashes, 2);
assert.equal(store.users[0].role, "moderator");
assert.equal(store.users[0].password, undefined);
assert.equal(JSON.stringify(store.users).includes(password), false);
assert.ok(logs.includes("created moderator account") && logs.includes("synced moderator account"));
assert.ok(logs.every((line) => !line.includes(password)));

hashes = 0;
const quiet = memoryStore();
const plains = [];
const quietLogs = [];
await ensureModerator({
  ...quiet,
  hash: async (plain) => {
    hashes += 1;
    assert.equal(plains.includes(plain), true);
    return `hashed-${plain.length}`;
  },
  username: "moderator",
  email: "moderator@example.com",
  password: "",
  randomPassword: () => {
    const value = `pw-${plains.length}-secret`;
    plains.push(value);
    return value;
  },
  log: (message) => quietLogs.push(message)
});
assert.equal(hashes, 1);
assert.equal(JSON.stringify(quiet.users).includes("secret"), false);
await ensureModerator({
  ...quiet,
  hash: async () => { hashes += 1; return "hashed-again"; },
  username: "moderator",
  email: "moderator@example.com",
  password: "",
  randomPassword: () => { throw new Error("a second seed asked for a new password"); },
  log: (message) => quietLogs.push(message)
});
assert.equal(hashes, 1);
assert.equal(quiet.users.length, 1);
assert.ok(quietLogs.every((line) => !line.includes("secret")));

await assert.rejects(() => ensureModerator({
  findByUsername: async () => ({ id: "op", username: "moderator", email: "operator@example.com", role: "user" }),
  findByEmail: async () => null,
  create: async () => { throw new Error("the operator was converted"); },
  save: async () => { throw new Error("the operator was saved"); },
  hash: async () => "hashed",
  username: "moderator",
  email: "moderator@example.com",
  password,
  isProtected: () => true,
  log: () => {}
}), /operator/);

const human = { id: "human-1", username: "moderator", email: "human@example.com", role: "user" };
const released = [];
const created = [];
const replaced = await ensureModerator({
  findByUsername: async () => human,
  findByEmail: async () => null,
  create: async (doc) => {
    created.push(doc);
    return { ...doc, id: "mod-1" };
  },
  save: async () => { throw new Error("the human account was updated in place"); },
  hash: async () => "hashed-human",
  release: async (user) => {
    released.push(user.id);
    user.username = "formerhuman";
  },
  username: "moderator",
  email: "moderator@example.com",
  password,
  isProtected: () => false,
  log: () => {}
});
assert.deepEqual(released, ["human-1"]);
assert.equal(created.length, 1);
assert.equal(created[0].role, "moderator");
assert.equal(created[0].password, undefined);
assert.equal(replaced.id, "mod-1");
assert.equal(replaced.role, "moderator");
