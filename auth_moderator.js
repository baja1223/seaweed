import { randomBytes } from "node:crypto";
import bcrypt from "bcrypt";
import { User } from "./auth_models.js";
import { isOperator } from "./auth_operator.js";
import { internalAuthorized } from "./internal_token.js";
import { err, log } from "./Common Utilities.js";

export const DEFAULT_MODERATOR_USERNAME = "moderator";
export const DEFAULT_MODERATOR_EMAIL = "moderator@example.com";
export const DEFAULT_MODERATOR_PASSWORD = "moderator-local-change-me";

function envValue(name) {
  let value = process.env[name] || "";
  value = value.replace(/\r/g, "").trim();
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  return value;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function ensureModerator({
  findByUsername,
  findByEmail,
  create,
  save,
  hash,
  release = async () => {},
  username,
  email,
  password = "",
  randomPassword,
  isProtected = () => false,
  log: write = () => {}
}) {
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) {
    throw new Error("MODERATOR_USERNAME must be 3–32 letters, numbers, periods, underscores, or hyphens.");
  }
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("MODERATOR_EMAIL must be a valid email address.");
  }
  if (password && (password.length < 8 || Buffer.byteLength(password) > 72)) {
    throw new Error("MODERATOR_PASSWORD must be at least 8 characters and at most 72 bytes, or leave it unset.");
  }

  const byUsername = await findByUsername(username);
  const byEmail = await findByEmail(email);
  let user = byEmail || byUsername;
  if (user && isProtected(user)) {
    throw new Error("The moderator username or email belongs to the operator. Choose a different MODERATOR_USERNAME.");
  }
  if (byUsername && byEmail && String(byUsername.id || byUsername._id) !== String(byEmail.id || byEmail._id)) {
    const other = String(user.id || user._id) === String(byUsername.id || byUsername._id) ? byEmail : byUsername;
    if (!isProtected(other)) await release(other, username, email);
  } else if (user && user.role !== "moderator" && user.email !== email) {
    await release(user, username, email);
    user = null;
  }

  if (!user) {
    const plain = password || randomPassword();
    const passwordHash = await hash(plain);
    user = await create({
      username,
      email,
      passwordHash,
      role: "moderator",
      suspended: false,
      suspendedReason: ""
    });
    write("created moderator account");
  } else {
    user.username = username;
    user.email = email;
    user.role = "moderator";
    if (password) user.passwordHash = await hash(password);
    await save(user);
    write("synced moderator account");
  }
  return {
    id: String(user.id || user._id),
    username: user.username,
    email: user.email,
    role: "moderator"
  };
}

export async function seedModerator() {
  const username = envValue("MODERATOR_USERNAME") || DEFAULT_MODERATOR_USERNAME;
  const email = (envValue("MODERATOR_EMAIL") || DEFAULT_MODERATOR_EMAIL).toLowerCase();
  const password = envValue("MODERATOR_PASSWORD");
  if (process.env.NODE_ENV === "production" && (!password || password === DEFAULT_MODERATOR_PASSWORD)) {
    err("Refusing to start in production with the local default moderator password. Set MODERATOR_PASSWORD.");
    process.exit(1);
  }
  try {
    const account = await ensureModerator({
      findByUsername: async (name) => {
        const exact = await User.findOne({ username: name });
        if (exact) return exact;
        return User.findOne({ username: { $regex: `^${escapeRegex(name)}$`, $options: "i" } });
      },
      findByEmail: (value) => User.findOne({ email: value }),
      create: (doc) => User.create(doc),
      save: (user) => user.save(),
      hash: (plain) => bcrypt.hash(plain, 12),
      release: async (other, wantedName, wantedEmail) => {
        let changed = false;
        if (other.username.toLowerCase() === wantedName.toLowerCase()) {
          other.username = `former${String(other._id).slice(-8)}`;
          changed = true;
        }
        if (other.email === wantedEmail) {
          other.email = `former-${other._id}@users.local`;
          changed = true;
        }
        if (changed) await other.save();
      },
      username,
      email,
      password,
      randomPassword: () => randomBytes(24).toString("base64url"),
      isProtected: (user) => isOperator(user),
      log: (message) => log(`[auth] ${message}`)
    });
    log(`[auth] moderator ready (${account.username})`);
    if (password === DEFAULT_MODERATOR_PASSWORD) {
      log("[auth] change MODERATOR_PASSWORD before sharing this app on the internet");
    }
    return account;
  } catch (error) {
    err(error?.message || "Could not seed the moderator.");
    process.exit(1);
  }
}

function accountId(value) {
  return typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
}

export function mountAccountInternals(app) {
  app.get("/internal/accounts", async (req, res) => {
    if (!internalAuthorized(req.get("x-internal-token"))) return res.sendStatus(403);
    if (req.query.suspended !== "1") return res.status(400).json({ error: "Unsupported account query." });
    const docs = await User.find({ suspended: true }).select("username").limit(50).lean();
    res.set("Cache-Control", "no-store").json({
      accounts: docs.map((doc) => ({ id: String(doc._id), username: doc.username, suspended: true }))
    });
  });

  app.get("/internal/accounts/:id", async (req, res) => {
    if (!internalAuthorized(req.get("x-internal-token"))) return res.sendStatus(403);
    if (!accountId(req.params.id)) return res.sendStatus(400);
    const user = await User.findById(req.params.id).select("username suspended").lean();
    if (!user) return res.sendStatus(404);
    res.set("Cache-Control", "no-store").json({
      id: String(user._id),
      username: user.username,
      suspended: user.suspended === true
    });
  });

  app.post("/internal/accounts/:id/suspension", async (req, res) => {
    if (!internalAuthorized(req.get("x-internal-token"))) return res.sendStatus(403);
    if (!accountId(req.params.id)) return res.sendStatus(400);
    const user = await User.findById(req.params.id);
    if (!user) return res.sendStatus(404);
    if (isOperator(user) || user.role === "moderator") {
      return res.status(403).json({ error: "That account cannot be suspended." });
    }
    const suspended = req.body?.suspended === true;
    user.suspended = suspended;
    user.suspendedReason = suspended ? String(req.body?.reason || "").slice(0, 200) : "";
    await user.save();
    res.set("Cache-Control", "no-store").json({
      id: String(user._id),
      username: user.username,
      suspended: user.suspended === true
    });
  });
}
