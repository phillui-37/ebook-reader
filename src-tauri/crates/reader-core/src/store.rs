use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use uuid::Uuid;

use crate::error::CoreError;
use crate::rules::parse_site_profile;
use crate::types::{
    BootstrapState, CheckStatus, EditionSummary, PositionPrecision, ReadingDirection,
    SiteProfileSummary, SourcePosition, SourceRecord, SourceRelation, SpreadMode,
    Stage1Capability, Stage1CheckRecord, UpsertSourceInput, WorkStatus, WorkSummary,
};

const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS works (
    work_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'unread',
    last_read_source_id TEXT,
    last_read_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS editions (
    edition_id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL REFERENCES works(work_id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    language TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_editions_work_id ON editions(work_id);

CREATE TABLE IF NOT EXISTS sources (
    source_id TEXT PRIMARY KEY,
    edition_id TEXT NOT NULL REFERENCES editions(edition_id) ON DELETE CASCADE,
    work_id TEXT NOT NULL REFERENCES works(work_id) ON DELETE CASCADE,
    provider_id TEXT NOT NULL,
    identity_key TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    language TEXT,
    direction_pref TEXT NOT NULL DEFAULT 'vertical-rl',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sources_work_id ON sources(work_id);
CREATE INDEX IF NOT EXISTS idx_sources_edition_id ON sources(edition_id);
CREATE INDEX IF NOT EXISTS idx_sources_identity_key ON sources(identity_key);

CREATE TABLE IF NOT EXISTS source_positions (
    source_id TEXT PRIMARY KEY REFERENCES sources(source_id) ON DELETE CASCADE,
    chapter_id TEXT,
    chapter_title TEXT,
    url TEXT,
    paragraph_index INTEGER,
    char_offset INTEGER,
    first_line_snippet TEXT,
    kindle_location TEXT,
    precision TEXT NOT NULL,
    direction TEXT NOT NULL,
    spread_mode TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS site_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    hosts_json TEXT NOT NULL,
    raw_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage1_checks (
    platform TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    status TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    observed_at TEXT NOT NULL,
    PRIMARY KEY (platform, provider_id, capability)
);
"#;

pub fn resolve_data_dir(exe_path: &Path, fallback_app_data: &Path) -> (PathBuf, bool) {
    if let Some(exe_dir) = exe_path.parent() {
        if exe_dir.join("portable.marker").exists() {
            return (exe_dir.join("data"), true);
        }
    }
    (fallback_app_data.to_path_buf(), false)
}

fn now_utc_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub struct ReaderStore {
    conn: Connection,
}

impl ReaderStore {
    pub fn open(db_path: &Path, seed_profiles_dir: Option<&Path>) -> Result<Self, CoreError> {
        if db_path != Path::new(":memory:") {
            if let Some(parent) = db_path.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent)?;
                }
            }
        }

        let conn = Connection::open(db_path)?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        conn.execute_batch(SCHEMA_SQL)?;

        let store = Self { conn };
        if let Some(dir) = seed_profiles_dir {
            store.seed_profiles_from_dir(dir)?;
        }
        Ok(store)
    }

    fn seed_profiles_from_dir(&self, dir: &Path) -> Result<(), CoreError> {
        if !dir.exists() {
            return Ok(());
        }

        let mut entries: Vec<PathBuf> = fs::read_dir(dir)?
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|path| {
                path.is_file()
                    && path
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
            })
            .collect();
        entries.sort();

        let now = now_utc_iso();
        for path in entries {
            let raw_json = fs::read_to_string(&path)?;
            let parsed = parse_site_profile(&raw_json)?;
            let hosts_json = serde_json::to_string(&parsed.hosts)?;
            self.conn.execute(
                "INSERT OR IGNORE INTO site_profiles (id, name, hosts_json, raw_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![parsed.id, parsed.name, hosts_json, raw_json, now],
            )?;
        }
        Ok(())
    }

    pub fn get_bootstrap_state(
        &self,
        platform: &str,
        arch: &str,
        portable: bool,
        data_dir: &Path,
    ) -> Result<BootstrapState, CoreError> {
        Ok(BootstrapState {
            platform: platform.to_string(),
            arch: arch.to_string(),
            portable,
            data_dir: data_dir.to_string_lossy().into_owned(),
            works: self.list_works()?,
            profiles: self.list_profiles()?,
            stage1_checks: self.list_stage1_checks()?,
        })
    }

    pub fn list_profiles(&self) -> Result<Vec<SiteProfileSummary>, CoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, hosts_json, raw_json FROM site_profiles ORDER BY id ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let hosts_json: String = row.get(2)?;
            let raw_json: String = row.get(3)?;
            Ok((id, name, hosts_json, raw_json))
        })?;

        let mut profiles = Vec::new();
        for row in rows {
            let (id, name, hosts_json, raw_json) = row?;
            let hosts: Vec<String> = serde_json::from_str(&hosts_json)?;
            profiles.push(SiteProfileSummary {
                id,
                name,
                hosts,
                raw_json,
            });
        }
        Ok(profiles)
    }

    pub fn get_profile(&self, profile_id: &str) -> Result<Option<SiteProfileSummary>, CoreError> {
        let row = self
            .conn
            .query_row(
                "SELECT id, name, hosts_json, raw_json FROM site_profiles WHERE id = ?1",
                params![profile_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()?;

        match row {
            Some((id, name, hosts_json, raw_json)) => {
                let hosts: Vec<String> = serde_json::from_str(&hosts_json)?;
                Ok(Some(SiteProfileSummary {
                    id,
                    name,
                    hosts,
                    raw_json,
                }))
            }
            None => Ok(None),
        }
    }

    pub fn save_site_profile(&self, profile_json: &str) -> Result<SiteProfileSummary, CoreError> {
        let parsed = parse_site_profile(profile_json)?;
        let hosts_json = serde_json::to_string(&parsed.hosts)?;
        let now = now_utc_iso();

        self.conn.execute(
            "INSERT INTO site_profiles (id, name, hosts_json, raw_json, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET
                 name = excluded.name,
                 hosts_json = excluded.hosts_json,
                 raw_json = excluded.raw_json,
                 updated_at = excluded.updated_at",
            params![parsed.id, parsed.name, hosts_json, profile_json, now],
        )?;

        Ok(SiteProfileSummary {
            id: parsed.id,
            name: parsed.name,
            hosts: parsed.hosts,
            raw_json: profile_json.to_string(),
        })
    }

    pub fn list_stage1_checks(&self) -> Result<Vec<Stage1CheckRecord>, CoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT platform, provider_id, capability, status, notes, observed_at
             FROM stage1_checks
             ORDER BY platform ASC, provider_id ASC, capability ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })?;

        let mut checks = Vec::new();
        for row in rows {
            let (platform, provider_id, cap_str, status_str, notes, observed_at) = row?;
            checks.push(Stage1CheckRecord {
                platform,
                provider_id,
                capability: Stage1Capability::from_str(&cap_str)?,
                status: CheckStatus::from_str(&status_str)?,
                notes,
                observed_at,
            });
        }
        Ok(checks)
    }

    pub fn save_stage1_check(
        &self,
        platform: &str,
        provider_id: &str,
        capability: Stage1Capability,
        status: CheckStatus,
        notes: &str,
    ) -> Result<Vec<Stage1CheckRecord>, CoreError> {
        let observed_at = now_utc_iso();
        self.conn.execute(
            "INSERT INTO stage1_checks (platform, provider_id, capability, status, notes, observed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(platform, provider_id, capability) DO UPDATE SET
                 status = excluded.status,
                 notes = excluded.notes,
                 observed_at = excluded.observed_at",
            params![
                platform,
                provider_id,
                capability.as_str(),
                status.as_str(),
                notes,
                observed_at
            ],
        )?;
        self.list_stage1_checks()
    }

    pub fn get_source(&self, source_id: &str) -> Result<Option<SourceRecord>, CoreError> {
        let row = self
            .conn
            .query_row(
                "SELECT source_id, edition_id, work_id, provider_id, identity_key, title, author, url, language, direction_pref
                 FROM sources
                 WHERE source_id = ?1",
                params![source_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, Option<String>>(8)?,
                        row.get::<_, String>(9)?,
                    ))
                },
            )
            .optional()?;

        let Some((
            sid,
            edition_id,
            work_id,
            provider_id,
            identity_key,
            title,
            author,
            url,
            language,
            dir_str,
        )) = row
        else {
            return Ok(None);
        };

        let position = self.load_position(&sid)?;
        Ok(Some(SourceRecord {
            source_id: sid,
            edition_id,
            work_id,
            provider_id,
            identity_key,
            title,
            author,
            url,
            language,
            direction_pref: ReadingDirection::from_str(&dir_str)?,
            position,
        }))
    }

    fn load_position(&self, source_id: &str) -> Result<Option<SourcePosition>, CoreError> {
        let row = self
            .conn
            .query_row(
                "SELECT chapter_id, chapter_title, url, paragraph_index, char_offset,
                        first_line_snippet, kindle_location, precision, direction, spread_mode, updated_at
                 FROM source_positions
                 WHERE source_id = ?1",
                params![source_id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<u32>>(3)?,
                        row.get::<_, Option<u32>>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, Option<String>>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, String>(8)?,
                        row.get::<_, String>(9)?,
                        row.get::<_, String>(10)?,
                    ))
                },
            )
            .optional()?;

        let Some((
            chapter_id,
            chapter_title,
            url,
            paragraph_index,
            char_offset,
            first_line_snippet,
            kindle_location,
            precision_str,
            direction_str,
            spread_str,
            updated_at,
        )) = row
        else {
            return Ok(None);
        };

        Ok(Some(SourcePosition {
            chapter_id,
            chapter_title,
            url,
            paragraph_index,
            char_offset,
            first_line_snippet,
            kindle_location,
            precision: PositionPrecision::from_str(&precision_str)?,
            direction: ReadingDirection::from_str(&direction_str)?,
            spread_mode: SpreadMode::from_str(&spread_str)?,
            updated_at,
        }))
    }

    pub fn list_works(&self) -> Result<Vec<WorkSummary>, CoreError> {
        let mut pos_stmt = self.conn.prepare(
            "SELECT source_id, chapter_id, chapter_title, url, paragraph_index, char_offset,
                    first_line_snippet, kindle_location, precision, direction, spread_mode, updated_at
             FROM source_positions",
        )?;
        let pos_rows = pos_stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<u32>>(4)?,
                row.get::<_, Option<u32>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, String>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
                row.get::<_, String>(11)?,
            ))
        })?;

        let mut positions_by_source: HashMap<String, SourcePosition> = HashMap::new();
        for row in pos_rows {
            let (
                source_id,
                chapter_id,
                chapter_title,
                url,
                paragraph_index,
                char_offset,
                first_line_snippet,
                kindle_location,
                precision_str,
                direction_str,
                spread_str,
                updated_at,
            ) = row?;
            positions_by_source.insert(
                source_id,
                SourcePosition {
                    chapter_id,
                    chapter_title,
                    url,
                    paragraph_index,
                    char_offset,
                    first_line_snippet,
                    kindle_location,
                    precision: PositionPrecision::from_str(&precision_str)?,
                    direction: ReadingDirection::from_str(&direction_str)?,
                    spread_mode: SpreadMode::from_str(&spread_str)?,
                    updated_at,
                },
            );
        }

        let mut src_stmt = self.conn.prepare(
            "SELECT source_id, edition_id, work_id, provider_id, identity_key, title, author, url, language, direction_pref
             FROM sources
             ORDER BY created_at ASC, source_id ASC",
        )?;
        let src_rows = src_stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, String>(9)?,
            ))
        })?;

        let mut sources_by_edition: HashMap<String, Vec<SourceRecord>> = HashMap::new();
        for row in src_rows {
            let (
                source_id,
                edition_id,
                work_id,
                provider_id,
                identity_key,
                title,
                author,
                url,
                language,
                dir_str,
            ) = row?;
            let position = positions_by_source.remove(&source_id);
            sources_by_edition
                .entry(edition_id.clone())
                .or_default()
                .push(SourceRecord {
                    source_id,
                    edition_id,
                    work_id,
                    provider_id,
                    identity_key,
                    title,
                    author,
                    url,
                    language,
                    direction_pref: ReadingDirection::from_str(&dir_str)?,
                    position,
                });
        }

        let mut ed_stmt = self.conn.prepare(
            "SELECT edition_id, work_id, label
             FROM editions
             ORDER BY sort_order ASC, created_at ASC, edition_id ASC",
        )?;
        let ed_rows = ed_stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;

        let mut editions_by_work: HashMap<String, Vec<EditionSummary>> = HashMap::new();
        for row in ed_rows {
            let (edition_id, work_id, label) = row?;
            let sources = sources_by_edition.remove(&edition_id).unwrap_or_default();
            editions_by_work
                .entry(work_id.clone())
                .or_default()
                .push(EditionSummary {
                    edition_id,
                    work_id,
                    label,
                    sources,
                });
        }

        let mut work_stmt = self.conn.prepare(
            "SELECT work_id, title, author, status, last_read_source_id, last_read_at
             FROM works
             ORDER BY COALESCE(last_read_at, updated_at) DESC, created_at ASC, work_id ASC",
        )?;
        let work_rows = work_stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })?;

        let mut works = Vec::new();
        for row in work_rows {
            let (work_id, title, author, status_str, last_read_source_id, last_read_at) = row?;
            let editions = editions_by_work.remove(&work_id).unwrap_or_default();
            works.push(WorkSummary {
                work_id,
                title,
                author,
                status: WorkStatus::from_str(&status_str)?,
                editions,
                last_read_source_id,
                last_read_at,
            });
        }
        Ok(works)
    }

    pub fn set_work_status(
        &self,
        work_id: &str,
        status: WorkStatus,
    ) -> Result<Vec<WorkSummary>, CoreError> {
        let now = now_utc_iso();
        let changed = self.conn.execute(
            "UPDATE works SET status = ?1, updated_at = ?2 WHERE work_id = ?3",
            params![status.as_str(), now, work_id],
        )?;
        if changed == 0 {
            return Err(CoreError::NotFound(format!("work '{work_id}'")));
        }
        self.list_works()
    }

    pub fn upsert_source_and_position(
        &mut self,
        input: UpsertSourceInput,
    ) -> Result<Vec<WorkSummary>, CoreError> {
        let tx = self.conn.transaction()?;
        let now = now_utc_iso();

        let existing_source = find_existing_source(&tx, &input)?;
        let relation = input.relation.unwrap_or(SourceRelation::Separate);

        let (source_id, final_work_id) = match existing_source {
            Some(existing) => {
                let direction_pref = input.direction_pref.unwrap_or(existing.direction_pref);
                let new_title = if input.title.trim().is_empty() {
                    existing.title.clone()
                } else {
                    input.title.trim().to_string()
                };
                let new_author = if input.author.trim().is_empty() {
                    existing.author.clone()
                } else {
                    input.author.trim().to_string()
                };
                let new_url = if input.url.trim().is_empty() {
                    existing.url.clone()
                } else {
                    input.url.trim().to_string()
                };
                let new_lang = input
                    .language
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .or(existing.language.clone());

                let target_work_move = input
                    .target_work_id
                    .as_deref()
                    .filter(|tid| !tid.is_empty() && *tid != existing.work_id)
                    .filter(|_| matches!(relation, SourceRelation::SameEdition | SourceRelation::Translation));

                if let Some(target_wid) = target_work_move {
                    let old_work_status = get_work_status_tx(&tx, &existing.work_id)?;
                    let target_work_status = get_work_status_tx(&tx, target_wid)?;
                    let merged_status = old_work_status
                        .max(target_work_status)
                        .max(WorkStatus::Reading);

                    let dest_edition_id = resolve_or_create_edition_tx(
                        &tx,
                        target_wid,
                        relation,
                        new_lang.as_deref(),
                        &input.provider_id,
                        &now,
                    )?;

                    tx.execute(
                        "UPDATE sources
                         SET edition_id = ?1, work_id = ?2, provider_id = ?3, identity_key = ?4,
                             title = ?5, author = ?6, url = ?7, language = ?8, direction_pref = ?9, updated_at = ?10
                         WHERE source_id = ?11",
                        params![
                            dest_edition_id,
                            target_wid,
                            input.provider_id,
                            input.identity_key,
                            new_title,
                            new_author,
                            new_url,
                            new_lang,
                            direction_pref.as_str(),
                            now,
                            existing.source_id,
                        ],
                    )?;

                    tx.execute(
                        "UPDATE works SET status = ?1, updated_at = ?2 WHERE work_id = ?3",
                        params![merged_status.as_str(), now, target_wid],
                    )?;

                    cleanup_work_and_edition_tx(&tx, &existing.work_id, &existing.edition_id, &now)?;
                    (existing.source_id, target_wid.to_string())
                } else {
                    tx.execute(
                        "UPDATE sources
                         SET provider_id = ?1, identity_key = ?2, title = ?3, author = ?4,
                             url = ?5, language = ?6, direction_pref = ?7, updated_at = ?8
                         WHERE source_id = ?9",
                        params![
                            input.provider_id,
                            input.identity_key,
                            new_title,
                            new_author,
                            new_url,
                            new_lang,
                            direction_pref.as_str(),
                            now,
                            existing.source_id,
                        ],
                    )?;

                    let cur_status = get_work_status_tx(&tx, &existing.work_id)?;
                    let next_status = cur_status.max(WorkStatus::Reading);
                    tx.execute(
                        "UPDATE works SET status = ?1, updated_at = ?2 WHERE work_id = ?3",
                        params![next_status.as_str(), now, existing.work_id],
                    )?;

                    (existing.source_id, existing.work_id)
                }
            }
            None => {
                let source_id = input
                    .source_id
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let direction_pref = input.direction_pref.unwrap_or(ReadingDirection::VerticalRl);
                let clean_title = input.title.trim().to_string();
                let clean_author = input.author.trim().to_string();
                let clean_url = input.url.trim().to_string();
                let clean_lang = input.language.clone().filter(|s| !s.trim().is_empty());

                let attach_work_id = input
                    .target_work_id
                    .as_deref()
                    .filter(|tid| !tid.is_empty())
                    .filter(|_| matches!(relation, SourceRelation::SameEdition | SourceRelation::Translation));

                let (work_id, edition_id) = if let Some(target_wid) = attach_work_id {
                    let target_status = get_work_status_tx(&tx, target_wid)?;
                    let merged_status = target_status.max(WorkStatus::Reading);
                    tx.execute(
                        "UPDATE works SET status = ?1, updated_at = ?2 WHERE work_id = ?3",
                        params![merged_status.as_str(), now, target_wid],
                    )?;
                    let ed_id = resolve_or_create_edition_tx(
                        &tx,
                        target_wid,
                        relation,
                        clean_lang.as_deref(),
                        &input.provider_id,
                        &now,
                    )?;
                    (target_wid.to_string(), ed_id)
                } else {
                    let wid = Uuid::new_v4().to_string();
                    tx.execute(
                        "INSERT INTO works (work_id, title, author, status, last_read_source_id, last_read_at, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                        params![
                            wid,
                            clean_title,
                            clean_author,
                            WorkStatus::Reading.as_str(),
                            source_id,
                            now,
                            now,
                            now
                        ],
                    )?;
                    let ed_id = Uuid::new_v4().to_string();
                    let label = clean_lang
                        .clone()
                        .unwrap_or_else(|| "原版".to_string());
                    tx.execute(
                        "INSERT INTO editions (edition_id, work_id, label, language, sort_order, created_at)
                         VALUES (?1, ?2, ?3, ?4, 0, ?5)",
                        params![ed_id, wid, label, clean_lang, now],
                    )?;
                    (wid, ed_id)
                };

                tx.execute(
                    "INSERT INTO sources (
                        source_id, edition_id, work_id, provider_id, identity_key,
                        title, author, url, language, direction_pref, created_at, updated_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    params![
                        source_id,
                        edition_id,
                        work_id,
                        input.provider_id,
                        input.identity_key,
                        clean_title,
                        clean_author,
                        clean_url,
                        clean_lang,
                        direction_pref.as_str(),
                        now,
                        now,
                    ],
                )?;

                (source_id, work_id)
            }
        };

        if let Some(pos) = input.position {
            let pos_ts = if pos.updated_at.trim().is_empty() {
                now.clone()
            } else {
                pos.updated_at.clone()
            };
            tx.execute(
                "INSERT INTO source_positions (
                    source_id, chapter_id, chapter_title, url, paragraph_index, char_offset,
                    first_line_snippet, kindle_location, precision, direction, spread_mode, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                ON CONFLICT(source_id) DO UPDATE SET
                    chapter_id = excluded.chapter_id,
                    chapter_title = excluded.chapter_title,
                    url = excluded.url,
                    paragraph_index = excluded.paragraph_index,
                    char_offset = excluded.char_offset,
                    first_line_snippet = excluded.first_line_snippet,
                    kindle_location = excluded.kindle_location,
                    precision = excluded.precision,
                    direction = excluded.direction,
                    spread_mode = excluded.spread_mode,
                    updated_at = excluded.updated_at",
                params![
                    source_id,
                    pos.chapter_id,
                    pos.chapter_title,
                    pos.url,
                    pos.paragraph_index,
                    pos.char_offset,
                    pos.first_line_snippet,
                    pos.kindle_location,
                    pos.precision.as_str(),
                    pos.direction.as_str(),
                    pos.spread_mode.as_str(),
                    pos_ts,
                ],
            )?;

            tx.execute(
                "UPDATE works SET last_read_source_id = ?1, last_read_at = ?2, updated_at = ?3 WHERE work_id = ?4",
                params![source_id, pos_ts, now, final_work_id],
            )?;
        } else {
            recompute_work_last_read_tx(&tx, &final_work_id, Some(&source_id), &now)?;
        }

        tx.commit()?;
        self.list_works()
    }

    pub fn detach_source(&mut self, source_id: &str) -> Result<Vec<WorkSummary>, CoreError> {
        let tx = self.conn.transaction()?;
        let now = now_utc_iso();

        let source_row = tx
            .query_row(
                "SELECT edition_id, work_id, title, author, language FROM sources WHERE source_id = ?1",
                params![source_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .optional()?;

        let Some((old_edition_id, old_work_id, src_title, src_author, src_lang)) = source_row else {
            return Err(CoreError::NotFound(format!("source '{source_id}'")));
        };

        let work_source_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM sources WHERE work_id = ?1",
            params![old_work_id],
            |row| row.get(0),
        )?;

        if work_source_count <= 1 {
            tx.commit()?;
            return self.list_works();
        }

        let inherited_status = get_work_status_tx(&tx, &old_work_id)?;
        let pos_updated_at: Option<String> = tx
            .query_row(
                "SELECT updated_at FROM source_positions WHERE source_id = ?1",
                params![source_id],
                |row| row.get(0),
            )
            .optional()?;

        let new_work_id = Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO works (work_id, title, author, status, last_read_source_id, last_read_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                new_work_id,
                src_title,
                src_author,
                inherited_status.as_str(),
                source_id,
                pos_updated_at.as_deref().unwrap_or(&now),
                now,
                now
            ],
        )?;

        let old_edition_label: Option<String> = tx
            .query_row(
                "SELECT label FROM editions WHERE edition_id = ?1",
                params![old_edition_id],
                |row| row.get(0),
            )
            .optional()?;

        let new_edition_id = Uuid::new_v4().to_string();
        let new_label = src_lang
            .clone()
            .or(old_edition_label)
            .unwrap_or_else(|| "原版".to_string());

        tx.execute(
            "INSERT INTO editions (edition_id, work_id, label, language, sort_order, created_at)
             VALUES (?1, ?2, ?3, ?4, 0, ?5)",
            params![new_edition_id, new_work_id, new_label, src_lang, now],
        )?;

        tx.execute(
            "UPDATE sources SET work_id = ?1, edition_id = ?2, updated_at = ?3 WHERE source_id = ?4",
            params![new_work_id, new_edition_id, now, source_id],
        )?;

        cleanup_work_and_edition_tx(&tx, &old_work_id, &old_edition_id, &now)?;

        tx.commit()?;
        self.list_works()
    }
}

