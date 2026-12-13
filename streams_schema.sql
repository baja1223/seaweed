CREATE TABLE IF NOT EXISTS streams (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  stream_key TEXT NOT NULL UNIQUE,
  started_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMP WITH TIME ZONE
);

ALTER TABLE streams ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS record BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS username TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS one_browser_stream_per_account
  ON streams (user_id) WHERE source = 'browser' AND ended_at IS NULL;

CREATE TABLE IF NOT EXISTS recordings (
  id UUID PRIMARY KEY,
  stream_id UUID NOT NULL UNIQUE REFERENCES streams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  playback_start TEXT NOT NULL,
  duration_seconds DOUBLE PRECISION NOT NULL,
  path TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS clips (
  id UUID PRIMARY KEY,
  recording_id UUID REFERENCES recordings(id) ON DELETE CASCADE,
  stream_id UUID,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  start_ms INTEGER NOT NULL CHECK (start_ms >= 0),
  duration_ms INTEGER NOT NULL CHECK (duration_ms > 0 AND duration_ms <= 60000),
  path TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS follows (
  follower_id TEXT NOT NULL,
  followee_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (follower_id, followee_id)
);
CREATE INDEX IF NOT EXISTS follows_followee ON follows (followee_id);

CREATE TABLE IF NOT EXISTS moderation_alerts (
  id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  stream_id TEXT,
  user_id TEXT,
  username TEXT,
  content_type TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  snippet TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  message_id TEXT,
  room TEXT,
  auto_action TEXT
);
CREATE INDEX IF NOT EXISTS moderation_alerts_open ON moderation_alerts (status, created_at DESC);

CREATE TABLE IF NOT EXISTS moderation_audit (
  id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_id TEXT,
  actor_username TEXT,
  actor_kind TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS moderation_audit_created ON moderation_audit (created_at DESC);
