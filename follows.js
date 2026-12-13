import { pool } from "./streams_db.js";

const idPattern = /^[a-f0-9]{24}$/;

function accountId(value) {
  return typeof value === "string" && idPattern.test(value) ? value : "";
}

async function countMap(column, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const { rows } = await pool.query(
    `SELECT ${column} AS id, COUNT(*)::int AS count FROM follows WHERE ${column} = ANY($1::text[]) GROUP BY ${column}`,
    [unique]
  );
  return new Map(rows.map((row) => [row.id, row.count]));
}

export function followerCountMap(ids) {
  return countMap("followee_id", ids);
}

export function followingCountMap(ids) {
  return countMap("follower_id", ids);
}

export async function addFollow(followerId, followeeId) {
  if (!accountId(followerId) || !accountId(followeeId)) {
    const error = new Error("That account could not be followed.");
    error.status = 400;
    throw error;
  }
  if (followerId === followeeId) {
    const error = new Error("You cannot follow yourself.");
    error.status = 400;
    throw error;
  }
  const { rowCount } = await pool.query(
    "INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    [followerId, followeeId]
  );
  return rowCount > 0;
}

export async function removeFollow(followerId, followeeId) {
  if (!accountId(followerId) || !accountId(followeeId)) return false;
  const { rowCount } = await pool.query(
    "DELETE FROM follows WHERE follower_id = $1 AND followee_id = $2",
    [followerId, followeeId]
  );
  return rowCount > 0;
}

export async function isFollowing(followerId, followeeId) {
  if (!accountId(followerId) || !accountId(followeeId)) return false;
  const { rows } = await pool.query(
    "SELECT 1 FROM follows WHERE follower_id = $1 AND followee_id = $2",
    [followerId, followeeId]
  );
  return rows.length > 0;
}

export async function followState(followeeId, followerId = "") {
  const id = accountId(followeeId);
  if (!id) {
    const error = new Error("That account could not be followed.");
    error.status = 400;
    throw error;
  }
  const counts = await followerCountMap([id]);
  return {
    userId: id,
    count: counts.get(id) || 0,
    following: followerId ? await isFollowing(followerId, id) : false
  };
}
