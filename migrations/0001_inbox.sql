CREATE TABLE mailboxes (
  id INTEGER PRIMARY KEY,
  address TEXT NOT NULL UNIQUE,
  domain TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  latest_ms INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX mailboxes_latest ON mailboxes (latest_ms DESC, id DESC);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id),
  domain TEXT NOT NULL,
  received_ms INTEGER NOT NULL,
  sender TEXT NOT NULL,
  header_from TEXT NOT NULL,
  subject TEXT NOT NULL,
  snippet TEXT NOT NULL,
  body TEXT NOT NULL,
  body_state TEXT NOT NULL CHECK (body_state IN ('ok', 'clipped', 'raw-only')),
  attachments TEXT NOT NULL,
  raw_size INTEGER NOT NULL
);

CREATE INDEX messages_latest ON messages (received_ms DESC, id DESC);
CREATE INDEX messages_by_domain ON messages (domain, received_ms DESC, id DESC);
CREATE INDEX messages_by_mailbox ON messages (mailbox_id, received_ms DESC, id DESC);

CREATE TRIGGER update_mailbox_after_delivery AFTER INSERT ON messages BEGIN
  UPDATE mailboxes
  SET message_count = message_count + 1, latest_ms = MAX(latest_ms, NEW.received_ms)
  WHERE id = NEW.mailbox_id;
END;

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  expires_ms INTEGER NOT NULL
);

CREATE INDEX sessions_expires ON sessions (expires_ms);
