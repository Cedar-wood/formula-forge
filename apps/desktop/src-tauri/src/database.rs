use crate::error::{AppError, AppResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::{path::Path, sync::{Mutex, MutexGuard}, time::Duration};

pub const DATABASE_SCHEMA_VERSION: u32 = 1;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentRecord {
    pub id: String,
    pub imported_at_ms: i64,
    pub original_name: String,
    pub sha256: String,
    pub size_bytes: u64,
    #[serde(skip_serializing)]
    pub stored_name: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZfigPackageRecord {
    pub direction: &'static str,
    pub entry_count: u32,
    pub id: String,
    pub imported_at_ms: i64,
    pub package_id: String,
    pub purpose: String,
    pub sha256: String,
    pub size_bytes: u64,
    #[serde(skip_serializing)]
    pub stored_name: String,
}

#[derive(Debug)]
pub struct CachedJson {
    pub etag: Option<String>,
    pub fetched_at_ms: i64,
    pub response_json: String,
}

pub struct Database {
    connection: Mutex<Connection>,
}

impl Database {
    pub fn open(path: &Path) -> AppResult<Self> {
        let connection = Connection::open(path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
        )?;
        let current: u32 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if current > DATABASE_SCHEMA_VERSION {
            return Err(AppError::InvalidInput("数据库版本高于当前应用支持范围"));
        }
        if current < DATABASE_SCHEMA_VERSION {
            connection.execute_batch(include_str!("../migrations/0001_initial.sql"))?;
        }
        Ok(Self {
            connection: Mutex::new(connection),
        })
    }

    pub fn list_documents(&self) -> AppResult<Vec<DocumentRecord>> {
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT id, original_name, stored_name, sha256, size_bytes, imported_at_ms
             FROM local_documents ORDER BY imported_at_ms DESC",
        )?;
        let records = statement
            .query_map([], document_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(records)
    }

    pub fn find_document_by_sha256(&self, sha256: &str) -> AppResult<Option<DocumentRecord>> {
        let connection = self.lock()?;
        connection
            .query_row(
                "SELECT id, original_name, stored_name, sha256, size_bytes, imported_at_ms
                 FROM local_documents WHERE sha256 = ?1",
                [sha256],
                document_from_row,
            )
            .optional()
            .map_err(AppError::from)
    }

    pub fn insert_document(&self, record: &DocumentRecord) -> AppResult<()> {
        let size = checked_sqlite_size(record.size_bytes)?;
        self.lock()?.execute(
            "INSERT INTO local_documents
             (id, original_name, stored_name, sha256, size_bytes, imported_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                record.id,
                record.original_name,
                record.stored_name,
                record.sha256,
                size,
                record.imported_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn put_zotero_cache(
        &self,
        server_id: &str,
        cache_key: &str,
        response_json: &str,
        etag: Option<&str>,
        fetched_at_ms: i64,
    ) -> AppResult<()> {
        let mut connection = self.lock()?;
        let transaction = connection.transaction()?;
        transaction.execute(
            "INSERT INTO zotero_cache_partitions (server_id, first_seen_at_ms, last_seen_at_ms)
             VALUES (?1, ?2, ?2)
             ON CONFLICT(server_id) DO UPDATE SET last_seen_at_ms = excluded.last_seen_at_ms",
            params![server_id, fetched_at_ms],
        )?;
        transaction.execute(
            "INSERT INTO zotero_http_cache
             (server_id, cache_key, response_json, etag, fetched_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(server_id, cache_key) DO UPDATE SET
               response_json = excluded.response_json,
               etag = excluded.etag,
               fetched_at_ms = excluded.fetched_at_ms",
            params![server_id, cache_key, response_json, etag, fetched_at_ms],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn get_zotero_cache(
        &self,
        server_id: &str,
        cache_key: &str,
    ) -> AppResult<Option<CachedJson>> {
        self.lock()?
            .query_row(
                "SELECT response_json, etag, fetched_at_ms
                 FROM zotero_http_cache WHERE server_id = ?1 AND cache_key = ?2",
                params![server_id, cache_key],
                |row| {
                    Ok(CachedJson {
                        response_json: row.get(0)?,
                        etag: row.get(1)?,
                        fetched_at_ms: row.get(2)?,
                    })
                },
            )
            .optional()
            .map_err(AppError::from)
    }

    pub fn list_zfig_packages(&self) -> AppResult<Vec<ZfigPackageRecord>> {
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT id, package_id, purpose, stored_name, sha256, size_bytes,
                    entry_count, imported_at_ms
             FROM zfig_packages ORDER BY imported_at_ms DESC",
        )?;
        let records = statement
            .query_map([], zfig_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(records)
    }

    pub fn find_zfig_by_sha256(&self, sha256: &str) -> AppResult<Option<ZfigPackageRecord>> {
        self.lock()?
            .query_row(
                "SELECT id, package_id, purpose, stored_name, sha256, size_bytes,
                        entry_count, imported_at_ms
                 FROM zfig_packages WHERE sha256 = ?1",
                [sha256],
                zfig_from_row,
            )
            .optional()
            .map_err(AppError::from)
    }

    pub fn get_zfig(&self, id: &str) -> AppResult<Option<ZfigPackageRecord>> {
        self.lock()?
            .query_row(
                "SELECT id, package_id, purpose, stored_name, sha256, size_bytes,
                        entry_count, imported_at_ms
                 FROM zfig_packages WHERE id = ?1",
                [id],
                zfig_from_row,
            )
            .optional()
            .map_err(AppError::from)
    }

    pub fn insert_zfig(&self, record: &ZfigPackageRecord) -> AppResult<()> {
        let size = checked_sqlite_size(record.size_bytes)?;
        self.lock()?.execute(
            "INSERT INTO zfig_packages
             (id, package_id, purpose, direction, stored_name, sha256,
              size_bytes, entry_count, imported_at_ms)
             VALUES (?1, ?2, ?3, 'import', ?4, ?5, ?6, ?7, ?8)",
            params![
                record.id,
                record.package_id,
                record.purpose,
                record.stored_name,
                record.sha256,
                size,
                record.entry_count,
                record.imported_at_ms,
            ],
        )?;
        Ok(())
    }

    fn lock(&self) -> AppResult<MutexGuard<'_, Connection>> {
        self.connection
            .lock()
            .map_err(|_| AppError::InvalidInput("数据库锁不可用"))
    }
}

fn document_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DocumentRecord> {
    Ok(DocumentRecord {
        id: row.get(0)?,
        original_name: row.get(1)?,
        stored_name: row.get(2)?,
        sha256: row.get(3)?,
        size_bytes: u64::from(row.get::<_, u32>(4)?),
        imported_at_ms: row.get(5)?,
    })
}

fn zfig_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ZfigPackageRecord> {
    Ok(ZfigPackageRecord {
        id: row.get(0)?,
        package_id: row.get(1)?,
        purpose: row.get(2)?,
        direction: "import",
        stored_name: row.get(3)?,
        sha256: row.get(4)?,
        size_bytes: u64::from(row.get::<_, u32>(5)?),
        entry_count: row.get(6)?,
        imported_at_ms: row.get(7)?,
    })
}

fn checked_sqlite_size(value: u64) -> AppResult<i64> {
    i64::try_from(value).map_err(|_| AppError::InvalidInput("文件过大"))
}
