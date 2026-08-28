PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS local_documents (
  id TEXT PRIMARY KEY NOT NULL,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL UNIQUE,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  imported_at_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS zotero_cache_partitions (
  server_id TEXT PRIMARY KEY NOT NULL,
  first_seen_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS zotero_http_cache (
  server_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  response_json TEXT NOT NULL,
  etag TEXT,
  fetched_at_ms INTEGER NOT NULL,
  PRIMARY KEY (server_id, cache_key),
  FOREIGN KEY (server_id) REFERENCES zotero_cache_partitions(server_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS zfig_packages (
  id TEXT PRIMARY KEY NOT NULL,
  package_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('review-task', 'final-results')),
  direction TEXT NOT NULL CHECK (direction = 'import'),
  stored_name TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL UNIQUE,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  entry_count INTEGER NOT NULL CHECK (entry_count > 0),
  imported_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_zfig_package_id ON zfig_packages(package_id);

PRAGMA user_version = 1;
