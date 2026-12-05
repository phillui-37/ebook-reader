#[path = "support/dav_server.rs"]
mod dav_server;

use std::fs;
use std::io::{Cursor, Write};
use std::path::Path;
use std::sync::{Arc, Barrier};

use dav_server::{client, DavServer};
use lopdf::{dictionary, Document, Object};
use reader_core::cache::BookCache;
use reader_core::local::{inspect_local_file, load_epub_chapter, load_txt_document, sha256_bytes};
use reader_core::types::{DavAccountInput, DavAccountPurpose, DavPreset};
use reader_core::webdav::{collection_url, WebDavConfig};
use reader_core::{CoreError, ReaderStore};
use tempfile::tempdir;

fn part_count(data: &Path) -> usize {
    fs::read_dir(data.join("cache/books/.tmp")).unwrap()
        .filter(|entry| entry.as_ref().unwrap().path().extension().is_some_and(|ext| ext == "part"))
        .count()
}

fn epub() -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (path, content) in [
        ("META-INF/container.xml", r#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
        ("book.opf", r#"<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Cache EPUB</dc:title></metadata><manifest><item id="ch" href="ch.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch"/></spine></package>"#),
        ("ch.xhtml", "<html><head><title>One</title></head><body><p>Cache chapter</p></body></html>"),
    ] {
        zip.start_file(path, zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(content.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

fn pdf() -> Vec<u8> {
    let mut doc = Document::with_version("1.5");
    let pages = doc.new_object_id();
    let page = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages,
        "MediaBox" => vec![0.into(), 0.into(), 100.into(), 100.into()],
    });
    doc.objects.insert(pages, Object::Dictionary(dictionary! {
        "Type" => "Pages",
        "Kids" => vec![page.into()],
        "Count" => 1,
    }));
    let root = doc.add_object(dictionary! {"Type" => "Catalog", "Pages" => pages});
    doc.trailer.set("Root", root);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    bytes
}

#[test]
fn dav_browse_and_cache_stage2_formats() {
    let tmp = tempdir().unwrap();
    let server = DavServer::new();
    let epub = epub();
    let pdf = pdf();
    server.state.lock().unwrap().files.extend([
        ("/dav/books/%E6%9B%B8.epub".into(), epub.clone()),
        ("/dav/books/book.pdf".into(), pdf.clone()),
    ]);
    let client = client(&server);
    assert_eq!(client.test_connection().unwrap().status, 207);
    let entries = client.list_depth_one("").unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].display_name, "書.epub");
    assert_eq!(entries[0].etag.as_deref(), Some("\"book&tag\""));
    assert!(matches!(client.list_depth_one("%2e%2e/"), Err(CoreError::InvalidDavPath)));
    let store = ReaderStore::open(Path::new(":memory:"), None).unwrap();
    let cache = BookCache::new(tmp.path()).unwrap();
    for (entry, bytes) in entries.iter().zip([epub, pdf]) {
        let mut progress = Vec::new();
        let result = cache.ensure_cached(&store, &client, "account", &entry.href, entry.etag.as_deref(),
            Some(&sha256_bytes(&bytes)), entry.content_length, false, |count, total| progress.push((count, total))).unwrap();
        assert_eq!(progress.last(), Some(&(bytes.len() as u64, Some(bytes.len() as u64))));
        assert_eq!(fs::read(&result.entry.path).unwrap(), bytes);
        let inspection = inspect_local_file(&result.entry.path).unwrap();
        if entry.href.ends_with(".epub") {
            assert!(load_epub_chapter(&result.entry.path, 0).unwrap().html.contains("Cache chapter"));
        } else {
            assert_eq!(inspection.page_count, Some(1));
        }
    }
}

#[test]
fn failed_download_and_refresh_keep_only_verified_blobs() {
    let tmp = tempdir().unwrap();
    let server = DavServer::new();
    let client = client(&server);
    let store = ReaderStore::open(Path::new(":memory:"), None).unwrap();
    let cache = BookCache::new(tmp.path()).unwrap();
    let bytes = b"One line of verified reading content.";
    let hash = sha256_bytes(bytes);
    let fetch = |force| cache.ensure_cached(&store, &client, "a", "book.txt", None, Some(&hash), None, force, |_, _| {});
    {
        let mut state = server.state.lock().unwrap();
        state.files.insert("/dav/books/book.txt".into(), bytes.to_vec());
        state.truncate = true;
    }
    let truncated = fetch(false);
    assert!(matches!(truncated, Err(CoreError::IncompleteTransfer)), "{truncated:?}");
    assert!(cache.resolve_cached_path(&store, "a", "book.txt").unwrap().is_none());
    assert_eq!(part_count(tmp.path()), 0);
    assert_eq!(fs::read_dir(tmp.path().join("cache/books")).unwrap().count(), 1);
    {
        let mut state = server.state.lock().unwrap();
        state.truncate = false;
        state.corrupt = true;
    }
    assert!(matches!(fetch(false), Err(CoreError::IntegrityMismatch)));
    server.state.lock().unwrap().corrupt = false;
    let first = fetch(false).unwrap();
    server.state.lock().unwrap().corrupt = true;
    let stale = fetch(true).unwrap();
    assert!(stale.entry.stale);
    assert_eq!(stale.refresh_error.as_deref(), Some("integrityMismatch"));
    assert_eq!(stale.entry.path, first.entry.path);
    assert_eq!(fs::read(&stale.entry.path).unwrap(), bytes);
    store.set_sync_offline(true).unwrap();
    let requests = server.state.lock().unwrap().requests;
    let offline = fetch(false).unwrap();
    assert_eq!(offline.refresh_error.as_deref(), Some("offline"));
    assert_eq!(server.state.lock().unwrap().requests, requests);
    assert!(!load_txt_document(&offline.entry.path).unwrap().sections.is_empty());
}

#[test]
fn concurrent_publication_and_uncommitted_blob_recovery() {
    let tmp = tempdir().unwrap();
    let server = DavServer::new();
    let client = client(&server);
    let path = tmp.path().join("cache.db");
    ReaderStore::open(&path, None).unwrap();
    let bytes = vec![b'x'; 2048];
    {
        let mut state = server.state.lock().unwrap();
        state.files.insert("/dav/books/book.txt".into(), bytes.clone());
        state.slow = true;
    }
    let gate = Arc::new(Barrier::new(2));
    std::thread::scope(|scope| {
        let fetch = || {
            let store = ReaderStore::open(&path, None).unwrap();
            let cache = BookCache::new(tmp.path()).unwrap();
            gate.wait();
            cache.ensure_cached(&store, &client, "a", "book.txt", None, None, None, true, |_, _| {}).unwrap().entry.path
        };
        let writer = scope.spawn(fetch);
        let other = scope.spawn(fetch);
        assert_eq!(writer.join().unwrap(), other.join().unwrap());
    });
    let connection = rusqlite::Connection::open(&path).unwrap();
    connection.execute("DELETE FROM book_cache", []).unwrap();
    let orphan_path = tmp.path().join("cache/books/.tmp/interrupted.part");
    fs::File::create(&orphan_path).unwrap();
    let active_path = tmp.path().join("cache/books/.tmp/active.part");
    let active = fs::File::create(&active_path).unwrap();
    active.try_lock().unwrap();
    let cache = BookCache::new(tmp.path()).unwrap();
    assert!(!orphan_path.exists());
    assert!(active_path.exists());
    drop(active);
    cache.cleanup_orphan_parts().unwrap();
    assert!(!active_path.exists());
    let store = ReaderStore::open(&path, None).unwrap();
    assert!(cache.resolve_cached_path(&store, "a", "book.txt").unwrap().is_none());
    let repaired = cache.ensure_cached(&store, &client, "a", "book.txt", None, None, None, false, |_, _| {}).unwrap();
    assert_eq!(fs::read(&repaired.entry.path).unwrap(), bytes);
    fs::write(&repaired.entry.path, b"damaged on disk").unwrap();
    assert!(cache.resolve_cached_path(&store, "a", "book.txt").unwrap().is_none());
    let repaired = cache.ensure_cached(&store, &client, "a", "book.txt", None, None, None, false, |_, _| {}).unwrap();
    assert_eq!(fs::read(&repaired.entry.path).unwrap(), bytes);
    assert_eq!(part_count(tmp.path()), 0);
}

#[test]
fn migration_preserves_stage2_database_and_account_updates_keep_secret() {
    let tmp = tempdir().unwrap();
    let path = tmp.path().join("upgrade.db");
    ReaderStore::open(&path, None).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(r#"
        DROP TABLE dav_accounts; DROP TABLE book_cache; DROP TABLE sync_baselines; DROP TABLE sync_attempts;
        DROP TABLE sync_conflicts; DROP TABLE sync_aliases; DROP TABLE deleted_entities;
        DELETE FROM app_settings WHERE key='sync_offline';
        ALTER TABLE sources DROP COLUMN dav_account_id;
        ALTER TABLE sources DROP COLUMN dav_href;
        ALTER TABLE sources DROP COLUMN content_missing;
        INSERT INTO app_settings VALUES('reader','{"fontSize":23,"fontFamily":"sans"}','ts');
        INSERT INTO works(work_id,title,status,cover_path,created_at,updated_at)
          VALUES('w','Preserved','reading','covers/w.png','ts','ts');
        INSERT INTO editions(edition_id,work_id,label,created_at) VALUES('e','w','Original','ts');
        INSERT INTO sources(source_id,edition_id,work_id,provider_id,identity_key,title,url,created_at,updated_at,file_hash)
          VALUES('s','e','w','local-epub','isbn:9789864770014','Preserved','C:/book.epub','ts','ts','digest');
        INSERT INTO source_positions(source_id,precision,direction,spread_mode,updated_at,epub_cfi)
          VALUES('s','epub-cfi','vertical-rl','single','ts','epubcfi(/6/2)');
    "#).unwrap();
    fs::create_dir(tmp.path().join("covers")).unwrap();
    fs::write(tmp.path().join("covers/w.png"), b"cover bytes").unwrap();
    for _ in 0..2 {
        let store = ReaderStore::open(&path, None).unwrap();
        let source = store.get_source("s").unwrap().unwrap();
        assert_eq!(source.url, "C:/book.epub");
        assert_eq!(source.position.unwrap().epub_cfi.as_deref(), Some("epubcfi(/6/2)"));
        assert_eq!(source.file_hash.as_deref(), Some("digest"));
        assert_eq!(conn.query_row("SELECT cover_path FROM works", [], |r| r.get::<_, String>(0)).unwrap(), "covers/w.png");
        assert_eq!(store.get_reader_settings().unwrap().font_size, 23);
        assert!(!store.sync_offline().unwrap());
    }
    let store = ReaderStore::open(&path, None).unwrap();
    let input = |secret: &str, clear_secret| DavAccountInput {
        account_id: "account".into(), name: "Nextcloud".into(), purpose: DavAccountPurpose::Books,
        preset: DavPreset::Nextcloud, base_url: String::new(), book_root_href: String::new(),
        sync_href: "progress-v1.json".into(), username: "name+字@domain".into(),
        secret: secret.into(), clear_secret,
    };
    assert!(store.save_dav_account(input("password", false)).unwrap().has_credential);
    assert!(store.save_dav_account(input("", false)).unwrap().has_credential);
    let config = store.dav_config("account").unwrap().unwrap();
    assert_eq!(config.secret, "password");
    assert!(collection_url(&config).unwrap().as_str().ends_with("/name%2B%E5%AD%97%40domain/"));
    let base = collection_url(&WebDavConfig { username: "a/b".into(), ..config }).unwrap();
    assert_eq!(base.as_str(), "https://nextcloud.kgy-production.xyz/remote.php/dav/files/a%2Fb/");
    assert!(!store.save_dav_account(input("", true)).unwrap().has_credential);
}

#[test]
fn never_follows_redirects_with_credentials() {
    let origin = DavServer::new();
    let other = DavServer::new();
    origin.state.lock().unwrap().redirect = Some(other.origin.clone());
    assert!(matches!(client(&origin).test_connection(), Err(CoreError::DavStatus(307))));
    assert_eq!(other.state.lock().unwrap().requests, 0);
}


fn account(base_url: &str) -> DavAccountInput {
    DavAccountInput {
        account_id: "a".into(), name: "Test DAV".into(), purpose: DavAccountPurpose::Books,
        preset: DavPreset::Custom, base_url: base_url.into(), book_root_href: "books".into(),
        sync_href: "progress-v1.json".into(), username: "reader".into(),
        secret: String::new(), clear_secret: false,
    }
}

#[test]
fn blank_password_only_survives_the_same_normalized_authentication_identity() {
    let store = ReaderStore::open(Path::new(":memory:"), None).unwrap();
    let mut input = account("https://EXAMPLE.com:443/old/");
    input.secret = "saved".into();
    store.save_dav_account(input).unwrap();

    let input = account("https://example.com/new/");
    assert!(store.save_dav_account(input).unwrap().has_credential);
    let input = account("https://another.example/new/");
    assert!(!store.save_dav_account(input).unwrap().has_credential);

    let mut input = account("https://another.example/new/");
    input.secret = "replacement".into();
    store.save_dav_account(input).unwrap();
    let mut input = account("https://another.example/new/");
    input.username = "another-user".into();
    assert!(!store.save_dav_account(input).unwrap().has_credential);
    assert_eq!(store.dav_config("a").unwrap().unwrap().secret, "");
}

#[test]
fn credentials_require_https_except_on_loopback() {
    use reader_core::webdav::WebDavClient;

    let config = |base_url: &str, username: &str, secret: &str| WebDavConfig {
        base_url: base_url.into(), book_root_href: String::new(), sync_href: "sync.json".into(),
        username: username.into(), secret: secret.into(), preset: DavPreset::Custom,
    };
    for (username, secret) in [("reader", ""), ("", "password"), ("reader", "password")] {
        assert!(matches!(WebDavClient::new(config("http://example.com/", username, secret)),
            Err(CoreError::InsecureTransport)));
    }
    for base in ["https://example.com/", "http://localhost:8080/",
        "http://127.0.0.1/", "http://127.18.29.40/", "http://127.255.255.254/", "http://[::1]/"]
    {
        assert!(WebDavClient::new(config(base, "reader", "password")).is_ok(), "{base}");
    }
    assert!(WebDavClient::new(config("http://example.com/", "", "")).is_ok());
}

#[test]
fn nextcloud_preserves_installation_subpath_and_existing_dav_root() {
    let mut config = WebDavConfig {
        base_url: "https://example.com/cloud/".into(), book_root_href: String::new(),
        sync_href: "sync.json".into(), username: "a/b".into(), secret: String::new(),
        preset: DavPreset::Nextcloud,
    };
    let expected = "https://example.com/cloud/remote.php/dav/files/a%2Fb/";
    assert_eq!(collection_url(&config).unwrap().as_str(), expected);
    config.base_url = expected.trim_end_matches('/').into();
    assert_eq!(collection_url(&config).unwrap().as_str(), expected);
}

#[test]
fn cache_requires_framing_or_independent_evidence_of_completeness() {
    use std::io::BufRead;
    use std::net::TcpListener;

    use reader_core::webdav::WebDavClient;

    let tmp = tempdir().unwrap();
    let store = ReaderStore::open(Path::new(":memory:"), None).unwrap();
    let cache = BookCache::new(tmp.path()).unwrap();
    let digest = sha256_bytes(b"book");
    for (index, (headers, body, size, hash, succeeds)) in [
        ("", "boo", None, None, false),
        ("", "book", Some(4), None, true),
        ("", "book", None, Some(digest.as_str()), true),
        ("Content-Length: 4\r\n", "book", Some(5), Some(digest.as_str()), false),
        ("Transfer-Encoding: chunked\r\n", "4\r\nbook\r\n0\r\n\r\n", Some(4), None, true),
        ("Transfer-Encoding: chunked\r\n", "4\r\nbook\r\n0\r\n\r\n", None, None, false),
        ("Transfer-Encoding: chunked\r\n", "4\r\nbook\r\n0\r\n\r\n", None, Some(digest.as_str()), true),
        ("Transfer-Encoding: chunked\r\n", "4\r\nbook\r\n", Some(4), None, false),
    ].into_iter().enumerate() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = WebDavClient::new(WebDavConfig {
            base_url: format!("http://{}/", listener.local_addr().unwrap()),
            book_root_href: String::new(), sync_href: "sync.json".into(),
            username: String::new(), secret: String::new(), preset: DavPreset::Custom,
        }).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = std::io::BufReader::new(&mut stream);
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" { break; }
            }
            write!(stream, "HTTP/1.1 200 OK\r\nConnection: close\r\n{headers}\r\n{body}").unwrap();
        });
        let href = format!("book-{index}.txt");
        let result = cache.ensure_cached(&store, &client, "a", &href, None, hash, size, false, |_, _| {});
        server.join().unwrap();
        if succeeds {
            assert_eq!(fs::read(result.unwrap().entry.path).unwrap(), b"book");
        } else {
            assert!(matches!(result, Err(CoreError::IncompleteTransfer)), "{index}: {result:?}");
            assert!(cache.resolve_cached_path(&store, "a", &href).unwrap().is_none());
        }
        assert_eq!(part_count(tmp.path()), 0);
    }
}

