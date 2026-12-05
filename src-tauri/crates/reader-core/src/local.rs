use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::Path;
use std::sync::OnceLock;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use chardetng::EncodingDetector;
use encoding_rs::{UTF_16BE, UTF_16LE};
use lopdf::{Document as PdfDocument, Object as PdfObject};
use regex::Regex;
use roxmltree::Document as XmlDocument;
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::error::CoreError;
use crate::types::{
    EpubChapterPayload, EpubManifestPayload, EpubSpineItem, EpubTocItem, IdentifierQuality,
    LocalFileInspection, LocalFormat, ReadingDirection, TxtDocumentPayload, TxtParagraph,
    TxtSectionPayload,
};

pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

pub fn normalize_language_tag(raw: &str) -> Option<String> {
    let tag = raw.trim().replace('_', "-");
    if tag.is_empty() {
        return None;
    }
    let lower = tag.to_ascii_lowercase();
    let normalized = match lower.as_str() {
        "ja" | "ja-jp" => "ja".to_string(),
        "zh-tw" | "zh-hk" | "zh-hant" => "zh-Hant".to_string(),
        "zh-cn" | "zh-sg" | "zh-hans" => "zh-Hans".to_string(),
        _ if lower.starts_with("en") => "en".to_string(),
        _ if lower.starts_with("ko") => "ko".to_string(),
        _ => lower,
    };
    Some(normalized)
}

pub fn detect_language_from_text(text: &str) -> Option<String> {
    let mut kana = 0usize;
    let mut hangul = 0usize;
    let mut cjk = 0usize;
    let mut latin = 0usize;
    let mut traditional = 0usize;
    let mut simplified = 0usize;
    const TRADITIONAL: &str = "體國學習書門車馬魚鳥龍風雲電話語讀寫見來時會開關東萬與為後發進長點數實對這個們說經過還種產業裡來處無應問聽覺線網臺灣";
    const SIMPLIFIED: &str = "体国学书门车马鱼鸟龙风云电话语读写见来时会开关东万与为后发进长点数实对这个们说经过还种产业里处无应问听觉线网台湾";
    for character in text.chars() {
        let code = character as u32;
        if (0x3040..=0x30ff).contains(&code) {
            kana += 1;
        } else if (0xac00..=0xd7af).contains(&code) {
            hangul += 1;
        } else if (0x3400..=0x9fff).contains(&code) {
            cjk += 1;
            traditional += usize::from(TRADITIONAL.contains(character));
            simplified += usize::from(SIMPLIFIED.contains(character));
        } else if character.is_ascii_alphabetic() || (0x0041..=0x024f).contains(&code) {
            latin += 1;
        }
    }
    let cjk_kana = cjk + kana;
    if cjk_kana > 0 && (kana as f64 / cjk_kana as f64) >= 0.08 {
        Some("ja".to_string())
    } else if hangul > 0 && (hangul as f64 / (hangul + cjk) as f64) >= 0.15 {
        Some("ko".to_string())
    } else if cjk > 0 {
        Some(if traditional > simplified { "zh-Hant" } else { "zh-Hans" }.to_string())
    } else if latin > 0 {
        Some("en".to_string())
    } else {
        None
    }
}

pub fn extract_series_and_volume(
    title: &str,
    opf_series: Option<&str>,
    opf_vol: Option<&str>,
) -> (Option<String>, Option<String>) {
    if let Some(series) = opf_series.map(str::trim).filter(|value| !value.is_empty()) {
        return (
            Some(series.to_string()),
            opf_vol.map(str::trim).filter(|value| !value.is_empty()).map(ToOwned::to_owned),
        );
    }
    let normalized: String = title
        .chars()
        .map(|character| match character {
            '０'..='９' => char::from_u32(character as u32 - '０' as u32 + '0' as u32).unwrap(),
            _ => character,
        })
        .collect();
    let patterns = [
        r"(?i)\s*第\s*(\d+(?:\.\d+)?)[卷冊集話部]\s*$",
        r"(?i)\s*vol\.?\s*(\d+(?:\.\d+)?)\s*$",
        r"\s*[（(](\d+(?:\.\d+)?)[）)]\s*$",
        r"\s*(\d+(?:\.\d+)?)\s*$",
    ];
    for pattern in patterns {
        if let Ok(regex) = Regex::new(pattern) {
            if let Some(captures) = regex.captures(&normalized) {
                let volume = captures.get(1).map(|capture| capture.as_str().to_string());
                let mut series = normalized[..captures.get(0).unwrap().start()].trim().to_string();
                if let Ok(imprint) = Regex::new(r"[（(][^）)]*文庫[^）)]*[）)]\s*$") {
                    series = imprint.replace(&series, "").trim().to_string();
                }
                return ((!series.is_empty()).then_some(series), volume);
            }
        }
    }
    (None, None)
}

fn parse_xml_with_dtd(text: &str) -> Result<XmlDocument<'_>, roxmltree::Error> {
    XmlDocument::parse_with_options(
        text,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            ..Default::default()
        },
    )
}

fn compiled_regex(slot: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    slot.get_or_init(|| Regex::new(pattern).expect("static regex pattern must be valid"))
}

fn re_head_tag() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    compiled_regex(&RE, r"(?is)<head\b[^>]*>.*?</head>")
}

fn re_image_element() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    compiled_regex(&RE, r"(?is)<(?:img|image)\b")
}

fn re_generic_section_title() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    compiled_regex(&RE, r"^第 \d+ 節$")
}

fn re_html_title() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    compiled_regex(&RE, r"(?is)<title[^>]*>(.*?)</title>")
}

fn re_html_body() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    compiled_regex(&RE, r"(?is)<body[^>]*>(.*)</body>")
}

fn re_chapter_image_src() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    compiled_regex(
        &RE,
        r#"(?is)(<(?:img|image)\b[^>]*?\b(?:src|href|xlink:href)\s*=\s*)(["'])([^"']+)["']"#,
    )
}

fn re_strip_html_tags() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    compiled_regex(&RE, r"(?s)<[^>]+>")
}

fn sanitize_regexes() -> &'static [Regex] {
    static RES: OnceLock<Vec<Regex>> = OnceLock::new();
    RES.get_or_init(|| {
        let mut list = Vec::with_capacity(11);
        for tag in ["script", "iframe", "object", "embed"] {
            list.push(Regex::new(&format!(r"(?is)<{tag}\b[^>]*>.*?</{tag}>")).unwrap());
            list.push(Regex::new(&format!(r"(?is)<{tag}\b[^>]*?/?>")).unwrap());
        }
        list.push(Regex::new(r"(?is)<link\b[^>]*?/?>").unwrap());
        list.push(Regex::new(r#"(?is)\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#).unwrap());
        list
    })
}

fn re_style_tag() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    compiled_regex(&RE, r"(?is)<style\b[^>]*>.*?</style>")
}

