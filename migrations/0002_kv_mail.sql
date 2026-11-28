ALTER TABLE messages ADD COLUMN delivery_fingerprint TEXT;
UPDATE messages SET delivery_fingerprint = id;
CREATE UNIQUE INDEX messages_delivery_fingerprint ON messages (delivery_fingerprint);

CREATE TRIGGER update_mailbox_after_delete AFTER DELETE ON messages BEGIN
  UPDATE mailboxes
  SET message_count = MAX(0, message_count - 1),
      latest_ms = COALESCE((
        SELECT received_ms FROM messages WHERE mailbox_id = OLD.mailbox_id
        ORDER BY received_ms DESC, id DESC LIMIT 1
      ), 0)
  WHERE id = OLD.mailbox_id;
END;