#[test]
fn automatic_refresh_failure_marks_verified_fallback_stale() {
    let tmp = tempdir().unwrap();
    let server = DavServer::new();
    let client = client(&server);
    let store = ReaderStore::open(Path::new(":memory:"), None).unwrap();
    let cache = BookCache::new(tmp.path()).unwrap();
    server.state.lock().unwrap().files.insert("/dav/books/book.txt".into(), b"old".to_vec());
    cache.ensure_cached(&store, &client, "a", "book.txt", None, None, None, false, |_, _| {}).unwrap();
    let fallback = cache.ensure_cached(&store, &client, "a", "book.txt", Some("\"new\""),
        None, None, false, |_, _| {}).unwrap();
    assert_eq!(fallback.refresh_error.as_deref(), Some("preconditionFailed"));
    assert!(fallback.entry.stale);
    assert!(cache.resolve_cached_path(&store, "a", "book.txt").unwrap().unwrap().stale);
}

#[test]
fn slower_refresh_returns_the_winner_without_replacing_or_marking_it_stale() {
    let tmp = tempdir().unwrap();
    let server = DavServer::new();
    let client = client(&server);
    let path = tmp.path().join("race.db");
    let store = ReaderStore::open(&path, None).unwrap();
    let other = ReaderStore::open(&path, None).unwrap();
    let cache = BookCache::new(tmp.path()).unwrap();
    let old_hash = sha256_bytes(b"old");
    let new_hash = sha256_bytes(b"new book");
    let unrelated_hash = sha256_bytes(b"unrelated");
    for (etag, hash, size, weak_winner, compatible) in [
        (None, None, None, false, true),
        (None, Some(new_hash.as_str()), Some(8), false, true),
        (None, Some(old_hash.as_str()), None, false, false),
        (None, Some(unrelated_hash.as_str()), None, false, false),
        (None, None, Some(3), false, false),
        (None, None, Some(10), false, false),
        (Some("\"book&tag\""), None, None, true, false),
        (Some("\"wrong\""), None, None, false, false),
    ] {
        server.state.lock().unwrap().files.insert("/dav/books/book.txt".into(), b"old".to_vec());
        cache.ensure_cached(&store, &client, "a", "book.txt", None, None, None, true, |_, _| {}).unwrap();
        let mut winner = None;
        let result = cache.ensure_cached(&store, &client, "a", "book.txt", etag, hash, size, true, |_, _| {
            if winner.is_none() {
                {
                    let mut state = server.state.lock().unwrap();
                    state.weak = weak_winner;
                    state.files.insert("/dav/books/book.txt".into(), b"new book".to_vec());
                }
                winner = Some(cache.ensure_cached(&other, &client, "a", "book.txt", None,
                    None, None, true, |_, _| {}).unwrap().entry);
            }
        });
        server.state.lock().unwrap().weak = false;
        let winner = winner.unwrap();
        if compatible {
            let result = result.unwrap();
            assert_eq!(result.entry.path, winner.path);
            assert!(result.refresh_error.is_none());
        } else {
            assert!(matches!(result, Err(CoreError::PreconditionFailed)));
        }
        let committed = cache.resolve_cached_path(&store, "a", "book.txt").unwrap().unwrap();
        assert_eq!(committed.path, winner.path);
        assert_eq!(committed.etag, winner.etag);
        assert_eq!(fs::read(&committed.path).unwrap(), b"new book");
        assert!(!committed.stale);
    }
}