fn re_javascript_uri() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    compiled_regex(&RE, r#"(?is)(href|src)\s*=\s*(["'])\s*javascript:[^"']*["']"#)
}

fn count_html_text_chars(html: &str) -> usize {
    let without_head = re_head_tag().replace_all(html, "");
    strip_html_tags(&without_head)
        .chars()
        .filter(|character| !character.is_whitespace())
        .count()
}

fn count_image_elements(html: &str) -> usize {
    re_image_element().find_iter(html).count()
}

fn detect_epub_language(archive: &mut ZipArchive<File>, opf: &ParsedOpf) -> Option<String> {
    for idref in &opf.spine_idrefs {
        let Some(entry) = opf.manifest.iter().find(|entry| &entry.id == idref) else {
            continue;
        };
        let path = join_zip_path(&opf.opf_dir, &entry.href);
        let Ok(html) = read_zip_string(archive, &path) else {
            continue;
        };
        let body = extract_html_body(&html);
        if !body.trim().is_empty() {
            if let Some(language) = detect_language_from_text(&body) {
                return Some(language);
            }
        }
    }
    None
}

fn extract_epub_cover_from_archive(
    archive: &mut ZipArchive<File>,
    opf: &ParsedOpf,
) -> Option<(Vec<u8>, String)> {
    let cover = opf
        .manifest
        .iter()
        .find(|entry| entry.properties.split_whitespace().any(|p| p == "cover-image"))
        .or_else(|| opf.cover_meta_id.as_deref().and_then(|id| opf.manifest.iter().find(|item| item.id == id)))
        .or_else(|| opf.manifest.iter().find(|item| {
            item.media_type.starts_with("image/")
                && (item.id.to_ascii_lowercase().contains("cover")
                    || item.href.to_ascii_lowercase().contains("cover"))
        }))?;
    let path = join_zip_path(&opf.opf_dir, &cover.href);
    let bytes = read_zip_bytes(archive, &path).ok()?;
    Some((bytes, cover.media_type.clone()))
}

pub fn extract_epub_cover(path: &Path) -> Option<(Vec<u8>, String)> {
    let file = File::open(path).ok()?;
    let mut archive = ZipArchive::new(file).ok()?;
    let opf = load_and_parse_opf(&mut archive).ok()?;
    extract_epub_cover_from_archive(&mut archive, &opf)
}

pub fn sha256_file(path: &Path) -> Result<(String, u64), CoreError> {
    let file = File::open(path)?;
    let size = file.metadata()?.len();
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let hex = format!("{:x}", hasher.finalize());
    Ok((hex, size))
}

pub fn detect_format_from_path(path: &Path) -> Result<LocalFormat, CoreError> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "epub" => Ok(LocalFormat::Epub),
        "pdf" => Ok(LocalFormat::Pdf),
        "txt" => Ok(LocalFormat::Txt),
        other => Err(CoreError::UnsupportedFormat {
            path: path.to_string_lossy().into_owned(),
            detail: if other.is_empty() {
                "缺少副檔名（僅支援 .epub / .pdf / .txt）".to_string()
            } else {
                format!("不支援 .{other} 格式（僅支援 .epub / .pdf / .txt）")
            },
        }),
    }
}

pub fn validate_isbn(raw: &str) -> Option<String> {
    let lower = raw.trim().to_ascii_lowercase();
    let stripped = lower
        .strip_prefix("urn:isbn:")
        .or_else(|| lower.strip_prefix("isbn:"))
        .unwrap_or(&lower);
    let clean: String = stripped
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == 'x')
        .collect();

    if clean.len() == 13 && (clean.starts_with("978") || clean.starts_with("979")) {
        if !clean.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let sum: u32 = clean
            .bytes()
            .enumerate()
            .map(|(i, b)| {
                let d = (b - b'0') as u32;
                if i % 2 == 0 { d } else { d * 3 }
            })
            .sum();
        if sum % 10 == 0 {
            return Some(clean);
        }
    } else if clean.len() == 10 {
        let bytes = clean.as_bytes();
        if !bytes[..9].iter().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let last = match bytes[9] {
            b'0'..=b'9' => (bytes[9] - b'0') as u32,
            b'x' => 10,
            _ => return None,
        };
        let sum: u32 = bytes[..9]
            .iter()
            .enumerate()
            .map(|(i, b)| ((b - b'0') as u32) * (10 - i as u32))
            .sum::<u32>()
            + last;
        if sum % 11 == 0 {
            return Some(clean.to_ascii_uppercase());
        }
    }
    None
}

pub fn inspect_local_file(path: &Path) -> Result<LocalFileInspection, CoreError> {
    match detect_format_from_path(path)? {
        LocalFormat::Epub => inspect_epub(path),
        LocalFormat::Pdf => inspect_pdf(path),
        LocalFormat::Txt => inspect_txt(path),
    }
}

// -------------------------------------------------------------------------------------------------
// EPUB Parser & Chapter Sanitizer
// -------------------------------------------------------------------------------------------------

struct ManifestEntry {
    id: String,
    href: String,
    media_type: String,
    properties: String,
}

struct ParsedOpf {
    opf_dir: String,
    title: Option<String>,
    author: Option<String>,
    language: Option<String>,
    series: Option<String>,
    volume: Option<String>,
    spine_spreads: Vec<Option<String>>,
    cover_meta_id: Option<String>,
    raw_identifiers: Vec<String>,
    identity_key: Option<String>,
    identifier_quality: IdentifierQuality,
    spine_direction: Option<ReadingDirection>,
    manifest: Vec<ManifestEntry>,
    spine_idrefs: Vec<String>,
    ncx_id: Option<String>,
}

pub fn inspect_epub(path: &Path) -> Result<LocalFileInspection, CoreError> {
    let (file_hash, file_size) = sha256_file(path)?;
    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file).map_err(|e| CoreError::LocalParse {
        format: "epub",
        detail: e.to_string(),
    })?;

    let opf = load_and_parse_opf(&mut archive)?;

    let mut detected_direction = opf.spine_direction;
    if detected_direction.is_none() {
        detected_direction = detect_epub_css_direction(&mut archive, &opf);
    }

    let raw_language = opf.language.as_deref().and_then(normalize_language_tag);
    let language = if raw_language.as_deref().is_none_or(|tag| tag == "zh") {
        detect_epub_language(&mut archive, &opf)
    } else {
        raw_language
    };
    let (series_name, volume_number) = extract_series_and_volume(
        opf.title.as_deref().unwrap_or(""),
        opf.series.as_deref(),
        opf.volume.as_deref(),
    );
    let cover_data_url = extract_epub_cover_from_archive(&mut archive, &opf)
        .filter(|(bytes, _)| bytes.len() <= 2 * 1024 * 1024)
        .map(|(bytes, mime)| format!("data:{mime};base64,{}", BASE64_STANDARD.encode(bytes)));
    let metadata_incomplete = opf.title.is_none() || opf.identity_key.is_none();
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("book.epub")
        .to_string();

    Ok(LocalFileInspection {
        format: LocalFormat::Epub,
        provider_id: LocalFormat::Epub.provider_id().to_string(),
        file_path: path.to_string_lossy().into_owned(),
        file_name,
        file_hash,
        file_size,
        title: opf.title,
        author: opf.author,
        language,
        edition_label: None,
        identity_key: opf.identity_key,
        identifier_quality: opf.identifier_quality,
        raw_identifiers: opf.raw_identifiers,
        detected_direction,
        metadata_incomplete,
        encoding: Some("UTF-8".to_string()),
        page_count: None,
        chapter_count: Some(opf.spine_idrefs.len() as u32),
        total_chars: None,
        series_name,
        volume_number,
        cover_data_url,
    })
}

