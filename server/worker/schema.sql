-- EEPROM Programmer Device — D1 schema
-- Run once in Cloudflare dashboard: D1 > (database) > Console (paste all, Execute)

CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT    NOT NULL UNIQUE,          -- lower case
  name       TEXT    NOT NULL DEFAULT '',
  pass       TEXT    NOT NULL,                 -- pbkdf2$<iter>$<salt b64>$<hash b64>
  role       TEXT    NOT NULL DEFAULT 'service',  -- super (Extra ADMIN = ADMIN_EMAIL) | admin | design | rqa | service
  status     TEXT    NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id         TEXT    PRIMARY KEY,              -- EEPROM-PROGRAMMER-<MAC>
  name       TEXT    NOT NULL DEFAULT '',
  token_hash TEXT    NOT NULL,                 -- sha256 hex of the device secret
  fw         TEXT    NOT NULL DEFAULT '',
  paired_by  INTEGER,
  paired_at  INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pair_codes (
  code        TEXT    PRIMARY KEY,             -- 6 digits shown on the device
  device_id   TEXT    NOT NULL,
  secret_hash TEXT    NOT NULL,
  fw          TEXT    NOT NULL DEFAULT '',
  expires     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  size       INTEGER NOT NULL,
  data       BLOB    NOT NULL,
  preset     TEXT    NOT NULL DEFAULT '',      -- W3: EEPROM preset e.g. "16k 16A" ('' = unknown)
  sum        TEXT,                             -- W5: SUM bytes at the preset's SUM address e.g. 'AB10' ('' = preset has none)
  sum_ok     INTEGER NOT NULL DEFAULT 0,       -- W5: 1 = stored SUM matches the calculated one
  source     TEXT    NOT NULL,                 -- web | device
  device_id  TEXT,                              -- W4: NULL = computer file; device file = sent by it or edited from one of its files
  user_id    INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id  TEXT    NOT NULL,
  kind       TEXT    NOT NULL,                 -- file (save on device) | master (W3: load as Master + save)
  file_id    INTEGER NOT NULL,
  file_name  TEXT    NOT NULL DEFAULT '',      -- W4: name kept after the file is deleted
  status     TEXT    NOT NULL,                 -- pending | accepted | rejected | cancelled
  note       TEXT    NOT NULL DEFAULT '',      -- e.g. saved as [SD] x.bin
  user_id    INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS jobs_dev ON jobs(device_id, status);