#[test]
fn collection_change_invalidates_books_and_blocks_in_flight_old_downloads() {
    use reader_core::webdav::WebDavClient;

    let tmp = tempdir().unwrap();
    let server = DavServer::new();
    let store = ReaderStore::open(Path::new(":memory:"), None).unwrap();
    let cache = BookCache::new(tmp.path()).unwrap();
    let base = format!("{}dav/", server.origin);
    store.save_dav_account(account(&base)).unwrap();
    let client = WebDavClient::new(store.dav_config("a").unwrap().unwrap()).unwrap();
    server.state.lock().unwrap().files.insert("/dav/books/book.txt".into(), b"old library".to_vec());
    cache.ensure_cached(&store, &client, "a", "book.txt", None, None, None, false, |_, _| {}).unwrap();
    let mut unrelated_change = account(&base);
    unrelated_change.sync_href = "another-sync.json".into();
    store.save_dav_account(unrelated_change).unwrap();
    assert!(cache.resolve_cached_path(&store, "a", "book.txt").unwrap().is_some());

    let result = cache.ensure_cached(&store, &client, "a", "book.txt", None, None, None, true, |_, _| {
        let mut new_collection = account(&base);
        new_collection.book_root_href = "new-library".into();
        store.save_dav_account(new_collection).unwrap();
    });
    assert!(matches!(result, Err(CoreError::PreconditionFailed)));
    assert!(cache.resolve_cached_path(&store, "a", "book.txt").unwrap().is_none());
    assert!(matches!(cache.ensure_cached(&store, &client, "a", "book.txt", None, None, None,
        false, |_, _| {}), Err(CoreError::PreconditionFailed)));
}