pub fn load_epub_manifest(path: &Path) -> Result<EpubManifestPayload, CoreError> {
    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file).map_err(|e| CoreError::LocalParse {
        format: "epub",
        detail: e.to_string(),
    })?;

    let opf = load_and_parse_opf(&mut archive)?;
    let mut detected_direction = opf.spine_direction;
    if detected_direction.is_none() {
        detected_direction = detect_epub_css_direction(&mut archive, &opf);
    }

    let by_id: HashMap<&str, &ManifestEntry> = opf
        .manifest
        .iter()
        .map(|m| (m.id.as_str(), m))
        .collect();

    let mut spine = Vec::new();
    let mut href_to_spine: HashMap<String, usize> = HashMap::new();
    for (idx, idref) in opf.spine_idrefs.iter().enumerate() {
        if let Some(entry) = by_id.get(idref.as_str()) {
            let full_href = join_zip_path(&opf.opf_dir, &entry.href);
            href_to_spine.insert(strip_fragment(&full_href).to_string(), idx);
            let (char_count, is_image_only) = read_zip_string(&mut archive, &full_href)
                .map(|html| {
                    let body = extract_html_body(&html);
                    let count = count_html_text_chars(&body);
                    (count, count < 20 && count_image_elements(&body) == 1)
                })
                .unwrap_or((0, false));
            spine.push(EpubSpineItem {
                index: idx,
                idref: idref.clone(),
                href: full_href,
                char_count,
                is_image_only,
                spread_property: opf.spine_spreads.get(idx).cloned().flatten(),
                title: format!("第 {} 節", idx + 1),
            });
        }
    }

    let mut toc = Vec::new();
    if let Some(nav_entry) = opf.manifest.iter().find(|m| {
        m.properties
            .split_whitespace()
            .any(|p| p == "nav")
    }) {
        let nav_path = join_zip_path(&opf.opf_dir, &nav_entry.href);
        if let Ok(nav_xml) = read_zip_string(&mut archive, &nav_path) {
            let nav_dir = parent_zip_dir(&nav_path);
            toc = parse_epub3_nav(&nav_xml, &nav_dir, &href_to_spine);
        }
    }

    if toc.is_empty() {
        let ncx_entry = opf
            .ncx_id
            .as_deref()
            .and_then(|id| by_id.get(id).copied())
            .or_else(|| {
                opf.manifest
                    .iter()
                    .find(|m| m.media_type == "application/x-dtbncx+xml")
            });
        if let Some(ncx) = ncx_entry {
            let ncx_path = join_zip_path(&opf.opf_dir, &ncx.href);
            if let Ok(ncx_xml) = read_zip_string(&mut archive, &ncx_path) {
                let ncx_dir = parent_zip_dir(&ncx_path);
                toc = parse_ncx(&ncx_xml, &ncx_dir, &href_to_spine);
            }
        }
    }

    let mut titled_spines = HashSet::new();
    for item in &toc {
        if let Some(s_idx) = item.spine_index {
            if let Some(sp) = spine.get_mut(s_idx) {
                if !item.title.trim().is_empty() && titled_spines.insert(s_idx) {
                    sp.title = item.title.clone();
                }
            }
        }
    }

    let total_chars = spine.iter().map(|item| item.char_count).sum();
    Ok(EpubManifestPayload {
        title: opf.title.unwrap_or_else(|| {
            path.file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("未命名 EPUB")
                .to_string()
        }),
        author: opf.author.unwrap_or_default(),
        detected_direction,
        total_chars,
        spine,
        toc,
    })
}

pub fn load_epub_chapter(path: &Path, spine_index: usize) -> Result<EpubChapterPayload, CoreError> {
    let manifest_payload = load_epub_manifest(path)?;
    load_epub_chapter_with_manifest(path, &manifest_payload, spine_index, None)
}

pub fn load_epub_chapter_with_manifest(
    path: &Path,
    manifest_payload: &EpubManifestPayload,
    spine_index: usize,
    image_url_prefix: Option<&str>,
) -> Result<EpubChapterPayload, CoreError> {
    let spine_item = manifest_payload.spine.get(spine_index).ok_or_else(|| {
        CoreError::NotFound(format!("EPUB spine index {spine_index}"))
    })?;

    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file).map_err(|e| CoreError::LocalParse {
        format: "epub",
        detail: e.to_string(),
    })?;

    let raw_xhtml = read_zip_string(&mut archive, &spine_item.href)?;
    let chapter_dir = parent_zip_dir(&spine_item.href);
    let chapter_dir_dir = detect_writing_mode_in_text(&raw_xhtml).or(manifest_payload.detected_direction);

    let title = if re_generic_section_title().is_match(&spine_item.title) {
        extract_html_title(&raw_xhtml)
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| spine_item.title.clone())
    } else {
        spine_item.title.clone()
    };

    // Sanitize and count plain text BEFORE rewriting/inlining images so regexes never scan megabytes of Base64.
    let body_html = extract_html_body(&raw_xhtml);
    let sanitized = sanitize_chapter_html(&body_html);
    let plain_text_len = strip_html_tags(&sanitized)
        .chars()
        .filter(|c| !c.is_whitespace())
        .count();
    let final_html = match image_url_prefix {
        Some(prefix) => rewrite_chapter_image_urls(&chapter_dir, &sanitized, prefix),
        None => inline_chapter_images(&mut archive, &chapter_dir, &sanitized),
    };

    Ok(EpubChapterPayload {
        spine_index,
        href: spine_item.href.clone(),
        title,
        html: final_html,
        detected_direction: chapter_dir_dir,
        plain_text_len,
        is_image_only: spine_item.is_image_only,
        spread_property: spine_item.spread_property.clone(),
        char_count: spine_item.char_count,
    })
}

const MAX_EPUB_IMAGE_ASSET_BYTES: usize = 32 * 1024 * 1024;

