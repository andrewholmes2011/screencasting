-- Classroom Broadcast schema. Applies to its own D1 database only.

CREATE TABLE teachers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE classrooms (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code       TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  teacher_id INTEGER NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE devices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  classroom_id INTEGER REFERENCES classrooms(id) ON DELETE SET NULL,
  display_name TEXT NOT NULL,
  ip_address   TEXT,
  is_excluded  INTEGER NOT NULL DEFAULT 0 CHECK (is_excluded IN (0, 1)),
  last_seen    TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE broadcasts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  classroom_id INTEGER NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  teacher_id   INTEGER NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  status       TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'ended')),
  started_at   TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at     TEXT
);

CREATE INDEX idx_classrooms_active  ON classrooms(active, created_at);
CREATE INDEX idx_classrooms_teacher ON classrooms(teacher_id);
CREATE INDEX idx_devices_classroom  ON devices(classroom_id);
CREATE INDEX idx_broadcasts_class   ON broadcasts(classroom_id, status);