#[test]
fn custom_username_change_invalidates_cache_and_rejects_old_clients() {
    use reader_core::webdav::WebDavClient;

    let tmp = tempdir().unwrap();
    let server = DavServer::new();
    let path = tmp.path().join("reader.db");
    let store = ReaderStore::open(&path, None).unwrap();
    let other = ReaderStore::open(&path, None).unwrap();
    let cache = BookCache::new(tmp.path()).unwrap();
    let base = format!("{}dav/", server.origin);
    let mut alice = account(&base);
    alice.username = "alice".into();
    store.save_dav_account(alice).unwrap();
    let alice = WebDavClient::new(store.dav_config("a").unwrap().unwrap()).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    let collection_generation = || -> i64 {
        conn.query_row("SELECT collection_generation FROM dav_accounts WHERE account_id='a'",
            [], |row| row.get(0)).unwrap()
    };
    let alice_generation = collection_generation();
    let href = "book.txt";
    let server_path = "/dav/books/book.txt";
    server.state.lock().unwrap().files.insert(server_path.into(), b"Alice's book".to_vec());
    cache.ensure_cached(&store, &alice, "a", href, None, None, None, false, |_, _| {}).unwrap();

    let mut bob_entry = None;
    let in_flight = cache.ensure_cached(&store, &alice, "a", href, None, None, None, true, |_, _| {
        if bob_entry.is_some() { return; }
        let mut bob = account(&base);
        bob.username = "bob".into();
        other.save_dav_account(bob).unwrap();
        assert_eq!(collection_generation(), alice_generation + 1);
        assert!(cache.resolve_cached_path(&other, "a", href).unwrap().is_none());
        assert!(matches!(cache.ensure_cached(&other, &alice, "a", href, None, None, None, false, |_, _| {}),
            Err(CoreError::PreconditionFailed)));

        server.state.lock().unwrap().files.insert(server_path.into(), b"Bob's book".to_vec());
        let bob = WebDavClient::new(other.dav_config("a").unwrap().unwrap()).unwrap();
        bob_entry = Some(cache.ensure_cached(&other, &bob, "a", href, None, None, None, false, |_, _| {})
            .unwrap().entry);
    });
    assert!(matches!(in_flight, Err(CoreError::PreconditionFailed)));
    let cached = cache.resolve_cached_path(&store, "a", href).unwrap().unwrap();
    assert_eq!(cached.path, bob_entry.unwrap().path);
    assert_eq!(fs::read(cached.path).unwrap(), b"Bob's book");
}