struct ExistingSourceRow {
    source_id: String,
    edition_id: String,
    work_id: String,
    title: String,
    author: String,
    url: String,
    language: Option<String>,
    direction_pref: ReadingDirection,
}

fn find_existing_source(
    tx: &Transaction<'_>,
    input: &UpsertSourceInput,
) -> Result<Option<ExistingSourceRow>, CoreError> {
    if let Some(sid) = input.source_id.as_deref().filter(|s| !s.trim().is_empty()) {
        if let Some(found) = query_source_by_clause(tx, "source_id = ?1", sid)? {
            return Ok(Some(found));
        }
    }
    if !input.identity_key.trim().is_empty() {
        if let Some(found) = query_source_by_provider_and_key(tx, &input.provider_id, &input.identity_key)? {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

fn query_source_by_clause(
    tx: &Transaction<'_>,
    where_clause: &str,
    param: &str,
) -> Result<Option<ExistingSourceRow>, CoreError> {
    let sql = format!(
        "SELECT source_id, edition_id, work_id, title, author, url, language, direction_pref
         FROM sources WHERE {where_clause} LIMIT 1"
    );
    let row = tx
        .query_row(&sql, params![param], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, String>(7)?,
            ))
        })
        .optional()?;

    match row {
        Some((source_id, edition_id, work_id, title, author, url, language, dir_str)) => {
            Ok(Some(ExistingSourceRow {
                source_id,
                edition_id,
                work_id,
                title,
                author,
                url,
                language,
                direction_pref: ReadingDirection::from_str(&dir_str)?,
            }))
        }
        None => Ok(None),
    }
}

