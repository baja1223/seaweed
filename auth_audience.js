import { randomBytes } from "node:crypto";
import bcrypt from "bcrypt";
import { User } from "./auth_models.js";
import { AUDIENCE } from "./bot_roster.js";
import { err, log } from "./Common Utilities.js";

function envValue(name) {
  let value = process.env[name] || "";
  value = value.replace(/\r/g, "").trim();
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  return value;
}

export async function ensureAudience({
  findByEmail,
  findByUsername,
  create,
  save,
  hash,
  password = "",
  randomPassword,
  roster = AUDIENCE,
  log: write = () => {}
}) {
  const ready = [];
  for (const persona of roster) {
    const existingEmail = await findByEmail(persona.email);
    if (existingEmail && existingEmail.bot !== true) {
      write("skipped an audience name because the email is already registered");
      continue;
    }
    let username = persona.username;
    let user = existingEmail;
    if (!user) {
      const taken = await findByUsername(username);
      if (taken?.bot === true) user = taken;
      else if (taken) {
        username = `${persona.username}2`.slice(0, 32);
        if (await findByUsername(username)) {
          write("skipped an audience name because it is already registered");
          continue;
        }
      }
    }
    const profile = {
      displayName: persona.displayName,
      bio: persona.bio,
      avatarHue: persona.avatarHue,
      bot: true,
      author: persona.displayName
    };
    if (!user) {
      const plain = password || randomPassword();
      const passwordHash = await hash(plain);
      try {
        user = await create({ username, email: persona.email, passwordHash, ...profile });
      } catch (error) {
        if (error?.code !== 11000) throw error;
        user = await findByEmail(persona.email);
        if (!user || user.bot !== true) continue;
      }
    } else {
      user.displayName = profile.displayName;
      user.bio = profile.bio;
      user.avatarHue = profile.avatarHue;
      user.bot = true;
      user.author = profile.author;
      if (password) user.passwordHash = await hash(password);
      await save(user);
    }
    ready.push({
      id: String(user.id || user._id),
      username: user.username,
      displayName: user.displayName,
      bio: user.bio,
      avatarHue: user.avatarHue
    });
  }
  return ready;
}

export async function seedAudience() {
  const password = envValue("BOT_PASSWORD");
  if (password && (password.length < 8 || Buffer.byteLength(password) > 72)) {
    err("BOT_PASSWORD must be at least 8 characters and at most 72 bytes, or leave it unset.");
    process.exit(1);
  }
  const accounts = await ensureAudience({
    findByEmail: (email) => User.findOne({ email }),
    findByUsername: (username) => User.findOne({ username }),
    create: (doc) => User.create(doc),
    save: (user) => user.save(),
    hash: (plain) => bcrypt.hash(plain, 12),
    password,
    randomPassword: () => randomBytes(24).toString("base64url"),
    log: (message) => log(`[auth] ${message}`)
  });
  log(`[auth] audience ready (${accounts.length})`);
  return accounts;
}

export async function readAudience() {
  const docs = await User.find({ bot: true }).select("username displayName bio avatarHue").lean();
  const byName = new Map(docs.map((doc) => [doc.username, doc]));
  const ordered = [];
  for (const persona of AUDIENCE) {
    const doc = byName.get(persona.username) || byName.get(`${persona.username}2`)
      || docs.find((item) => item.displayName === persona.displayName);
    if (!doc) continue;
    ordered.push({
      id: String(doc._id),
      username: doc.username,
      displayName: doc.displayName || doc.username,
      bio: doc.bio || "",
      avatarHue: Number.isFinite(doc.avatarHue) ? doc.avatarHue : 220
    });
  }
  return ordered;
}