pub fn read_epub_image_asset(path: &Path, entry_path: &str) -> Result<(Vec<u8>, &'static str), CoreError> {
    let decoded = percent_decode(entry_path);
    let normalized = normalize_zip_path_literal(&decoded);
    if normalized.is_empty() {
        return Err(CoreError::NotFound("EPUB asset path is empty".to_string()));
    }
    let Some(mime) = allowed_image_mime(&normalized) else {
        return Err(CoreError::UnsupportedFormat {
            path: normalized,
            detail: "只允許讀取 EPUB 圖片資源".to_string(),
        });
    };
    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file).map_err(|e| CoreError::LocalParse {
        format: "epub",
        detail: e.to_string(),
    })?;
    let bytes = read_zip_bytes_bounded(&mut archive, &normalized, MAX_EPUB_IMAGE_ASSET_BYTES)?;
    Ok((bytes, mime))
}

fn load_and_parse_opf(archive: &mut ZipArchive<File>) -> Result<ParsedOpf, CoreError> {
    let container_xml = read_zip_string(archive, "META-INF/container.xml")?;
    let container_doc = parse_xml_with_dtd(&container_xml).map_err(|e| CoreError::LocalParse {
        format: "epub",
        detail: format!("container.xml 解析失敗：{e}"),
    })?;
    let opf_path = container_doc
        .descendants()
        .find(|n| n.has_tag_name("rootfile"))
        .and_then(|n| n.attribute("full-path"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CoreError::LocalParse {
            format: "epub",
            detail: "container.xml 缺少 rootfile full-path".to_string(),
        })?
        .to_string();

    let opf_xml = read_zip_string(archive, &opf_path)?;
    let opf_doc = parse_xml_with_dtd(&opf_xml).map_err(|e| CoreError::LocalParse {
        format: "epub",
        detail: format!("OPF 解析失敗：{e}"),
    })?;

    let opf_dir = parent_zip_dir(&opf_path);
    let package_node = opf_doc.root_element();
    let unique_id_attr = package_node.attribute("unique-identifier").unwrap_or("");

    let mut title: Option<String> = None;
    let mut creators: Vec<String> = Vec::new();
    let mut language: Option<String> = None;
    let mut series: Option<String> = None;
    let mut volume: Option<String> = None;
    let mut cover_meta_id: Option<String> = None;
    let mut raw_identifiers: Vec<String> = Vec::new();
    let mut unique_id_value: Option<String> = None;
    let mut first_isbn: Option<String> = None;

    if let Some(metadata) = opf_doc.descendants().find(|n| n.has_tag_name("metadata")) {
        for child in metadata.descendants().filter(|n| n.is_element()) {
            let tag = child.tag_name().name();
            let text = child.text().map(str::trim).unwrap_or("");
            if text.is_empty() && tag != "meta" {
                continue;
            }
            match tag {
                "title" if title.is_none() => {
                    title = Some(text.to_string());
                }
                "creator" => {
                    creators.push(text.to_string());
                }
                "language" if language.is_none() => {
                    language = Some(text.to_string());
                }
                "identifier" => {
                    raw_identifiers.push(text.to_string());
                    if first_isbn.is_none() {
                        first_isbn = validate_isbn(text);
                    }
                    if !unique_id_attr.is_empty() && child.attribute("id") == Some(unique_id_attr) {
                        unique_id_value = Some(text.to_string());
                    }
                }
                "meta" => match child.attribute("property") {
                    Some("belongs-to-collection") => {
                        series = child.text().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned);
                    }
                    Some("group-position") => {
                        volume = child.text().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned);
                    }
                    _ => match child.attribute("name") {
                        Some("calibre:series") => {
                            series = child.attribute("content").map(ToOwned::to_owned);
                        }
                        Some("calibre:series_index") => {
                            volume = child.attribute("content").map(ToOwned::to_owned);
                        }
                        Some("cover") => {
                            cover_meta_id = child.attribute("content").map(ToOwned::to_owned);
                        }
                        _ => {}
                    },
                },
                _ => {}
            }
        }
    }

    let (identity_key, identifier_quality) = if let Some(isbn) = first_isbn {
        (Some(format!("isbn:{isbn}")), IdentifierQuality::Isbn)
    } else if let Some(uid) = unique_id_value
        .as_deref()
        .and_then(normalize_publisher_id)
        .or_else(|| {
            raw_identifiers
                .iter()
                .find_map(|raw| normalize_publisher_id(raw))
        })
    {
        (Some(format!("epub-id:{uid}")), IdentifierQuality::PublisherId)
    } else {
        (None, IdentifierQuality::None)
    };

    let mut manifest = Vec::new();
    if let Some(manifest_node) = opf_doc.descendants().find(|n| n.has_tag_name("manifest")) {
        for item in manifest_node
            .children()
            .filter(|n| n.is_element() && n.has_tag_name("item"))
        {
            if let (Some(id), Some(href)) = (item.attribute("id"), item.attribute("href")) {
                manifest.push(ManifestEntry {
                    id: id.to_string(),
                    href: percent_decode(href),
                    media_type: item.attribute("media-type").unwrap_or("").to_string(),
                    properties: item.attribute("properties").unwrap_or("").to_string(),
                });
            }
        }
    }

    let mut spine_direction = None;
    let mut spine_idrefs = Vec::new();
    let mut spine_spreads = Vec::new();
    let mut ncx_id = None;
    if let Some(spine_node) = opf_doc.descendants().find(|n| n.has_tag_name("spine")) {
        if let Some(ppd) = spine_node.attribute("page-progression-direction") {
            match ppd.trim().to_ascii_lowercase().as_str() {
                "rtl" => spine_direction = Some(ReadingDirection::VerticalRl),
                "ltr" => spine_direction = Some(ReadingDirection::HorizontalTb),
                _ => {}
            }
        }
        ncx_id = spine_node.attribute("toc").map(ToOwned::to_owned);
        for itemref in spine_node
            .children()
            .filter(|n| n.is_element() && n.has_tag_name("itemref"))
        {
            if itemref.attribute("linear") == Some("no") {
                continue;
            }
            if let Some(idref) = itemref.attribute("idref") {
                spine_idrefs.push(idref.to_string());
                spine_spreads.push(itemref.attribute("properties").map(ToOwned::to_owned));
            }
        }
    }

    Ok(ParsedOpf {
        opf_dir,
        title,
        author: (!creators.is_empty()).then(|| creators.join(", ")),
        language,
        series,
        volume,
        spine_spreads,
        cover_meta_id,
        raw_identifiers,
        identity_key,
        identifier_quality,
        spine_direction,
        manifest,
        spine_idrefs,
        ncx_id,
    })
}

fn normalize_publisher_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let stripped = lower
        .strip_prefix("urn:uuid:")
        .or_else(|| lower.strip_prefix("urn:isbn:"))
        .unwrap_or(&lower)
        .trim();
    if stripped.is_empty()
        || matches!(stripped, "unknown" | "none" | "null" | "n/a" | "default" | "0")
        || stripped.chars().all(|c| c == '0' || c == '-')
    {
        return None;
    }
    Some(stripped.to_string())
}