fn query_source_by_provider_and_key(
    tx: &Transaction<'_>,
    provider_id: &str,
    identity_key: &str,
) -> Result<Option<ExistingSourceRow>, CoreError> {
    let row = tx
        .query_row(
            "SELECT source_id, edition_id, work_id, title, author, url, language, direction_pref
             FROM sources
             WHERE provider_id = ?1 AND identity_key = ?2
             ORDER BY created_at ASC
             LIMIT 1",
            params![provider_id, identity_key],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, String>(7)?,
                ))
            },
        )
        .optional()?;

    match row {
        Some((source_id, edition_id, work_id, title, author, url, language, dir_str)) => {
            Ok(Some(ExistingSourceRow {
                source_id,
                edition_id,
                work_id,
                title,
                author,
                url,
                language,
                direction_pref: ReadingDirection::from_str(&dir_str)?,
            }))
        }
        None => Ok(None),
    }
}

fn get_work_status_tx(tx: &Transaction<'_>, work_id: &str) -> Result<WorkStatus, CoreError> {
    let status_str: Option<String> = tx
        .query_row(
            "SELECT status FROM works WHERE work_id = ?1",
            params![work_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(s) = status_str else {
        return Err(CoreError::NotFound(format!("work '{work_id}'")));
    };
    WorkStatus::from_str(&s)
}

fn resolve_or_create_edition_tx(
    tx: &Transaction<'_>,
    work_id: &str,
    relation: SourceRelation,
    language: Option<&str>,
    provider_id: &str,
    now: &str,
) -> Result<String, CoreError> {
    if relation == SourceRelation::SameEdition {
        if let Some(lang) = language {
            let matching_ed: Option<String> = tx
                .query_row(
                    "SELECT edition_id FROM editions WHERE work_id = ?1 AND language = ?2 ORDER BY sort_order ASC, created_at ASC LIMIT 1",
                    params![work_id, lang],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(ed_id) = matching_ed {
                return Ok(ed_id);
            }
        }

        let first_ed: Option<String> = tx
            .query_row(
                "SELECT edition_id FROM editions WHERE work_id = ?1 ORDER BY sort_order ASC, created_at ASC LIMIT 1",
                params![work_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(ed_id) = first_ed {
            return Ok(ed_id);
        }
    }

    let next_order: i64 = tx.query_row(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM editions WHERE work_id = ?1",
        params![work_id],
        |row| row.get(0),
    )?;

    let edition_id = Uuid::new_v4().to_string();
    let label = match relation {
        SourceRelation::Translation => language
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("譯本 ({provider_id})")),
        _ => language
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| "原版".to_string()),
    };

    tx.execute(
        "INSERT INTO editions (edition_id, work_id, label, language, sort_order, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![edition_id, work_id, label, language, next_order, now],
    )?;
    Ok(edition_id)
}

fn cleanup_work_and_edition_tx(
    tx: &Transaction<'_>,
    work_id: &str,
    edition_id: &str,
    now: &str,
) -> Result<(), CoreError> {
    let edition_sources: i64 = tx.query_row(
        "SELECT COUNT(*) FROM sources WHERE edition_id = ?1",
        params![edition_id],
        |row| row.get(0),
    )?;
    if edition_sources == 0 {
        tx.execute(
            "DELETE FROM editions WHERE edition_id = ?1",
            params![edition_id],
        )?;
    }

    let work_sources: i64 = tx.query_row(
        "SELECT COUNT(*) FROM sources WHERE work_id = ?1",
        params![work_id],
        |row| row.get(0),
    )?;
    if work_sources == 0 {
        tx.execute("DELETE FROM works WHERE work_id = ?1", params![work_id])?;
    } else {
        recompute_work_last_read_tx(tx, work_id, None, now)?;
    }
    Ok(())
}

fn recompute_work_last_read_tx(
    tx: &Transaction<'_>,
    work_id: &str,
    fallback_source_id: Option<&str>,
    now: &str,
) -> Result<(), CoreError> {
    let latest_pos: Option<(String, String)> = tx
        .query_row(
            "SELECT s.source_id, sp.updated_at
             FROM sources s
             JOIN source_positions sp ON sp.source_id = s.source_id
             WHERE s.work_id = ?1
             ORDER BY sp.updated_at DESC, s.created_at DESC
             LIMIT 1",
            params![work_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;

    if let Some((sid, updated_at)) = latest_pos {
        tx.execute(
            "UPDATE works SET last_read_source_id = ?1, last_read_at = ?2, updated_at = ?3 WHERE work_id = ?4",
            params![sid, updated_at, now, work_id],
        )?;
        return Ok(());
    }

    let any_source: Option<(String, String)> = tx
        .query_row(
            "SELECT source_id, updated_at FROM sources WHERE work_id = ?1 ORDER BY updated_at DESC LIMIT 1",
            params![work_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;

    let (last_sid, last_at) = match (fallback_source_id, any_source) {
        (Some(sid), _) => (Some(sid.to_string()), Some(now.to_string())),
        (None, Some((sid, ts))) => (Some(sid), Some(ts)),
        (None, None) => (None, None),
    };

    tx.execute(
        "UPDATE works SET last_read_source_id = ?1, last_read_at = ?2, updated_at = ?3 WHERE work_id = ?4",
        params![last_sid, last_at, now, work_id],
    )?;
    Ok(())
}