#[test]
fn directory_cache_metadata_defers_blob_hashing_until_open() {
    let tmp = tempdir().unwrap();
    let server = DavServer::new();
    server.state.lock().unwrap().files.insert("/dav/books/book.txt".into(), b"original".to_vec());
    let store = ReaderStore::open(&tmp.path().join("reader.db"), None).unwrap();
    let cache = BookCache::new(tmp.path()).unwrap();
    let cached = cache.ensure_cached(
        &store, &client(&server), "owner", "book.txt", None, None, None, false, |_, _| {},
    ).unwrap().entry;

    fs::write(&cached.path, b"modified").unwrap();
    let listing = cache.list_cached_metadata(&store, "owner").unwrap();
    assert_eq!(listing["book.txt"].sha256, cached.sha256);
    assert_eq!(listing["book.txt"].etag, cached.etag);
    assert_eq!(listing["book.txt"].size, cached.size);
    assert!(cache.list_cached_metadata(&store, "other").unwrap().is_empty());
    assert!(cache.resolve_cached_path(&store, "owner", "book.txt").unwrap().is_none());

    fs::remove_file(&cached.path).unwrap();
    assert!(cache.list_cached_metadata(&store, "owner").unwrap().is_empty());
}

#[test]
fn book_store_and_sync_webdav_configs_are_isolated_and_legacy_db_migrates() {
    use reader_core::webdav::WebDavClient;

    let tmp = tempdir().unwrap();
    let server = DavServer::new();
    let base = format!("{}dav/", server.origin);

    // 1. Fresh DB: books and sync accounts are strictly separated by purpose.
    let store = ReaderStore::open(&tmp.path().join("isolated.db"), None).unwrap();
    let cache = BookCache::new(tmp.path()).unwrap();
    let mut book_input = account(&base);
    book_input.account_id = "books-1".into();
    book_input.name = "Books Server".into();
    book_input.purpose = DavAccountPurpose::Books;
    book_input.sync_href = String::new();
    store.save_dav_account(book_input).unwrap();

    // Sync config must require a file path for sync_href.
    for bad_sync_href in ["", "/", "folder/"] {
        let bad = DavAccountInput {
            account_id: "sync-bad".into(),
            name: "Bad Sync".into(),
            purpose: DavAccountPurpose::Sync,
            preset: DavPreset::Custom,
            base_url: base.clone(),
            book_root_href: String::new(),
            sync_href: bad_sync_href.into(),
            username: "sync-user".into(),
            secret: "sync-pass".into(),
            clear_secret: false,
        };
        assert!(matches!(store.save_dav_account(bad), Err(CoreError::InvalidDavPath)));
    }

    let sync_input = DavAccountInput {
        account_id: "sync-1".into(),
        name: "Sync Server".into(),
        purpose: DavAccountPurpose::Sync,
        preset: DavPreset::Custom,
        base_url: base.clone(),
        book_root_href: "nonexistent-book-root".into(),
        sync_href: ".yean-reader/progress-v1.json".into(),
        username: "sync-user".into(),
        secret: "sync-pass".into(),
        clear_secret: false,
    };
    let saved_sync = store.save_dav_account(sync_input).unwrap();
    assert_eq!(saved_sync.purpose, DavAccountPurpose::Sync);
    assert!(saved_sync.has_credential);

    // Purpose-filtered listing isolates book store vs sync accounts.
    let books = store.list_dav_accounts_by_purpose(Some(DavAccountPurpose::Books)).unwrap();
    let syncs = store.list_dav_accounts_by_purpose(Some(DavAccountPurpose::Sync)).unwrap();
    assert_eq!(books.len(), 1);
    assert_eq!(books[0].account_id, "books-1");
    assert_eq!(syncs.len(), 1);
    assert_eq!(syncs[0].account_id, "sync-1");

    // Mutating an account's purpose in place is rejected.
    let cross_overwrite = DavAccountInput {
        account_id: "books-1".into(),
        name: "Hijack".into(),
        purpose: DavAccountPurpose::Sync,
        preset: DavPreset::Custom,
        base_url: base.clone(),
        book_root_href: String::new(),
        sync_href: "progress.json".into(),
        username: "reader".into(),
        secret: String::new(),
        clear_secret: false,
    };
    assert!(matches!(store.save_dav_account(cross_overwrite), Err(CoreError::PreconditionFailed)));

    // Sync connection test probes collection root even when book_root_href does not exist.
    let sync_client = WebDavClient::new(store.dav_config("sync-1").unwrap().unwrap()).unwrap();
    assert_eq!(sync_client.test_sync_connection().unwrap().status, 207);

    // Updating sync account never invalidates cached books for the book store account.
    server.state.lock().unwrap().files.insert("/dav/books/novel.txt".into(), b"chapter 1".to_vec());
    let book_client = WebDavClient::new(store.dav_config("books-1").unwrap().unwrap()).unwrap();
    cache.ensure_cached(&store, &book_client, "books-1", "novel.txt", None, None, None, false, |_, _| {}).unwrap();
    store.save_dav_account(DavAccountInput {
        account_id: "sync-1".into(),
        name: "Sync Server Updated".into(),
        purpose: DavAccountPurpose::Sync,
        preset: DavPreset::Custom,
        base_url: base.clone(),
        book_root_href: String::new(),
        sync_href: "sync/v2.json".into(),
        username: "sync-user".into(),
        secret: String::new(),
        clear_secret: false,
    }).unwrap();
    assert!(cache.resolve_cached_path(&store, "books-1", "novel.txt").unwrap().is_some());
    assert_eq!(store.dav_config("sync-1").unwrap().unwrap().secret, "sync-pass");

    // 2. Legacy DB without `purpose` column migrates shared accounts into independent book + sync records.
    let legacy_path = tmp.path().join("legacy-shared.db");
    ReaderStore::open(&legacy_path, None).unwrap();
    let conn = rusqlite::Connection::open(&legacy_path).unwrap();
    let legacy_target = r#"["webdav","legacy-1","custom","https://dav.example/","lee","/.yean-reader/progress-v1.json"]"#;
    conn.execute_batch(r#"
        DROP TABLE dav_accounts;
        CREATE TABLE dav_accounts (
            account_id TEXT PRIMARY KEY, name TEXT NOT NULL, preset TEXT NOT NULL,
            base_url TEXT NOT NULL, book_root_href TEXT NOT NULL, sync_href TEXT NOT NULL,
            username TEXT NOT NULL, secret TEXT NOT NULL, updated_at TEXT NOT NULL,
            collection_generation INTEGER NOT NULL DEFAULT 1
        );
        INSERT INTO dav_accounts(account_id,name,preset,base_url,book_root_href,sync_href,username,secret,updated_at)
          VALUES('legacy-1','My Cloud','custom','https://dav.example/','books/','/.yean-reader/progress-v1.json','lee','legacy-secret','ts');
    "#).unwrap();
    conn.execute(
        "INSERT INTO sync_baselines(target_id,revision,snapshot_json,synced_at) VALUES(?1,'rev-1','{}','ts')",
        [legacy_target],
    ).unwrap();
    drop(conn);

    // Open twice to confirm idempotency.
    for _ in 0..2 {
        let migrated = ReaderStore::open(&legacy_path, None).unwrap();
        let migrated_books = migrated.list_dav_accounts_by_purpose(Some(DavAccountPurpose::Books)).unwrap();
        let migrated_syncs = migrated.list_dav_accounts_by_purpose(Some(DavAccountPurpose::Sync)).unwrap();
        assert_eq!(migrated_books.len(), 1);
        assert_eq!(migrated_books[0].account_id, "legacy-1");
        assert_eq!(migrated_books[0].book_root_href, "books/");
        assert_eq!(migrated_books[0].sync_href, "");
        assert!(migrated_books[0].has_credential);
        assert_eq!(migrated.dav_config("legacy-1").unwrap().unwrap().secret, "legacy-secret");

        assert_eq!(migrated_syncs.len(), 1);
        assert_eq!(migrated_syncs[0].account_id, "legacy-1::sync");
        assert_eq!(migrated_syncs[0].book_root_href, "");
        assert_eq!(migrated_syncs[0].sync_href, "/.yean-reader/progress-v1.json");
        assert!(migrated_syncs[0].has_credential);
        assert_eq!(migrated.dav_config("legacy-1::sync").unwrap().unwrap().secret, "legacy-secret");
    }

    let verify_conn = rusqlite::Connection::open(&legacy_path).unwrap();
    let rewritten_target: String = verify_conn
        .query_row("SELECT target_id FROM sync_baselines", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        rewritten_target,
        r#"["webdav","legacy-1::sync","custom","https://dav.example/","lee","/.yean-reader/progress-v1.json"]"#
    );
}