fn detect_epub_css_direction(
    archive: &mut ZipArchive<File>,
    opf: &ParsedOpf,
) -> Option<ReadingDirection> {
    let mut scanned = 0usize;
    for entry in &opf.manifest {
        if entry.media_type == "text/css" && scanned < 4 {
            scanned += 1;
            let full = join_zip_path(&opf.opf_dir, &entry.href);
            if let Ok(css) = read_zip_string(archive, &full) {
                if let Some(dir) = detect_writing_mode_in_text(&css) {
                    return Some(dir);
                }
            }
        }
    }
    if let Some(first_id) = opf.spine_idrefs.first() {
        if let Some(entry) = opf.manifest.iter().find(|m| &m.id == first_id) {
            let full = join_zip_path(&opf.opf_dir, &entry.href);
            if let Ok(xhtml) = read_zip_string(archive, &full) {
                return detect_writing_mode_in_text(&xhtml);
            }
        }
    }
    None
}

fn detect_writing_mode_in_text(text: &str) -> Option<ReadingDirection> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("writing-mode:vertical-rl")
        || lower.contains("writing-mode: vertical-rl")
        || lower.contains("-webkit-writing-mode: vertical-rl")
        || lower.contains("-epub-writing-mode: vertical-rl")
        || lower.contains("class=\"vrtl\"")
        || lower.contains(" vrtl\"")
    {
        return Some(ReadingDirection::VerticalRl);
    }
    if lower.contains("writing-mode:horizontal-tb")
        || lower.contains("writing-mode: horizontal-tb")
    {
        return Some(ReadingDirection::HorizontalTb);
    }
    None
}

fn parse_epub3_nav(
    nav_xml: &str,
    nav_dir: &str,
    href_to_spine: &HashMap<String, usize>,
) -> Vec<EpubTocItem> {
    let Ok(doc) = parse_xml_with_dtd(nav_xml) else {
        return Vec::new();
    };
    let toc_nav = doc.descendants().find(|n| {
        n.has_tag_name("nav")
            && n.attributes().any(|a| {
                a.name().ends_with("type") && a.value().split_whitespace().any(|w| w == "toc")
            })
    });
    let Some(nav) = toc_nav else {
        return Vec::new();
    };
    let mut items = Vec::new();
    if let Some(ol) = nav.children().find(|c| c.has_tag_name("ol")) {
        collect_nav_ol(ol, 0, nav_dir, href_to_spine, &mut items);
    }
    items
}

fn collect_nav_ol(
    ol: roxmltree::Node<'_, '_>,
    level: u32,
    nav_dir: &str,
    href_to_spine: &HashMap<String, usize>,
    out: &mut Vec<EpubTocItem>,
) {
    for li in ol.children().filter(|c| c.has_tag_name("li")) {
        if let Some(a) = li.children().find(|c| c.has_tag_name("a")) {
            let label = collect_node_text(a).trim().to_string();
            let raw_href = a.attribute("href").unwrap_or("");
            let full = join_zip_path(nav_dir, &percent_decode(raw_href));
            let base = strip_fragment(&full);
            let spine_index = href_to_spine.get(base).copied();
            if !label.is_empty() {
                out.push(EpubTocItem {
                    title: label,
                    href: full,
                    spine_index,
                    level,
                });
            }
        }
        for sub_ol in li.children().filter(|c| c.has_tag_name("ol")) {
            collect_nav_ol(sub_ol, level + 1, nav_dir, href_to_spine, out);
        }
    }
}

fn parse_ncx(
    ncx_xml: &str,
    ncx_dir: &str,
    href_to_spine: &HashMap<String, usize>,
) -> Vec<EpubTocItem> {
    let Ok(doc) = parse_xml_with_dtd(ncx_xml) else {
        return Vec::new();
    };
    let Some(nav_map) = doc.descendants().find(|n| n.has_tag_name("navMap")) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    collect_ncx_points(nav_map, 0, ncx_dir, href_to_spine, &mut out);
    out
}

fn collect_ncx_points(
    parent: roxmltree::Node<'_, '_>,
    level: u32,
    ncx_dir: &str,
    href_to_spine: &HashMap<String, usize>,
    out: &mut Vec<EpubTocItem>,
) {
    for np in parent.children().filter(|c| c.has_tag_name("navPoint")) {
        let title = np
            .children()
            .find(|c| c.has_tag_name("navLabel"))
            .and_then(|nl| nl.children().find(|c| c.has_tag_name("text")))
            .map(|t| collect_node_text(t).trim().to_string())
            .unwrap_or_default();
        let src = np
            .children()
            .find(|c| c.has_tag_name("content"))
            .and_then(|c| c.attribute("src"))
            .unwrap_or("");
        let full = join_zip_path(ncx_dir, &percent_decode(src));
        let base = strip_fragment(&full);
        let spine_index = href_to_spine.get(base).copied();
        if !title.is_empty() {
            out.push(EpubTocItem {
                title,
                href: full,
                spine_index,
                level,
            });
        }
        collect_ncx_points(np, level + 1, ncx_dir, href_to_spine, out);
    }
}

fn collect_node_text(node: roxmltree::Node<'_, '_>) -> String {
    let mut buf = String::new();
    for desc in node.descendants() {
        if desc.is_text() {
            if let Some(t) = desc.text() {
                buf.push_str(t);
            }
        }
    }
    buf
}

fn read_entry_bounded(
    entry: &mut impl Read,
    max_bytes: usize,
    name: &str,
) -> Result<Vec<u8>, CoreError> {
    let mut buf = Vec::new();
    let limit = (max_bytes as u64).saturating_add(1);
    entry.take(limit).read_to_end(&mut buf)?;
    if buf.len() > max_bytes {
        return Err(CoreError::LocalParse {
            format: "epub",
            detail: format!("EPUB asset '{name}' exceeds {max_bytes} bytes limit"),
        });
    }
    Ok(buf)
}

