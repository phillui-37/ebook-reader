use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

use super::{ensure_column, now_utc_iso, ReaderStore};
use crate::types::{DavAccountInput, DavAccountPublic, DavPreset};
use crate::webdav::{base_url, collection_url, safe_relative, WebDavConfig};
use crate::CoreError;

pub(super) fn migrate(conn: &mut Connection) -> Result<(), CoreError> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(r#"
        CREATE TABLE IF NOT EXISTS dav_accounts (
            account_id TEXT PRIMARY KEY, name TEXT NOT NULL, preset TEXT NOT NULL,
            base_url TEXT NOT NULL, book_root_href TEXT NOT NULL, sync_href TEXT NOT NULL,
            username TEXT NOT NULL, secret TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS book_cache (
            account_id TEXT NOT NULL, href TEXT NOT NULL, etag TEXT, sha256 TEXT NOT NULL,
            size INTEGER NOT NULL, relative_path TEXT NOT NULL, cached_at TEXT NOT NULL,
            last_verified_at TEXT, stale INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, href)
        );
        CREATE TABLE IF NOT EXISTS sync_baselines (
            target_id TEXT PRIMARY KEY, revision TEXT NOT NULL, snapshot_json TEXT NOT NULL,
            synced_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_attempts (
            target_id TEXT PRIMARY KEY, expected_revision TEXT, payload_hash TEXT NOT NULL,
            payload_json TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_conflicts (
            conflict_id TEXT PRIMARY KEY, target_id TEXT NOT NULL, entity_key TEXT NOT NULL,
            entity_kind TEXT NOT NULL, field TEXT NOT NULL, label TEXT NOT NULL, base_json TEXT,
            local_json TEXT NOT NULL, remote_json TEXT NOT NULL, revision TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_aliases (
            target_id TEXT NOT NULL, kind TEXT NOT NULL, alias_id TEXT NOT NULL,
            canonical_id TEXT NOT NULL, PRIMARY KEY (target_id, kind, alias_id)
        );
        CREATE TABLE IF NOT EXISTS deleted_entities (
            entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL, deleted_at TEXT NOT NULL,
            PRIMARY KEY (entity_kind, entity_id)
        );
    "#)?;
    ensure_column(&tx, "book_cache", "generation", "INTEGER NOT NULL DEFAULT 1")?;
    ensure_column(&tx, "dav_accounts", "collection_generation", "INTEGER NOT NULL DEFAULT 1")?;
    ensure_column(&tx, "sync_attempts", "operation_id", "TEXT")?;
    ensure_column(&tx, "sync_attempts", "device_id", "TEXT")?;
    ensure_column(&tx, "sync_attempts", "device_seq", "INTEGER")?;
    ensure_column(&tx, "sources", "dav_account_id", "TEXT")?;
    ensure_column(&tx, "sources", "dav_href", "TEXT")?;
    ensure_column(&tx, "sources", "content_missing", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(&tx, "sync_attempts", "captured_json", "TEXT")?;
    ensure_column(&tx, "sync_attempts", "aliases_json", "TEXT")?;
    ensure_column(&tx, "sync_conflicts", "remote_revision", "TEXT")?;
    tx.execute(
        "INSERT OR IGNORE INTO app_settings VALUES ('sync_offline', '0', ?1)",
        [now_utc_iso()],
    )?;
    tx.commit()?;
    Ok(())
}

impl ReaderStore {
    pub fn sync_device_id(&self) -> Result<String, CoreError> {
        self.conn.execute(
            "INSERT OR IGNORE INTO app_settings VALUES ('sync_device_id', ?1, ?2)",
            params![uuid::Uuid::new_v4().to_string(), now_utc_iso()],
        )?;
        Ok(self.conn.query_row(
            "SELECT value FROM app_settings WHERE key='sync_device_id'", [], |row| row.get(0),
        )?)
    }

    pub fn sync_offline(&self) -> Result<bool, CoreError> {
        Ok(self.conn.query_row(
            "SELECT value = '1' FROM app_settings WHERE key = 'sync_offline'",
            [], |row| row.get(0),
        )?)
    }

    pub fn set_sync_offline(&self, offline: bool) -> Result<(), CoreError> {
        self.conn.execute(
            "UPDATE app_settings SET value = ?1, updated_at = ?2 WHERE key = 'sync_offline'",
            params![if offline { "1" } else { "0" }, now_utc_iso()],
        )?;
        Ok(())
    }

    /// A blank secret retains the stored value only for the same origin and username.
    /// Changing either clears it unless a replacement secret is supplied.
    pub fn save_dav_account(&self, input: DavAccountInput) -> Result<DavAccountPublic, CoreError> {
        let mut config = WebDavConfig {
            base_url: input.base_url, book_root_href: input.book_root_href,
            sync_href: input.sync_href, username: input.username, secret: input.secret,
            preset: input.preset,
        };
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let previous = self.dav_config(&input.account_id)?;
        let origin = base_url(&config)?.origin();
        if input.clear_secret {
            config.secret.clear();
        } else if let Some(old) = &previous {
            if config.secret.is_empty() && old.username == config.username
                && base_url(old).is_ok_and(|old| old.origin() == origin)
            {
                config.secret.clone_from(&old.secret);
            }
        }
        collection_url(&config)?;
        let collection_changed = previous.is_some_and(|old| {
            old.preset != config.preset
                || base_url(&old).ok() != base_url(&config).ok()
                || old.book_root_href.trim_start_matches('/') != config.book_root_href.trim_start_matches('/')
                || old.username != config.username
        });
        if !safe_relative(&config.book_root_href) || !safe_relative(&config.sync_href) {
            return Err(CoreError::InvalidDavPath);
        }
        let preset = match config.preset { DavPreset::Nextcloud => "nextcloud", DavPreset::Custom => "custom" };
        tx.execute(
            "INSERT INTO dav_accounts(account_id,name,preset,base_url,book_root_href,sync_href,username,secret,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
             ON CONFLICT(account_id) DO UPDATE SET name=excluded.name, preset=excluded.preset,
               base_url=excluded.base_url, book_root_href=excluded.book_root_href, sync_href=excluded.sync_href,
               username=excluded.username, updated_at=excluded.updated_at,
               secret=excluded.secret, collection_generation=dav_accounts.collection_generation+?10",
            params![input.account_id, input.name, preset, config.base_url, config.book_root_href,
                config.sync_href, config.username, config.secret, now_utc_iso(), collection_changed],
        )?;
        if collection_changed {
            tx.execute("DELETE FROM book_cache WHERE account_id=?1", [&input.account_id])?;
        }
        tx.commit()?;
        self.list_dav_accounts()?.into_iter().find(|account| account.account_id == input.account_id)
            .ok_or_else(|| CoreError::NotFound("WebDAV account".into()))
    }

    pub fn list_dav_accounts(&self) -> Result<Vec<DavAccountPublic>, CoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT account_id,name,preset,base_url,book_root_href,sync_href,username,secret<>'',updated_at
             FROM dav_accounts ORDER BY name,account_id",
        )?;
        let rows = stmt.query_map([], |row| Ok(DavAccountPublic {
            account_id: row.get(0)?, name: row.get(1)?, preset: preset_from_db(row.get(2)?),
            base_url: row.get(3)?, book_root_href: row.get(4)?, sync_href: row.get(5)?,
            username: row.get(6)?, has_credential: row.get(7)?, updated_at: row.get(8)?,
        }))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn dav_config(&self, account_id: &str) -> Result<Option<WebDavConfig>, CoreError> {
        Ok(self.conn.query_row(
            "SELECT base_url,book_root_href,sync_href,username,secret,preset FROM dav_accounts WHERE account_id=?1",
            [account_id], |row| Ok(WebDavConfig {
                base_url: row.get(0)?, book_root_href: row.get(1)?, sync_href: row.get(2)?,
                username: row.get(3)?, secret: row.get(4)?, preset: preset_from_db(row.get(5)?),
            }),
        ).optional()?)
    }

    pub fn bind_dav_source(&self, source_id: &str, account_id: &str, href: &str) -> Result<(), CoreError> {
        write_dav_binding(&self.conn, source_id, account_id, href)
    }

    pub fn dav_source_binding(&self, source_id: &str) -> Result<Option<DavSourceBinding>, CoreError> {
        Ok(self.conn.query_row(
            "SELECT dav_account_id,dav_href,content_missing FROM sources WHERE source_id=?1",
            [source_id], |row| Ok(DavSourceBinding {
                account_id: row.get(0)?, href: row.get(1)?, content_missing: row.get(2)?,
            }),
        ).optional()?)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DavSourceBinding {
    pub account_id: Option<String>,
    pub href: Option<String>,
    pub content_missing: bool,
}

pub(super) fn write_cached_dav_binding(
    conn: &Connection, source_id: &str, account_id: &str, href: &str, file_hash: Option<&str>,
) -> Result<(), CoreError> {
    let present: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM book_cache WHERE account_id=?1 AND href=?2 AND sha256=?3)",
        params![account_id, href.trim_start_matches('/'), file_hash],
        |row| row.get(0),
    )?;
    if !present {
        return Err(CoreError::PreconditionFailed);
    }
    write_dav_binding(conn, source_id, account_id, href)
}

fn write_dav_binding(
    conn: &Connection, source_id: &str, account_id: &str, href: &str,
) -> Result<(), CoreError> {
    if href.trim_start_matches('/').is_empty() || !safe_relative(href) {
        return Err(CoreError::InvalidDavPath);
    }
    if conn.execute(
        "UPDATE sources SET dav_account_id=?2, dav_href=?3 WHERE source_id=?1",
        params![source_id, account_id, href.trim_start_matches('/')],
    )? == 0 {
        return Err(CoreError::NotFound("source".into()));
    }
    Ok(())
}

fn preset_from_db(value: String) -> DavPreset {
    if value == "nextcloud" { DavPreset::Nextcloud } else { DavPreset::Custom }
}

