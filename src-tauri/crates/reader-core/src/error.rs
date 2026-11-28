use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("Invalid URL '{url}': {source}")]
    InvalidUrl {
        url: String,
        #[source]
        source: url::ParseError,
    },

    #[error("Invalid regex pattern '{pattern}': {source}")]
    InvalidRegex {
        pattern: String,
        #[source]
        source: regex::Error,
    },

    #[error("Invalid CSS selector '{selector}': {detail}")]
    InvalidSelector { selector: String, detail: String },

    #[error("Invalid site profile: {0}")]
    InvalidProfile(String),

    #[error("URL host '{host}' is not supported by site profile '{profile_id}' (expected one of: {expected})")]
    HostMismatch {
        profile_id: String,
        host: String,
        expected: String,
    },

    #[error("No page rule in profile '{profile_id}' matched URL '{url}'")]
    NoMatchingPage { profile_id: String, url: String },

    #[error("Page '{page_id}' in profile '{profile_id}' is unsupported: {reason}")]
    UnsupportedPage {
        profile_id: String,
        page_id: String,
        reason: String,
    },

    #[error("Required field '{field}' was not matched on page '{page_id}' ({detail})")]
    MissingRequiredField {
        page_id: String,
        field: String,
        detail: String,
    },

    #[error("Entity not found: {0}")]
    NotFound(String),

    #[error("Invalid enum value '{value}' for {kind}")]
    InvalidEnumValue { kind: &'static str, value: String },

    #[error("Unsupported local book format for '{path}': {detail}")]
    UnsupportedFormat { path: String, detail: String },

    #[error("Local document parse error ({format}): {detail}")]
    LocalParse { format: &'static str, detail: String },
}