fn read_zip_bytes_bounded(
    archive: &mut ZipArchive<File>,
    target: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, CoreError> {
    let norm = normalize_zip_path_literal(target);
    if let Ok(mut entry) = archive.by_name(&norm) {
        return read_entry_bounded(&mut entry, max_bytes, &norm);
    }
    let count = archive.len();
    for idx in 0..count {
        let name_matches = {
            let entry = archive.by_index(idx).map_err(|e| CoreError::LocalParse {
                format: "epub",
                detail: e.to_string(),
            })?;
            entry.name().eq_ignore_ascii_case(&norm)
        };
        if name_matches {
            let mut entry = archive.by_index(idx).map_err(|e| CoreError::LocalParse {
                format: "epub",
                detail: e.to_string(),
            })?;
            return read_entry_bounded(&mut entry, max_bytes, &norm);
        }
    }
    Err(CoreError::NotFound(format!("EPUB entry '{norm}'")))
}

fn normalize_zip_path_literal(path: &str) -> String {
    let normalized_slashes = path.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in normalized_slashes.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn read_zip_bytes(archive: &mut ZipArchive<File>, target: &str) -> Result<Vec<u8>, CoreError> {
    let norm = normalize_zip_path(target);
    if let Ok(mut entry) = archive.by_name(&norm) {
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf)?;
        return Ok(buf);
    }
    let decoded = percent_decode(&norm);
    if decoded != norm {
        if let Ok(mut entry) = archive.by_name(&decoded) {
            let mut buf = Vec::new();
            entry.read_to_end(&mut buf)?;
            return Ok(buf);
        }
    }
    let count = archive.len();
    for idx in 0..count {
        let name_matches = {
            let entry = archive.by_index(idx).map_err(|e| CoreError::LocalParse {
                format: "epub",
                detail: e.to_string(),
            })?;
            entry.name().eq_ignore_ascii_case(&norm)
                || entry.name().eq_ignore_ascii_case(&decoded)
        };
        if name_matches {
            let mut entry = archive.by_index(idx).map_err(|e| CoreError::LocalParse {
                format: "epub",
                detail: e.to_string(),
            })?;
            let mut buf = Vec::new();
            entry.read_to_end(&mut buf)?;
            return Ok(buf);
        }
    }
    Err(CoreError::NotFound(format!("EPUB entry '{norm}'")))
}

fn read_zip_string(archive: &mut ZipArchive<File>, target: &str) -> Result<String, CoreError> {
    let bytes = read_zip_bytes(archive, target)?;
    let s = String::from_utf8_lossy(&bytes);
    Ok(s.trim_start_matches('\u{feff}').to_string())
}

fn parent_zip_dir(path: &str) -> String {
    let norm = normalize_zip_path(path);
    match norm.rfind('/') {
        Some(idx) => norm[..idx].to_string(),
        None => String::new(),
    }
}

fn join_zip_path(base_dir: &str, rel: &str) -> String {
    let clean_rel = rel.trim();
    if base_dir.is_empty() || clean_rel.starts_with('/') {
        return normalize_zip_path(clean_rel.trim_start_matches('/'));
    }
    normalize_zip_path(&format!("{base_dir}/{clean_rel}"))
}

fn normalize_zip_path(path: &str) -> String {
    let (base, frag) = match path.split_once('#') {
        Some((b, f)) => (b, Some(f)),
        None => (path, None),
    };
    let normalized_slashes = base.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in normalized_slashes.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    let joined = parts.join("/");
    match frag {
        Some(f) => format!("{joined}#{f}"),
        None => joined,
    }
}

fn strip_fragment(path: &str) -> &str {
    path.split('#').next().unwrap_or(path)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn extract_html_title(xhtml: &str) -> Option<String> {
    let cap = re_html_title().captures(xhtml)?.get(1)?.as_str();
    let clean = strip_html_tags(cap).trim().to_string();
    (!clean.is_empty()).then_some(clean)
}

fn extract_html_body(xhtml: &str) -> String {
    if let Some(caps) = re_html_body().captures(xhtml) {
        if let Some(m) = caps.get(1) {
            return m.as_str().to_string();
        }
    }
    xhtml.to_string()
}

fn percent_encode_zip_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.as_bytes() {
        let b = *byte;
        let is_unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/');
        if is_unreserved {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

fn join_zip_path_literal(base_dir: &str, rel: &str) -> String {
    let clean_rel = rel.trim();
    if base_dir.is_empty() || clean_rel.starts_with('/') {
        return normalize_zip_path_literal(clean_rel.trim_start_matches('/'));
    }
    normalize_zip_path_literal(&format!("{base_dir}/{clean_rel}"))
}

fn rewrite_chapter_image_urls(chapter_dir: &str, html: &str, url_prefix: &str) -> String {
    let trimmed_prefix = url_prefix.trim_end_matches('/');
    re_chapter_image_src()
        .replace_all(html, |caps: &regex::Captures<'_>| {
            let prefix = &caps[1];
            let quote = &caps[2];
            let raw_src = caps[3].trim();
            let lower = raw_src.to_ascii_lowercase();
            if lower.starts_with("data:")
                || lower.starts_with("http:")
                || lower.starts_with("https:")
                || lower.starts_with("epub:")
                || raw_src.starts_with('#')
            {
                return caps[0].to_string();
            }
            let zip_path = join_zip_path_literal(chapter_dir, &percent_decode(strip_fragment(raw_src)));
            if allowed_image_mime(&zip_path).is_none() {
                return caps[0].to_string();
            }
            let encoded_path = percent_encode_zip_path(&zip_path);
            format!("{prefix}{quote}{trimmed_prefix}/{encoded_path}{quote}")
        })
        .into_owned()
}

fn inline_chapter_images(archive: &mut ZipArchive<File>, chapter_dir: &str, html: &str) -> String {
    re_chapter_image_src()
        .replace_all(html, |caps: &regex::Captures<'_>| {
            let prefix = &caps[1];
            let quote = &caps[2];
            let raw_src = caps[3].trim();
            let lower = raw_src.to_ascii_lowercase();
            if lower.starts_with("data:")
                || lower.starts_with("http:")
                || lower.starts_with("https:")
                || raw_src.starts_with('#')
            {
                return caps[0].to_string();
            }
            let zip_path = join_zip_path(chapter_dir, &percent_decode(strip_fragment(raw_src)));
            if let Ok(bytes) = read_zip_bytes(archive, &zip_path) {
                let mime = guess_image_mime(&zip_path);
                let encoded = BASE64_STANDARD.encode(&bytes);
                format!("{prefix}{quote}data:{mime};base64,{encoded}{quote}")
            } else {
                caps[0].to_string()
            }
        })
        .into_owned()
}

fn allowed_image_mime(path: &str) -> Option<&'static str> {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".gif") {
        Some("image/gif")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else if lower.ends_with(".avif") {
        Some("image/avif")
    } else if lower.ends_with(".svg") {
        Some("image/svg+xml")
    } else {
        None
    }
}

fn guess_image_mime(path: &str) -> &'static str {
    allowed_image_mime(path).unwrap_or("image/jpeg")
}

fn sanitize_chapter_html(html: &str) -> String {
    let mut out = html.to_string();
    for re in sanitize_regexes() {
        out = re.replace_all(&out, "").into_owned();
    }
    out = re_style_tag()
        .replace_all(&out, |caps: &regex::Captures<'_>| {
            if caps[0].to_ascii_lowercase().contains("@import") {
                String::new()
            } else {
                caps[0].to_string()
            }
        })
        .into_owned();
    out = re_javascript_uri().replace_all(&out, "$1=$2#$2").into_owned();
    out
}

fn strip_html_tags(html: &str) -> String {
    re_strip_html_tags().replace_all(html, "").into_owned()
}

