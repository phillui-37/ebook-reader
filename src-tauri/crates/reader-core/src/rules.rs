use std::collections::HashMap;

use chrono::{SecondsFormat, Utc};
use regex::Regex;
use scraper::{ElementRef, Html, Selector};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::error::CoreError;
use crate::types::{PositionPrecision, ProbeResult, ReadingDirection, SourcePosition, SpreadMode};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteProfile {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub hosts: Vec<String>,
    #[serde(default)]
    pub pages: Vec<PageRule>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRule {
    pub id: String,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub support: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub fields: HashMap<String, FieldRule>,
    #[serde(default)]
    pub conditions: Vec<ConditionRule>,
    #[serde(default)]
    pub records: Vec<RecordRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldRule {
    pub method: String,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub capture: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub attribute: Option<String>,
    #[serde(default)]
    pub many: bool,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub transforms: Vec<TransformRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransformRule {
    pub transform: String,
    #[serde(default)]
    pub separator: Option<String>,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConditionRule {
    pub selector: String,
    pub pattern: String,
    pub status: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordRule {
    pub name: String,
    pub selector: String,
    #[serde(default)]
    pub fields: HashMap<String, FieldRule>,
    #[serde(default)]
    pub records: Vec<RecordRule>,
}

#[derive(Debug, Clone)]
enum ExtractedValue {
    Single(String),
    Many(Vec<String>),
}

impl ExtractedValue {
    fn as_joined_non_empty(&self) -> Option<String> {
        match self {
            Self::Single(s) => {
                let trimmed = s.trim();
                (!trimmed.is_empty()).then(|| s.clone())
            }
            Self::Many(items) => {
                let non_empty: Vec<&str> = items
                    .iter()
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .collect();
                (!non_empty.is_empty()).then(|| non_empty.join(", "))
            }
        }
    }
}

pub fn parse_site_profile(profile_json: &str) -> Result<SiteProfile, CoreError> {
    let profile: SiteProfile = serde_json::from_str(profile_json)?;
    if profile.id.trim().is_empty() {
        return Err(CoreError::InvalidProfile(
            "site profile 'id' must not be empty".to_string(),
        ));
    }
    if profile.name.trim().is_empty() {
        return Err(CoreError::InvalidProfile(
            "site profile 'name' must not be empty".to_string(),
        ));
    }
    if profile.hosts.is_empty() || profile.hosts.iter().all(|h| h.trim().is_empty()) {
        return Err(CoreError::InvalidProfile(
            "site profile 'hosts' must contain at least one host".to_string(),
        ));
    }

    for page in &profile.pages {
        if let Some(pat) = &page.pattern {
            Regex::new(pat).map_err(|source| CoreError::InvalidRegex {
                pattern: pat.clone(),
                source,
            })?;
        }
        for field in page.fields.values() {
            validate_field_rule(field)?;
        }
        for cond in &page.conditions {
            parse_css_selector(&cond.selector)?;
            Regex::new(&cond.pattern).map_err(|source| CoreError::InvalidRegex {
                pattern: cond.pattern.clone(),
                source,
            })?;
        }
        for rec in &page.records {
            validate_record_rule(rec)?;
        }
    }

    Ok(profile)
}

fn validate_field_rule(field: &FieldRule) -> Result<(), CoreError> {
    match field.method.as_str() {
        "css" => {
            let sel = field.selector.as_deref().ok_or_else(|| {
                CoreError::InvalidProfile("css field rule is missing 'selector'".to_string())
            })?;
            let normalized = normalize_scope_selector(sel);
            if !normalized.is_empty() {
                parse_css_selector(&normalized)?;
            }
        }
        "url" => {
            let pat = field.pattern.as_deref().ok_or_else(|| {
                CoreError::InvalidProfile("url field rule is missing 'pattern'".to_string())
            })?;
            Regex::new(pat).map_err(|source| CoreError::InvalidRegex {
                pattern: pat.to_string(),
                source,
            })?;
        }
        "template" => {
            if field.value.is_none() {
                return Err(CoreError::InvalidProfile(
                    "template field rule is missing 'value'".to_string(),
                ));
            }
        }
        other => {
            return Err(CoreError::InvalidProfile(format!(
                "unsupported field extraction method '{other}'"
            )));
        }
    }

    for tr in &field.transforms {
        if tr.transform == "replace" {
            let pat = tr.pattern.as_deref().ok_or_else(|| {
                CoreError::InvalidProfile("replace transform is missing 'pattern'".to_string())
            })?;
            Regex::new(pat).map_err(|source| CoreError::InvalidRegex {
                pattern: pat.to_string(),
                source,
            })?;
        }
    }

    Ok(())
}

fn validate_record_rule(record: &RecordRule) -> Result<(), CoreError> {
    let normalized = normalize_scope_selector(&record.selector);
    if !normalized.is_empty() {
        parse_css_selector(&normalized)?;
    }
    for field in record.fields.values() {
        validate_field_rule(field)?;
    }
    for child in &record.records {
        validate_record_rule(child)?;
    }
    Ok(())
}

fn normalize_scope_selector(selector: &str) -> String {
    let trimmed = selector.trim();
    if trimmed == ":scope" {
        String::new()
    } else if let Some(rest) = trimmed.strip_prefix(":scope") {
        let rest = rest.trim_start();
        if let Some(after_gt) = rest.strip_prefix('>') {
            after_gt.trim_start().to_string()
        } else {
            rest.to_string()
        }
    } else {
        trimmed.to_string()
    }
}

fn parse_css_selector(selector: &str) -> Result<Selector, CoreError> {
    Selector::parse(selector).map_err(|err| CoreError::InvalidSelector {
        selector: selector.to_string(),
        detail: format!("{err:?}"),
    })
}

fn host_matches(profile_hosts: &[String], actual_host: &str) -> bool {
    let actual_lower = actual_host.to_ascii_lowercase();
    let actual_bare = actual_lower.strip_prefix("www.").unwrap_or(&actual_lower);
    profile_hosts.iter().any(|expected| {
        let exp_lower = expected.trim().to_ascii_lowercase();
        let exp_bare = exp_lower.strip_prefix("www.").unwrap_or(&exp_lower);
        actual_lower == exp_lower || actual_bare == exp_bare
    })
}

pub fn evaluate_html(
    profile_json: &str,
    page_url: &str,
    html: &str,
) -> Result<ProbeResult, CoreError> {
    let profile = parse_site_profile(profile_json)?;
    let parsed_url = Url::parse(page_url).map_err(|source| CoreError::InvalidUrl {
        url: page_url.to_string(),
        source,
    })?;

    let host = parsed_url.host_str().unwrap_or_default();
    if !host_matches(&profile.hosts, host) {
        return Err(CoreError::HostMismatch {
            profile_id: profile.id,
            host: host.to_string(),
            expected: profile.hosts.join(", "),
        });
    }

    let document = Html::parse_document(html);
    let page_title = extract_document_title(&document);
    let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);

    if host.eq_ignore_ascii_case("read.amazon.co.jp") {
        return Ok(evaluate_kindle_cloud_reader(
            &profile.id,
            &parsed_url,
            page_url,
            &document,
            page_title,
            now,
        ));
    }

    let mut matched: Option<(&PageRule, HashMap<String, String>)> = None;
    for page in &profile.pages {
        let Some(pattern) = &page.pattern else {
            continue;
        };
        let re = Regex::new(pattern).map_err(|source| CoreError::InvalidRegex {
            pattern: pattern.clone(),
            source,
        })?;

        if let Some(caps) = re
            .captures(page_url)
            .or_else(|| re.captures(parsed_url.path()))
        {
            let mut vars = HashMap::new();
            vars.insert("scheme".to_string(), parsed_url.scheme().to_string());
            vars.insert("host".to_string(), host.to_string());
            vars.insert("path".to_string(), parsed_url.path().to_string());
            vars.insert("url".to_string(), page_url.to_string());

            for name in re.capture_names().flatten() {
                if let Some(m) = caps.name(name) {
                    vars.insert(name.to_string(), m.as_str().to_string());
                }
            }
            matched = Some((page, vars));
            break;
        }
    }

    let Some((page, mut template_vars)) = matched else {
        for page in &profile.pages {
            if page.pattern.is_none() && page.support.as_deref() == Some("unsupported") {
                if parsed_url.path().contains(&page.id) {
                    return Err(CoreError::UnsupportedPage {
                        profile_id: profile.id,
                        page_id: page.id.clone(),
                        reason: page
                            .reason
                            .clone()
                            .unwrap_or_else(|| "Unsupported page".to_string()),
                    });
                }
            }
        }
        return Err(CoreError::NoMatchingPage {
            profile_id: profile.id,
            url: page_url.to_string(),
        });
    };

    if page.support.as_deref() == Some("unsupported") {
        return Err(CoreError::UnsupportedPage {
            profile_id: profile.id,
            page_id: page.id.clone(),
            reason: page
                .reason
                .clone()
                .unwrap_or_else(|| "Unsupported page".to_string()),
        });
    }

    let mut restricted_message: Option<String> = None;
    for cond in &page.conditions {
        let sel = parse_css_selector(&cond.selector)?;
        let re = Regex::new(&cond.pattern).map_err(|source| CoreError::InvalidRegex {
            pattern: cond.pattern.clone(),
            source,
        })?;
        for el in document.select(&sel) {
            let text = el.text().collect::<Vec<_>>().join("");
            if re.is_match(&text) && cond.status == "restricted" {
                restricted_message = Some(cond.message.clone());
                break;
            }
        }
        if restricted_message.is_some() {
            break;
        }
    }

    let mut extracted_fields: HashMap<String, ExtractedValue> = HashMap::new();

    // Two-pass evaluation: non-template fields first so templates can reference extracted fields.
    let mut deferred_templates: Vec<(&String, &FieldRule)> = Vec::new();
    let mut sorted_keys: Vec<&String> = page.fields.keys().collect();
    sorted_keys.sort();

    for key in sorted_keys {
        let rule = &page.fields[key];
        if rule.method == "template" {
            deferred_templates.push((key, rule));
            continue;
        }
        let val = evaluate_field(rule, page_url, &parsed_url, &document, &template_vars)?;
        if let Some(joined) = val.as_ref().and_then(ExtractedValue::as_joined_non_empty) {
            template_vars.insert(key.clone(), joined);
        } else if rule.required && restricted_message.is_none() {
            return Err(CoreError::MissingRequiredField {
                page_id: page.id.clone(),
                field: key.clone(),
                detail: describe_field_rule(rule),
            });
        }
        if let Some(v) = val {
            extracted_fields.insert(key.clone(), v);
        }
    }

    for (key, rule) in deferred_templates {
        let val = evaluate_field(rule, page_url, &parsed_url, &document, &template_vars)?;
        if let Some(joined) = val.as_ref().and_then(ExtractedValue::as_joined_non_empty) {
            template_vars.insert(key.clone(), joined);
        } else if rule.required && restricted_message.is_none() {
            return Err(CoreError::MissingRequiredField {
                page_id: page.id.clone(),
                field: key.clone(),
                detail: describe_field_rule(rule),
            });
        }
        if let Some(v) = val {
            extracted_fields.insert(key.clone(), v);
        }
    }

    // Evaluate nested record selectors to validate catalog rules against HTML when present.
    let mut first_catalog_chapter: Option<(Option<String>, Option<String>)> = None;
    if !page.records.is_empty() {
        first_catalog_chapter = extract_first_nested_chapter(&document, &parsed_url, &page.records)?;
    }

    let work_id_from_site = extracted_fields
        .get("productId")
        .and_then(ExtractedValue::as_joined_non_empty)
        .or_else(|| {
            extracted_fields
                .get("workId")
                .and_then(ExtractedValue::as_joined_non_empty)
        })
        .or_else(|| template_vars.get("productId").cloned())
        .or_else(|| template_vars.get("workId").cloned());

    let identity_key = work_id_from_site.as_ref().map(|wid| {
        if profile.id == "kindle-jp" {
            format!("kindle-jp:{wid}")
        } else {
            format!("site:{}:{wid}", profile.id)
        }
    });

    let extracted_title = extracted_fields
        .get("title")
        .and_then(ExtractedValue::as_joined_non_empty);
    let author = extracted_fields
        .get("author")
        .and_then(ExtractedValue::as_joined_non_empty);

    let chapter_id = extracted_fields
        .get("chapterId")
        .and_then(ExtractedValue::as_joined_non_empty)
        .or_else(|| template_vars.get("chapterId").cloned())
        .or_else(|| {
            first_catalog_chapter
                .as_ref()
                .and_then(|(cid, _)| cid.clone())
        });

    let chapter_title = if page.id == "chapter" {
        extracted_fields
            .get("chapterTitle")
            .and_then(ExtractedValue::as_joined_non_empty)
            .or_else(|| extracted_title.clone())
    } else {
        extracted_fields
            .get("chapterTitle")
            .and_then(ExtractedValue::as_joined_non_empty)
            .or_else(|| {
                first_catalog_chapter
                    .as_ref()
                    .and_then(|(_, ctitle)| ctitle.clone())
            })
    };

    let (paragraph_index, char_offset, first_line_snippet) = if page.id == "chapter"
        && restricted_message.is_none()
    {
        extract_static_first_paragraph_snippet(&document)
    } else {
        (None, None, None)
    };

    let position = SourcePosition {
        chapter_id,
        chapter_title,
        url: Some(page_url.to_string()),
        paragraph_index,
        char_offset,
        first_line_snippet,
        kindle_location: None,
        epub_cfi: None,
        page_number: None,
        page_ratio: None,
        content_hash: None,
        precision: PositionPrecision::ChapterOnly,
        direction: detect_static_direction(&document),
        spread_mode: SpreadMode::Single,
        updated_at: now,
    };

    Ok(ProbeResult {
        url: page_url.to_string(),
        page_title,
        matched_page_id: Some(page.id.clone()),
        restricted_message,
        identity_key,
        work_id_from_site,
        title: extracted_title,
        author,
        position,
    })
}

fn evaluate_kindle_cloud_reader(
    profile_id: &str,
    parsed_url: &Url,
    page_url: &str,
    document: &Html,
    page_title: String,
    now: String,
) -> ProbeResult {
    let asin_re = Regex::new(r"(?i)\b(B0[A-Z0-9]{8}|[A-Z0-9]{10})\b").ok();

    let mut asin: Option<String> = parsed_url
        .query_pairs()
        .find(|(k, _)| k.eq_ignore_ascii_case("asin"))
        .map(|(_, v)| v.trim().to_ascii_uppercase())
        .filter(|v| v.len() == 10 && v.chars().all(|c| c.is_ascii_alphanumeric()));

    if asin.is_none() {
        for seg in parsed_url.path_segments().into_iter().flatten() {
            let trimmed = seg.trim();
            if trimmed.len() == 10 && trimmed.chars().all(|c| c.is_ascii_alphanumeric()) {
                asin = Some(trimmed.to_ascii_uppercase());
                break;
            }
        }
    }

    if asin.is_none() {
        if let Ok(sel) = Selector::parse("[data-asin]") {
            for el in document.select(&sel) {
                if let Some(attr) = el.value().attr("data-asin") {
                    let candidate = attr.trim().to_ascii_uppercase();
                    if candidate.len() == 10 && candidate.chars().all(|c| c.is_ascii_alphanumeric())
                    {
                        asin = Some(candidate);
                        break;
                    }
                }
            }
        }
    }

    if asin.is_none() {
        if let Some(re) = &asin_re {
            if let Some(m) = re.find(parsed_url.as_str()) {
                let candidate = m.as_str().to_ascii_uppercase();
                if candidate.starts_with("B0") {
                    asin = Some(candidate);
                }
            }
        }
    }

    let title = select_first_text(
        document,
        "#kindleReader_bookTitle, [data-testid='book-title'], .kr-book-title, .book-title, header h1",
    )
    .or_else(|| {
        let t = page_title.trim();
        if !t.is_empty() && !t.eq_ignore_ascii_case("Kindle Cloud Reader") {
            Some(
                t.trim_end_matches("- Kindle Cloud Reader")
                    .trim_end_matches("| Kindle Cloud Reader")
                    .trim()
                    .to_string(),
            )
        } else {
            None
        }
    });

    let author = select_first_text(
        document,
        "#kindleReader_bookAuthor, [data-testid='book-author'], .kr-book-author, .book-author",
    );

    let full_text = document.root_element().text().collect::<Vec<_>>().join(" ");
    let kindle_location = extract_kindle_location_from_text(&full_text);

    let spread_mode = detect_kindle_spread_from_html(document);
    let direction = detect_static_direction(document);

    let identity_key = asin.as_ref().map(|a| {
        if profile_id == "kindle-jp" {
            format!("kindle-jp:{a}")
        } else {
            format!("site:{profile_id}:{a}")
        }
    });

    let precision = if kindle_location.is_some() {
        PositionPrecision::KindleLocation
    } else {
        PositionPrecision::ChapterOnly
    };

    ProbeResult {
        url: page_url.to_string(),
        page_title,
        matched_page_id: Some("reader".to_string()),
        restricted_message: None,
        identity_key,
        work_id_from_site: asin,
        title,
        author,
        position: SourcePosition {
            chapter_id: None,
            chapter_title: select_first_text(
                document,
                "#kindleReader_chapterTitle, .kr-chapter-title, .chapter-title",
            ),
            url: Some(page_url.to_string()),
            paragraph_index: None,
            char_offset: None,
            first_line_snippet: None,
            kindle_location: kindle_location,
            epub_cfi: None,
            page_number: None,
            page_ratio: None,
            content_hash: None,
            precision,
            direction,
            spread_mode,
            updated_at: now,
        },
    }
}

pub(crate) fn extract_kindle_location_from_text(text: &str) -> Option<String> {
    let loc_patterns = [
        r"(?i)\bLocation\s+(\d+)",
        r"(?i)\bLoc\.?\s+(\d+)",
        r"位置\s*No\.?\s*(\d+)",
        r"位置\s*(\d+)",
    ];
    for pat in loc_patterns {
        if let Ok(re) = Regex::new(pat) {
            if let Some(caps) = re.captures(text) {
                if let Some(m) = caps.get(1) {
                    return Some(m.as_str().to_string());
                }
            }
        }
    }

    if let Ok(pct_re) = Regex::new(r"\b(\d{1,3})%") {
        if let Some(caps) = pct_re.captures(text) {
            if let Some(m) = caps.get(1) {
                return Some(format!("{}%", m.as_str()));
            }
        }
    }
    None
}

fn detect_kindle_spread_from_html(document: &Html) -> SpreadMode {
    if let Ok(sel) = Selector::parse("[data-spread]") {
        for el in document.select(&sel) {
            match el.value().attr("data-spread") {
                Some("paired") | Some("two-page") | Some("2") => return SpreadMode::Paired,
                Some("single") | Some("one-page") | Some("1") => return SpreadMode::Single,
                _ => {}
            }
        }
    }

    if let Ok(sel) = Selector::parse(".kr-column, .kindleReader_page, .page-column") {
        let count = document.select(&sel).count();
        if count >= 2 {
            return SpreadMode::Paired;
        } else if count == 1 {
            return SpreadMode::Single;
        }
    }

    SpreadMode::Unknown
}

fn detect_static_direction(document: &Html) -> ReadingDirection {
    if let Ok(sel) = Selector::parse("#acontent, article, main, body, html") {
        for el in document.select(&sel) {
            if let Some(style) = el.value().attr("style") {
                let lower = style.to_ascii_lowercase();
                if lower.contains("vertical-rl") {
                    return ReadingDirection::VerticalRl;
                }
                if lower.contains("horizontal-tb") {
                    return ReadingDirection::HorizontalTb;
                }
            }
        }
    }
    ReadingDirection::VerticalRl
}

fn extract_static_first_paragraph_snippet(document: &Html) -> (Option<u32>, Option<u32>, Option<String>) {
    if let Ok(sel) = Selector::parse("#acontent p, .chapter-content p, article p") {
        for (idx, el) in document.select(&sel).enumerate() {
            let raw = el.text().collect::<Vec<_>>().join("");
            let normalized = raw.split_whitespace().collect::<Vec<_>>().join(" ");
            if !normalized.is_empty() {
                let snippet: String = normalized.chars().take(24).collect();
                return (Some(idx as u32), Some(0), Some(snippet));
            }
        }
    }
    (None, None, None)
}

fn select_first_text(document: &Html, selector_str: &str) -> Option<String> {
    let sel = Selector::parse(selector_str).ok()?;
    for el in document.select(&sel) {
        let text = el.text().collect::<Vec<_>>().join("");
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

fn extract_document_title(document: &Html) -> String {
    select_first_text(document, "title").unwrap_or_default()
}

fn describe_field_rule(rule: &FieldRule) -> String {
    match rule.method.as_str() {
        "css" => format!("selector={:?}", rule.selector),
        "url" => format!("pattern={:?}", rule.pattern),
        "template" => format!("template={:?}", rule.value),
        other => format!("method={other}"),
    }
}

fn evaluate_field(
    rule: &FieldRule,
    page_url: &str,
    parsed_url: &Url,
    document: &Html,
    template_vars: &HashMap<String, String>,
) -> Result<Option<ExtractedValue>, CoreError> {
    match rule.method.as_str() {
        "url" => {
            let pat = rule.pattern.as_deref().unwrap_or_default();
            let re = Regex::new(pat).map_err(|source| CoreError::InvalidRegex {
                pattern: pat.to_string(),
                source,
            })?;
            let Some(caps) = re
                .captures(page_url)
                .or_else(|| re.captures(parsed_url.path()))
            else {
                return Ok(None);
            };
            let raw = if let Some(cap_name) = &rule.capture {
                caps.name(cap_name).map(|m| m.as_str().to_string())
            } else {
                caps.get(1)
                    .or_else(|| caps.get(0))
                    .map(|m| m.as_str().to_string())
            };
            let Some(raw_val) = raw else {
                return Ok(None);
            };
            Ok(Some(apply_transforms(
                vec![raw_val],
                &rule.transforms,
                parsed_url,
                rule.many,
            )?))
        }
        "css" => {
            let sel_str = rule.selector.as_deref().unwrap_or_default();
            let sel = parse_css_selector(sel_str)?;
            let mut values = Vec::new();
            for el in document.select(&sel) {
                if let Some(v) = extract_from_element(el, rule.attribute.as_deref()) {
                    values.push(v);
                    if !rule.many {
                        break;
                    }
                }
            }
            if values.is_empty() {
                return Ok(None);
            }
            Ok(Some(apply_transforms(
                values,
                &rule.transforms,
                parsed_url,
                rule.many,
            )?))
        }
        "template" => {
            let tpl = rule.value.as_deref().unwrap_or_default();
            let mut missing_placeholder = false;
            let placeholder_re = Regex::new(r"\{([a-zA-Z0-9_]+)\}").expect("valid placeholder regex");
            let rendered = placeholder_re
                .replace_all(tpl, |caps: &regex::Captures<'_>| {
                    let key = &caps[1];
                    match template_vars.get(key) {
                        Some(v) if !v.is_empty() => v.clone(),
                        _ => {
                            missing_placeholder = true;
                            String::new()
                        }
                    }
                })
                .into_owned();

            if missing_placeholder || rendered.trim().is_empty() {
                return Ok(None);
            }
            Ok(Some(apply_transforms(
                vec![rendered],
                &rule.transforms,
                parsed_url,
                rule.many,
            )?))
        }
        other => Err(CoreError::InvalidProfile(format!(
            "unsupported field extraction method '{other}'"
        ))),
    }
}

fn extract_from_element(el: ElementRef<'_>, attribute: Option<&str>) -> Option<String> {
    match attribute {
        Some(attr) => el.value().attr(attr).map(ToOwned::to_owned),
        None => Some(el.text().collect::<Vec<_>>().join("")),
    }
}

fn apply_transforms(
    initial: Vec<String>,
    transforms: &[TransformRule],
    base_url: &Url,
    many: bool,
) -> Result<ExtractedValue, CoreError> {
    let mut items = initial;
    let mut became_many = many;

    for tr in transforms {
        match tr.transform.as_str() {
            "trim" => {
                items = items.into_iter().map(|s| s.trim().to_string()).collect();
            }
            "split" => {
                became_many = true;
                let sep = tr.separator.as_deref().unwrap_or(",");
                items = items
                    .into_iter()
                    .flat_map(|s| {
                        s.split(sep)
                            .map(|part| part.trim().to_string())
                            .filter(|part| !part.is_empty())
                            .collect::<Vec<_>>()
                    })
                    .collect();
            }
            "replace" => {
                let pat = tr.pattern.as_deref().unwrap_or_default();
                let re = Regex::new(pat).map_err(|source| CoreError::InvalidRegex {
                    pattern: pat.to_string(),
                    source,
                })?;
                let replacement = tr.value.as_deref().unwrap_or_default();
                items = items
                    .into_iter()
                    .map(|s| re.replace_all(&s, replacement).into_owned())
                    .collect();
            }
            "resolveUrl" => {
                items = items
                    .into_iter()
                    .map(|s| {
                        let trimmed = s.trim();
                        base_url
                            .join(trimmed)
                            .map(|u| u.to_string())
                            .unwrap_or_else(|_| trimmed.to_string())
                    })
                    .collect();
            }
            _ => {}
        }
    }

    if became_many {
        Ok(ExtractedValue::Many(items))
    } else {
        Ok(ExtractedValue::Single(
            items.into_iter().next().unwrap_or_default(),
        ))
    }
}

fn extract_first_nested_chapter(
    document: &Html,
    base_url: &Url,
    records: &[RecordRule],
) -> Result<Option<(Option<String>, Option<String>)>, CoreError> {
    for rec in records {
        let sel = parse_css_selector(&rec.selector)?;
        for el in document.select(&sel) {
            if let Some(found) = extract_chapter_from_element(el, base_url, rec)? {
                return Ok(Some(found));
            }
        }
    }
    Ok(None)
}

fn extract_chapter_from_element(
    scope_el: ElementRef<'_>,
    base_url: &Url,
    rec: &RecordRule,
) -> Result<Option<(Option<String>, Option<String>)>, CoreError> {
    if rec.name == "chapters" {
        let mut cid = None;
        let mut ctitle = None;
        for (field_name, rule) in &rec.fields {
            if rule.method != "css" {
                continue;
            }
            let raw_sel = rule.selector.as_deref().unwrap_or_default();
            let normalized = normalize_scope_selector(raw_sel);
            let raw_val = if normalized.is_empty() {
                extract_from_element(scope_el, rule.attribute.as_deref())
            } else {
                let sub_sel = parse_css_selector(&normalized)?;
                scope_el
                    .select(&sub_sel)
                    .next()
                    .and_then(|child| extract_from_element(child, rule.attribute.as_deref()))
            };

            if let Some(v) = raw_val {
                let transformed = apply_transforms(vec![v], &rule.transforms, base_url, rule.many)?;
                if field_name == "id" {
                    cid = transformed.as_joined_non_empty();
                } else if field_name == "title" {
                    ctitle = transformed.as_joined_non_empty();
                }
            }
        }
        if cid.is_some() || ctitle.is_some() {
            return Ok(Some((cid, ctitle)));
        }
    }

    for child_rec in &rec.records {
        let sub_sel = parse_css_selector(&normalize_scope_selector(&child_rec.selector))?;
        for child_el in scope_el.select(&sub_sel) {
            if let Some(found) = extract_chapter_from_element(child_el, base_url, child_rec)? {
                return Ok(Some(found));
            }
        }
    }

    Ok(None)
}
