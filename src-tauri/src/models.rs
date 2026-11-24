use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkStatus { Unread, Reading, Read }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReadingDirection { Auto, VerticalRl, HorizontalTb }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SpreadMode { Paired, Single, Unknown }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckStatus { Untested, Pass, Partial, Fail }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage1Capability { Login, SessionPersist, OpenBook, ExtractMetadata, ReadPosition, RestorePosition }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PositionPrecision { FirstLine, KindleLocation, ChapterOnly, ManualLocation }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SourceRelation { Separate, SameEdition, Translation }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RestoreMethod { FirstLineDom, KindleGoto, UrlOnly, ManualPrompt }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcePosition {
    pub chapter_id: Option<String>,
    pub chapter_title: Option<String>,
    pub url: Option<String>,
    pub paragraph_index: Option<i64>,
    pub char_offset: Option<i64>,
    pub first_line_snippet: Option<String>,
    pub kindle_location: Option<String>,
    pub precision: PositionPrecision,
    pub direction: ReadingDirection,
    pub spread_mode: SpreadMode,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRecord {
    pub source_id: String,
    pub edition_id: String,
    pub work_id: String,
    pub provider_id: String,
    pub identity_key: String,
    pub title: String,
    pub author: String,
    pub url: String,
    pub language: Option<String>,
    pub direction_pref: ReadingDirection,
    pub position: Option<SourcePosition>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditionSummary {
    pub edition_id: String,
    pub work_id: String,
    pub label: String,
    pub sources: Vec<SourceRecord>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSummary {
    pub work_id: String,
    pub title: String,
    pub author: String,
    pub status: WorkStatus,
    pub editions: Vec<EditionSummary>,
    pub last_read_source_id: Option<String>,
    pub last_read_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteProfileSummary {
    pub id: String,
    pub name: String,
    pub hosts: Vec<String>,
    pub raw_json: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stage1CheckRecord {
    pub platform: String,
    pub provider_id: String,
    pub capability: Stage1Capability,
    pub status: CheckStatus,
    pub notes: String,
    pub observed_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapState {
    pub platform: String,
    pub arch: String,
    pub portable: bool,
    pub data_dir: String,
    pub works: Vec<WorkSummary>,
    pub profiles: Vec<SiteProfileSummary>,
    pub stage1_checks: Vec<Stage1CheckRecord>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub url: String,
    pub page_title: String,
    pub matched_page_id: Option<String>,
    pub restricted_message: Option<String>,
    pub identity_key: Option<String>,
    pub work_id_from_site: Option<String>,
    pub title: Option<String>,
    pub author: Option<String>,
    pub position: SourcePosition,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertSourceInput {
    pub source_id: Option<String>,
    pub target_work_id: Option<String>,
    pub relation: Option<SourceRelation>,
    pub provider_id: String,
    pub identity_key: String,
    pub title: String,
    pub author: String,
    pub url: String,
    pub language: Option<String>,
    pub direction_pref: Option<ReadingDirection>,
    pub position: Option<SourcePosition>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreOutcome {
    pub restored: bool,
    pub method: RestoreMethod,
    pub target_url: String,
    pub detail: String,
}