// -------------------------------------------------------------------------------------------------
// PDF Inspector (lopdf + safe fallback)
// -------------------------------------------------------------------------------------------------

pub fn inspect_pdf(path: &Path) -> Result<LocalFileInspection, CoreError> {
    let (file_hash, file_size) = sha256_file(path)?;
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("book.pdf")
        .to_string();

    if let Ok(doc) = PdfDocument::load(path) {
        let page_count = Some(doc.get_pages().len() as u32);
        let mut detected_direction = None;
        let mut catalog_language = None;
        let mut xmp_text = None;

        if let Ok(catalog) = doc.catalog() {
            catalog_language = catalog
                .get(b"Lang")
                .ok()
                .and_then(|value| match value {
                    PdfObject::String(bytes, _) => Some(decode_pdf_string(bytes)),
                    PdfObject::Name(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
                    _ => None,
                })
                .and_then(|value| normalize_language_tag(&value));
            if let Ok(vp_obj) = catalog.get(b"ViewerPreferences") {
                let vp_dict = match vp_obj {
                    PdfObject::Reference(id) => doc.get_object(*id).and_then(PdfObject::as_dict).ok(),
                    PdfObject::Dictionary(d) => Some(d),
                    _ => None,
                };
                if let Some(vp) = vp_dict {
                    if let Ok(dir_name) = vp.get(b"Direction").and_then(PdfObject::as_name) {
                        match dir_name {
                            b"R2L" => detected_direction = Some(ReadingDirection::VerticalRl),
                            b"L2R" => detected_direction = Some(ReadingDirection::HorizontalTb),
                            _ => {}
                        }
                    }
                }
            }

            if let Ok(meta_obj) = catalog.get(b"Metadata") {
                let stream_opt = match meta_obj {
                    PdfObject::Reference(id) => doc.get_object(*id).and_then(PdfObject::as_stream).ok(),
                    PdfObject::Stream(s) => Some(s),
                    _ => None,
                };
                if let Some(stream) = stream_opt {
                    let bytes = stream
                        .decompressed_content()
                        .unwrap_or_else(|_| stream.content.clone());
                    xmp_text = Some(String::from_utf8_lossy(&bytes).into_owned());
                }
            }
        }

        let mut title: Option<String> = None;
        let mut author: Option<String> = None;
        let mut subject = None;
        let mut raw_identifiers: Vec<String> = Vec::new();
        let mut first_isbn: Option<String> = None;

        if let Ok(info_ref) = doc.trailer.get(b"Info") {
            let info_dict = match info_ref {
                PdfObject::Reference(id) => doc.get_object(*id).and_then(PdfObject::as_dict).ok(),
                PdfObject::Dictionary(d) => Some(d),
                _ => None,
            };
            if let Some(info) = info_dict {
                title = pdf_dict_string(info, b"Title");
                author = pdf_dict_string(info, b"Author");
                subject = pdf_dict_string(info, b"Subject");
                for key in [b"Subject".as_slice(), b"Keywords".as_slice(), b"Title".as_slice()] {
                    if let Some(val) = pdf_dict_string(info, key) {
                        if let Some(isbn) = find_isbn_in_text(&val) {
                            raw_identifiers.push(isbn.clone());
                            if first_isbn.is_none() {
                                first_isbn = Some(isbn);
                            }
                        }
                    }
                }
            }
        }

        if let Some(xmp) = &xmp_text {
            if first_isbn.is_none() {
                if let Some(isbn) = find_isbn_in_text(xmp) {
                    raw_identifiers.push(isbn.clone());
                    first_isbn = Some(isbn);
                }
            }
            if title.is_none() {
                title = extract_xmp_tag(xmp, "dc:title");
            }
            if author.is_none() {
                author = extract_xmp_tag(xmp, "dc:creator");
            }
        }
        let language = catalog_language.or_else(|| {
            detect_language_from_text(
                &format!("{} {}", title.as_deref().unwrap_or(""), subject.as_deref().unwrap_or("")),
            )
        });

        let trailer_id_hex = extract_pdf_trailer_id(&doc);
        if let Some(tid) = &trailer_id_hex {
            raw_identifiers.push(tid.clone());
        }

        let (identity_key, identifier_quality) = if let Some(isbn) = first_isbn {
            (Some(format!("isbn:{isbn}")), IdentifierQuality::Isbn)
        } else if let (Some(tid), Some(_)) = (&trailer_id_hex, &title) {
            (Some(format!("pdf-id:{tid}")), IdentifierQuality::PdfId)
        } else {
            (None, IdentifierQuality::None)
        };

        let metadata_incomplete = title.is_none()
            || matches!(
                identifier_quality,
                IdentifierQuality::None | IdentifierQuality::PdfId
            );

        return Ok(LocalFileInspection {
            format: LocalFormat::Pdf,
            provider_id: LocalFormat::Pdf.provider_id().to_string(),
            file_path: path.to_string_lossy().into_owned(),
            file_name,
            file_hash,
            file_size,
            title,
            author,
            language,
            edition_label: None,
            identity_key,
            identifier_quality,
            raw_identifiers,
            detected_direction,
            metadata_incomplete,
            encoding: None,
            page_count,
            chapter_count: None,
            total_chars: None,
            series_name: None,
            volume_number: None,
            cover_data_url: None,
        });
    }

    // Fallback scan for eccentric PDFs that fail strict xref parsing
    let bytes = fs::read(path)?;
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(262_144)]);
    let tail_start = bytes.len().saturating_sub(262_144);
    let tail = String::from_utf8_lossy(&bytes[tail_start..]);
    let combined = format!("{head}\n{tail}");

    let detected_direction = if combined.contains("/Direction/R2L") || combined.contains("/Direction /R2L") {
        Some(ReadingDirection::VerticalRl)
    } else if combined.contains("/Direction/L2R") || combined.contains("/Direction /L2R") {
        Some(ReadingDirection::HorizontalTb)
    } else {
        None
    };

    let isbn = find_isbn_in_text(&combined);
    let (identity_key, identifier_quality, raw_identifiers) = match isbn {
        Some(i) => (
            Some(format!("isbn:{i}")),
            IdentifierQuality::Isbn,
            vec![i],
        ),
        None => (None, IdentifierQuality::None, Vec::new()),
    };

    Ok(LocalFileInspection {
        format: LocalFormat::Pdf,
        provider_id: LocalFormat::Pdf.provider_id().to_string(),
        file_path: path.to_string_lossy().into_owned(),
        file_name,
        file_hash,
        file_size,
        title: None,
        author: None,
        language: None,
        edition_label: None,
        identity_key,
        identifier_quality,
        raw_identifiers,
        detected_direction,
        metadata_incomplete: true,
        encoding: None,
        page_count: None,
        chapter_count: None,
        total_chars: None,
        series_name: None,
        volume_number: None,
        cover_data_url: None,
    })
}

