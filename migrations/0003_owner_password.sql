CREATE TABLE owner_password (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL CHECK (version >= 1),
  salt TEXT NOT NULL,
  verifier TEXT NOT NULL
);