fn pdf_dict_string(dict: &lopdf::Dictionary, key: &[u8]) -> Option<String> {
    let obj = dict.get(key).ok()?;
    let bytes = match obj {
        PdfObject::String(b, _) => b.as_slice(),
        _ => return None,
    };
    let decoded = decode_pdf_string(bytes);
    let trimmed = decoded.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn decode_pdf_string(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = UTF_16BE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = UTF_16LE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    bytes.iter().map(|&b| b as char).collect()
}

fn extract_pdf_trailer_id(doc: &PdfDocument) -> Option<String> {
    let arr = doc.trailer.get(b"ID").ok()?.as_array().ok()?;
    let first = arr.first()?;
    let bytes = match first {
        PdfObject::String(b, _) => b.as_slice(),
        _ => return None,
    };
    if bytes.is_empty() {
        return None;
    }
    Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn find_isbn_in_text(text: &str) -> Option<String> {
    let re = Regex::new(r"(?i)(?:isbn(?:-1[03])?\s*[:：]?\s*)?((?:97[89][\d\-\s]{10,16})|(?:[\d\-\s]{9,13}[\dXx]))").ok()?;
    for caps in re.captures_iter(text) {
        if let Some(m) = caps.get(1) {
            if let Some(valid) = validate_isbn(m.as_str()) {
                return Some(valid);
            }
        }
    }
    None
}

fn extract_xmp_tag(xmp: &str, tag: &str) -> Option<String> {
    let pat = format!(r"(?is)<{tag}[^>]*>(.*?)</{tag}>");
    let re = Regex::new(&pat).ok()?;
    let inner = re.captures(xmp)?.get(1)?.as_str();
    if let Ok(li_re) = Regex::new(r"(?is)<rdf:li[^>]*>(.*?)</rdf:li>") {
        if let Some(li) = li_re.captures(inner).and_then(|c| c.get(1)) {
            let clean = strip_html_tags(li.as_str()).trim().to_string();
            if !clean.is_empty() {
                return Some(clean);
            }
        }
    }
    let clean = strip_html_tags(inner).trim().to_string();
    (!clean.is_empty()).then_some(clean)
}

// -------------------------------------------------------------------------------------------------
// TXT Decoder & Virtual Sectionizer
// -------------------------------------------------------------------------------------------------

pub fn decode_txt_bytes(bytes: &[u8]) -> (String, String) {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (
            String::from_utf8_lossy(&bytes[3..]).into_owned(),
            "UTF-8".to_string(),
        );
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = UTF_16LE.decode(&bytes[2..]);
        return (cow.into_owned(), "UTF-16LE".to_string());
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = UTF_16BE.decode(&bytes[2..]);
        return (cow.into_owned(), "UTF-16BE".to_string());
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return (s.to_string(), "UTF-8".to_string());
    }
    let mut detector = EncodingDetector::new();
    let sample_len = bytes.len().min(65536);
    detector.feed(&bytes[..sample_len], bytes.len() <= sample_len);
    let encoding = detector.guess(None, true);
    let (cow, _) = encoding.decode_without_bom_handling(bytes);
    (cow.into_owned(), encoding.name().to_string())
}

pub fn inspect_txt(path: &Path) -> Result<LocalFileInspection, CoreError> {
    let (file_hash, file_size) = sha256_file(path)?;
    let bytes = fs::read(path)?;
    let (text, encoding) = decode_txt_bytes(&bytes);
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let total_chars = normalized.chars().count() as u64;
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("book.txt")
        .to_string();

    Ok(LocalFileInspection {
        format: LocalFormat::Txt,
        provider_id: LocalFormat::Txt.provider_id().to_string(),
        file_path: path.to_string_lossy().into_owned(),
        file_name,
        file_hash,
        file_size,
        title: None,
        author: None,
        language: detect_language_from_text(&text),
        edition_label: None,
        identity_key: None,
        identifier_quality: IdentifierQuality::Manual,
        raw_identifiers: Vec::new(),
        detected_direction: None,
        metadata_incomplete: true,
        encoding: Some(encoding),
        page_count: None,
        chapter_count: None,
        total_chars: Some(total_chars),
        series_name: None,
        volume_number: None,
        cover_data_url: None,
    })
}

pub fn load_txt_document(path: &Path) -> Result<TxtDocumentPayload, CoreError> {
    let bytes = fs::read(path)?;
    let (raw_text, encoding) = decode_txt_bytes(&bytes);
    let normalized = raw_text.replace("\r\n", "\n").replace('\r', "\n");
    let heading_re = Regex::new(
        r"^(?:第[零一二三四五六七八九十百千兩0-9]+[章回話節卷部幕]|Chapter\s+\d+|序章|終章|尾聲|後記)",
    )
    .ok();

    let mut sections: Vec<TxtSectionPayload> = Vec::new();
    let mut current_paragraphs: Vec<TxtParagraph> = Vec::new();
    let mut current_title = "正文".to_string();
    let mut section_char_start: u64 = 0;
    let mut current_section_chars: u64 = 0;
    let mut global_char_cursor: u64 = 0;

    for raw_line in normalized.split('\n') {
        let trimmed = raw_line.trim();
        let line_chars = raw_line.chars().count() as u64;
        if !trimmed.is_empty() {
            let is_heading = heading_re
                .as_ref()
                .is_some_and(|re| re.is_match(trimmed) && trimmed.chars().count() <= 40);
            let should_split = !current_paragraphs.is_empty()
                && ((is_heading && current_section_chars >= 4000)
                    || current_section_chars >= 20000);

            if should_split {
                let sec_idx = sections.len();
                sections.push(TxtSectionPayload {
                    index: sec_idx,
                    title: current_title.clone(),
                    char_start: section_char_start,
                    char_end: global_char_cursor,
                    paragraphs: std::mem::take(&mut current_paragraphs),
                });
                section_char_start = global_char_cursor;
                current_section_chars = 0;
                current_title = if is_heading {
                    trimmed.to_string()
                } else {
                    format!("第 {} 節", sec_idx + 2)
                };
            } else if current_paragraphs.is_empty() && is_heading {
                current_title = trimmed.to_string();
            }

            let p_idx = current_paragraphs.len() as u32;
            current_paragraphs.push(TxtParagraph {
                index: p_idx,
                char_start: global_char_cursor,
                text: trimmed.to_string(),
            });
            current_section_chars += trimmed.chars().count() as u64;
        }
        // +1 accounts for the split newline
        global_char_cursor += line_chars + 1;
    }

    if !current_paragraphs.is_empty() || sections.is_empty() {
        let sec_idx = sections.len();
        sections.push(TxtSectionPayload {
            index: sec_idx,
            title: current_title,
            char_start: section_char_start,
            char_end: global_char_cursor,
            paragraphs: current_paragraphs,
        });
    }

    let total_chars = normalized.chars().count() as u64;
    Ok(TxtDocumentPayload {
        encoding,
        total_chars,
        sections,
    })
}
