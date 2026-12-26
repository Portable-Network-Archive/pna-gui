use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use libpna::{Chunk, Compression, DataKind, Encryption, ReadEntry, ReadOptions};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;

const DEFAULT_PAGE_SIZE: usize = 200;
const MAX_PAGE_SIZE: usize = 1_000;
const MAX_PREVIEW_BYTES: usize = 1_048_576;
const MAX_RECENT_ITEMS: usize = 10;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppErrorDto {
    code: &'static str,
    message: String,
    user_action: Option<String>,
    retryable: bool,
}

impl AppErrorDto {
    fn split_archive() -> Self {
        Self::new("SPLIT_ARCHIVE", crate::utils::COMBINE_PARTS, false)
    }

    fn new(code: &'static str, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code,
            message: message.into(),
            user_action: None,
            retryable,
        }
    }

    fn with_action(mut self, action: impl Into<String>) -> Self {
        self.user_action = Some(action.into());
        self
    }

    fn internal() -> Self {
        Self::new(
            "INTERNAL_ERROR",
            "The operation could not be completed.",
            true,
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveRecent {
    path: String,
    display_name: String,
    entry_count: usize,
    stored_bytes: u64,
    last_opened_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BootstrapSnapshot {
    product_name: &'static str,
    recent: Vec<ArchiveRecent>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveSummary {
    handle: String,
    path: String,
    display_name: String,
    entry_count: usize,
    original_bytes: u64,
    stored_bytes: u64,
    compression_methods: Vec<String>,
    encryption_methods: Vec<String>,
    solid: bool,
    file_modified_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenArchiveResult {
    handle: String,
    summary: ArchiveSummary,
    folder: Vec<FolderLocation>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveEntryDto {
    id: String,
    parent_id: Option<String>,
    path: String,
    name: String,
    kind: String,
    original_bytes: Option<u64>,
    stored_bytes: Option<u64>,
    compression: Option<String>,
    encryption: Option<String>,
    modified_at: Option<i64>,
    has_children: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveEntryPage {
    items: Vec<ArchiveEntryDto>,
    next_cursor: Option<String>,
    total_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderLocation {
    id: String,
    name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EntryDetails {
    entry: ArchiveEntryDto,
    ancestors: Vec<FolderLocation>,
    created_at: Option<i64>,
    accessed_at: Option<i64>,
    permission: Option<String>,
    owner: Option<String>,
    group: Option<String>,
    xattr_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewDescriptor {
    kind: &'static str,
    text: Option<String>,
    byte_count: u64,
    truncated: bool,
    message_code: Option<&'static str>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SortSpec {
    field: Option<String>,
    direction: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EntryFilter {
    kinds: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
struct IndexedEntry {
    dto: ArchiveEntryDto,
    created_at: Option<i64>,
    accessed_at: Option<i64>,
    permission: Option<String>,
    owner: Option<String>,
    group: Option<String>,
    xattr_count: usize,
}

#[derive(Debug, Clone)]
struct ArchiveSession {
    path: PathBuf,
    password: Option<String>,
    summary: ArchiveSummary,
    entries: Vec<IndexedEntry>,
}

pub(crate) struct ReaderState {
    sessions: Mutex<HashMap<String, ArchiveSession>>,
    recent: Mutex<Vec<ArchiveRecent>>,
    recent_path: PathBuf,
    next_handle: AtomicU64,
}

impl ReaderState {
    pub(crate) fn new(recent_path: PathBuf) -> Self {
        let recent = fs::read(&recent_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            sessions: Mutex::new(HashMap::new()),
            recent: Mutex::new(recent),
            recent_path,
            next_handle: AtomicU64::new(1),
        }
    }

    fn next_handle(&self) -> String {
        format!(
            "archive-{}",
            self.next_handle.fetch_add(1, Ordering::Relaxed)
        )
    }

    fn session(&self, handle: &str) -> Result<ArchiveSession, AppErrorDto> {
        self.sessions
            .lock()
            .map_err(|_| AppErrorDto::internal())?
            .get(handle)
            .cloned()
            .ok_or_else(|| {
                AppErrorDto::new(
                    "INVALID_ARGUMENT",
                    "The archive session was not found. Open the archive again.",
                    true,
                )
            })
    }

    fn register_session(
        &self,
        session: ArchiveSession,
        folder_path: Option<&str>,
    ) -> Result<OpenArchiveResult, AppErrorDto> {
        let folder = folder_trail(&session.entries, folder_path);
        let summary = session.summary.clone();
        let handle = summary.handle.clone();
        self.sessions
            .lock()
            .map_err(|_| AppErrorDto::internal())?
            .insert(handle.clone(), session);
        if let Err(error) = self.remember(&summary) {
            eprintln!("failed to add opened archive to Recents: {error:?}");
        }
        Ok(OpenArchiveResult {
            handle,
            summary,
            folder,
        })
    }

    fn remember(&self, summary: &ArchiveSummary) -> Result<(), AppErrorDto> {
        let mut recent = self.recent.lock().map_err(|_| AppErrorDto::internal())?;
        let mut next = recent.clone();
        next.retain(|item| item.path != summary.path);
        next.insert(
            0,
            ArchiveRecent {
                path: summary.path.clone(),
                display_name: summary.display_name.clone(),
                entry_count: summary.entry_count,
                stored_bytes: summary.stored_bytes,
                last_opened_at: unix_now(),
            },
        );
        next.truncate(MAX_RECENT_ITEMS);
        persist_recent(&self.recent_path, &next)?;
        *recent = next;
        Ok(())
    }

    pub(crate) fn remember_created(
        &self,
        path: &Path,
        entry_count: usize,
    ) -> Result<(), AppErrorDto> {
        let metadata = fs::metadata(path).map_err(|error| {
            AppErrorDto::new(
                "IO_ERROR",
                format!("The created archive could not be added to Recents: {error}"),
                true,
            )
        })?;
        let display_name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string_lossy().into_owned());
        let path = path.to_string_lossy().into_owned();
        let mut recent = self.recent.lock().map_err(|_| AppErrorDto::internal())?;
        let mut next = recent.clone();
        next.retain(|item| item.path != path);
        next.insert(
            0,
            ArchiveRecent {
                path,
                display_name,
                entry_count,
                stored_bytes: metadata.len(),
                last_opened_at: unix_now(),
            },
        );
        next.truncate(MAX_RECENT_ITEMS);
        persist_recent(&self.recent_path, &next)?;
        *recent = next;
        Ok(())
    }
}

#[tauri::command]
pub(crate) fn app_bootstrap(
    state: State<'_, ReaderState>,
) -> Result<BootstrapSnapshot, AppErrorDto> {
    let recent = state
        .recent
        .lock()
        .map_err(|_| AppErrorDto::internal())?
        .clone();
    Ok(BootstrapSnapshot {
        product_name: "Portable Network Archive",
        recent,
    })
}

#[tauri::command]
pub(crate) fn recent_remove(
    state: State<'_, ReaderState>,
    path: String,
) -> Result<Vec<ArchiveRecent>, AppErrorDto> {
    let mut recent = state.recent.lock().map_err(|_| AppErrorDto::internal())?;
    let mut next = recent.clone();
    next.retain(|item| item.path != path);
    persist_recent(&state.recent_path, &next)?;
    *recent = next;
    Ok(recent.clone())
}

#[tauri::command]
pub(crate) async fn archive_open(
    state: State<'_, ReaderState>,
    path: PathBuf,
    password: Option<String>,
    folder_path: Option<String>,
) -> Result<OpenArchiveResult, AppErrorDto> {
    let handle = state.next_handle();
    let index_handle = handle.clone();
    let path_for_index = path.clone();
    let password_for_index = password.clone();
    let (summary, entries) = tauri::async_runtime::spawn_blocking(move || {
        build_index(
            &index_handle,
            &path_for_index,
            password_for_index.as_deref(),
        )
    })
    .await
    .map_err(|_| AppErrorDto::internal())??;

    state.register_session(
        ArchiveSession {
            path,
            password,
            summary,
            entries,
        },
        folder_path.as_deref(),
    )
}

#[tauri::command]
pub(crate) fn archive_close(
    state: State<'_, ReaderState>,
    handle: String,
) -> Result<(), AppErrorDto> {
    state
        .sessions
        .lock()
        .map_err(|_| AppErrorDto::internal())?
        .remove(&handle);
    Ok(())
}

#[tauri::command]
pub(crate) fn archive_summary(
    state: State<'_, ReaderState>,
    handle: String,
) -> Result<ArchiveSummary, AppErrorDto> {
    Ok(state.session(&handle)?.summary)
}

#[tauri::command]
pub(crate) fn archive_children(
    state: State<'_, ReaderState>,
    handle: String,
    parent_entry_id: Option<String>,
    cursor: Option<String>,
    limit: Option<usize>,
    sort: Option<SortSpec>,
    filter: Option<EntryFilter>,
) -> Result<ArchiveEntryPage, AppErrorDto> {
    let session = state.session(&handle)?;
    let items = session
        .entries
        .iter()
        .filter(|entry| entry.dto.parent_id == parent_entry_id)
        .filter(|entry| matches_filter(entry, filter.as_ref()))
        .cloned()
        .collect();
    Ok(page(items, cursor, limit, sort))
}

#[tauri::command]
pub(crate) fn archive_search(
    state: State<'_, ReaderState>,
    handle: String,
    query: String,
    cursor: Option<String>,
    limit: Option<usize>,
    sort: Option<SortSpec>,
) -> Result<ArchiveEntryPage, AppErrorDto> {
    let session = state.session(&handle)?;
    let query = query.trim().to_lowercase();
    let items = session
        .entries
        .iter()
        .filter(|entry| !query.is_empty() && entry.dto.path.to_lowercase().contains(&query))
        .cloned()
        .collect();
    Ok(page(items, cursor, limit, sort))
}

#[tauri::command]
pub(crate) fn archive_entry_details(
    state: State<'_, ReaderState>,
    handle: String,
    entry_id: String,
    include_ancestors: Option<bool>,
) -> Result<EntryDetails, AppErrorDto> {
    let session = state.session(&handle)?;
    let entry = find_entry(&session, &entry_id)?;
    Ok(EntryDetails {
        entry: entry.dto.clone(),
        ancestors: if include_ancestors.unwrap_or(false) {
            folder_trail(&session.entries, parent_path(&entry.dto.path))
        } else {
            Vec::new()
        },
        created_at: entry.created_at,
        accessed_at: entry.accessed_at,
        permission: entry.permission.clone(),
        owner: entry.owner.clone(),
        group: entry.group.clone(),
        xattr_count: entry.xattr_count,
    })
}

fn folder_trail(entries: &[IndexedEntry], folder_path: Option<&str>) -> Vec<FolderLocation> {
    let mut trail = Vec::new();
    for path in std::iter::successors(folder_path, |path| parent_path(path)) {
        // An edit can remove an implicit folder along with its last child.
        let Ok(index) = entries.binary_search_by(|entry| entry.dto.path.as_str().cmp(path)) else {
            continue;
        };
        let entry = &entries[index].dto;
        if entry.kind != "directory" {
            continue;
        }
        trail.push(FolderLocation {
            id: entry.id.clone(),
            name: entry.name.clone(),
        });
    }
    trail.reverse();
    trail
}

#[tauri::command]
pub(crate) async fn archive_preview(
    state: State<'_, ReaderState>,
    handle: String,
    entry_id: String,
    max_bytes: Option<usize>,
) -> Result<PreviewDescriptor, AppErrorDto> {
    let session = state.session(&handle)?;
    let entry = find_entry(&session, &entry_id)?.clone();
    let limit = max_bytes.unwrap_or(256 * 1024).clamp(1, MAX_PREVIEW_BYTES);
    tauri::async_runtime::spawn_blocking(move || preview_entry(&session, &entry, limit))
        .await
        .map_err(|_| AppErrorDto::internal())?
}

fn build_index(
    handle: &str,
    path: &Path,
    password: Option<&str>,
) -> Result<(ArchiveSummary, Vec<IndexedEntry>), AppErrorDto> {
    let metadata = fs::metadata(path).map_err(map_open_error)?;
    if !metadata.is_file() {
        return Err(AppErrorDto::new(
            "INVALID_ARGUMENT",
            "The selected item is not a file.",
            false,
        ));
    }

    let (encrypted, solid, outer_compression, outer_encryption) = scan_archive(path)?;
    if encrypted && password.is_none() {
        return Err(AppErrorDto::new(
            "PASSWORD_REQUIRED",
            "A password is required to open this archive.",
            true,
        )
        .with_action("Enter the archive password and try again."));
    }

    let file = fs::File::open(path).map_err(map_open_error)?;
    let mut archive =
        crate::utils::read_first_volume(file).map_err(|e| map_archive_error(e, false))?;
    let mut raw_entries = BTreeMap::<String, IndexedEntry>::new();
    let mut actual_entry_count = 0usize;
    let mut original_bytes = 0u64;
    let mut compression_methods = outer_compression;
    let mut encryption_methods = outer_encryption;

    for entry in
        archive.entries_with_options(&ReadOptions::with_password(password.map(str::as_bytes)))
    {
        let entry =
            entry.map_err(|error| map_archive_error(error, encrypted && password.is_some()))?;
        actual_entry_count += 1;
        let path = entry.header().path().as_str().to_string();
        if path.is_empty() {
            continue;
        }
        let kind = kind_name(entry.header().data_kind()).to_string();
        let compression = compression_name(entry.header().compression()).to_string();
        let encryption = encryption_name(entry.header().encryption()).to_string();
        push_unique(&mut compression_methods, &compression);
        if encryption != "None" {
            push_unique(&mut encryption_methods, &encryption);
            validate_entry_password(&entry, password)?;
        }
        let meta = entry.metadata();
        let raw_size = meta.raw_file_size().and_then(u128_to_u64);
        original_bytes = original_bytes.saturating_add(raw_size.unwrap_or(0));
        let owner_uid = meta.owner_uid();
        let owner_gid = meta.owner_gid();
        let owner_user_name = meta.owner_user_name();
        let owner_group_name = meta.owner_group_name();
        let indexed = IndexedEntry {
            dto: ArchiveEntryDto {
                id: String::new(),
                parent_id: None,
                name: entry_name(&path),
                path: path.clone(),
                kind,
                original_bytes: raw_size,
                stored_bytes: Some(meta.compressed_size() as u64),
                compression: Some(compression),
                encryption: Some(encryption),
                modified_at: meta.modified().map(|value| value.whole_seconds()),
                has_children: false,
            },
            created_at: meta.created().map(|value| value.whole_seconds()),
            accessed_at: meta.accessed().map(|value| value.whole_seconds()),
            permission: meta
                .permission_mode()
                .map(|value| format!("{:04o}", value.get())),
            owner: match (owner_user_name, owner_uid) {
                (Some(name), Some(id)) if !name.as_str().is_empty() => {
                    Some(format!("{} ({})", name.as_str(), id.get()))
                }
                (Some(name), _) if !name.as_str().is_empty() => Some(name.as_str().to_string()),
                (_, Some(id)) => Some(id.get().to_string()),
                _ => None,
            },
            group: match (owner_group_name, owner_gid) {
                (Some(name), Some(id)) if !name.as_str().is_empty() => {
                    Some(format!("{} ({})", name.as_str(), id.get()))
                }
                (Some(name), _) if !name.as_str().is_empty() => Some(name.as_str().to_string()),
                (_, Some(id)) => Some(id.get().to_string()),
                _ => None,
            },
            xattr_count: entry.metadata().xattrs().len(),
        };
        let is_directory = indexed.dto.kind == "directory";
        if let Some(previous) = raw_entries.insert(path, indexed) {
            if !is_directory || previous.dto.kind != "directory" {
                return Err(ambiguous_entry_paths());
            }
        }
    }

    if archive.has_next_archive() {
        return Err(AppErrorDto::split_archive());
    }
    let entries = finalize_hierarchy(raw_entries)?;
    let display_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("archive.pna")
        .to_string();
    let summary = ArchiveSummary {
        handle: handle.to_string(),
        path: path.to_string_lossy().into_owned(),
        display_name,
        entry_count: actual_entry_count,
        original_bytes,
        stored_bytes: metadata.len(),
        compression_methods,
        encryption_methods,
        solid,
        file_modified_at: metadata.modified().ok().and_then(system_time_to_unix),
    };
    Ok((summary, entries))
}

fn scan_archive(path: &Path) -> Result<(bool, bool, Vec<String>, Vec<String>), AppErrorDto> {
    let file = fs::File::open(path).map_err(map_open_error)?;
    let mut archive =
        crate::utils::read_first_volume(file).map_err(|e| map_archive_error(e, false))?;
    let mut encrypted = false;
    let mut solid = false;
    let mut compression = Vec::new();
    let mut encryption = Vec::new();
    for entry in archive.entries() {
        match entry.map_err(|error| map_archive_error(error, false))? {
            ReadEntry::Normal(entry) => {
                let compression_name = compression_name(entry.compression()).to_string();
                let encryption_name = encryption_name(entry.encryption()).to_string();
                push_unique(&mut compression, &compression_name);
                if entry.encryption() != Encryption::NO {
                    encrypted = true;
                    push_unique(&mut encryption, &encryption_name);
                }
            }
            ReadEntry::Solid(entry) => {
                solid = true;
                let compression_name = compression_name(entry.compression()).to_string();
                let encryption_name = encryption_name(entry.encryption()).to_string();
                push_unique(&mut compression, &compression_name);
                if entry.encryption() != Encryption::NO {
                    encrypted = true;
                    push_unique(&mut encryption, &encryption_name);
                }
            }
        }
    }
    if archive.has_next_archive() {
        return Err(AppErrorDto::split_archive());
    }
    if encryption.is_empty() {
        encryption.push("None".to_string());
    }
    Ok((encrypted, solid, compression, encryption))
}

fn validate_entry_password(
    entry: &libpna::NormalEntry,
    password: Option<&str>,
) -> Result<(), AppErrorDto> {
    let digest_type = libpna::ChunkType::private(crate::operations::PLAINTEXT_DIGEST_CHUNK_BYTES)
        .expect("the PNA GUI digest chunk type is valid");
    let expected_digest = entry
        .extra_chunks()
        .iter()
        .find(|chunk| chunk.ty() == digest_type)
        .map(|chunk| chunk.data());
    if expected_digest.is_none() && entry.header().compression() == Compression::NO {
        // Store encryption has no decompressor failure that can distinguish a
        // correct password from plausible garbage. Refuse plaintext unless an
        // integrity digest makes password verification deterministic.
        return Err(AppErrorDto::new(
            "ENCRYPTED_DATA_UNVERIFIABLE",
            "This encrypted entry has no integrity information, so its contents cannot be verified safely.",
            false,
        )
        .with_action("Recreate the archive with integrity metadata before opening its contents."));
    }
    let mut reader = entry
        .reader(ReadOptions::with_password(password))
        .map_err(|error| map_archive_error(error, true))?;
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|error| map_archive_error(error, true))?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    if expected_digest.is_some_and(|expected| digest.finalize().as_slice() != expected) {
        return Err(map_archive_error(
            io::Error::new(io::ErrorKind::InvalidData, "plaintext digest mismatch"),
            true,
        ));
    }
    Ok(())
}

fn preview_entry(
    session: &ArchiveSession,
    indexed: &IndexedEntry,
    limit: usize,
) -> Result<PreviewDescriptor, AppErrorDto> {
    let byte_count = indexed.dto.original_bytes.unwrap_or(0);
    if indexed.dto.kind != "file" {
        return Ok(PreviewDescriptor {
            kind: "unsupported",
            text: None,
            byte_count,
            truncated: false,
            message_code: Some("SELECT_FILE"),
        });
    }
    if !is_text_preview(&indexed.dto.name) {
        return Ok(PreviewDescriptor {
            kind: "unsupported",
            text: None,
            byte_count,
            truncated: false,
            message_code: Some("UNSUPPORTED_TYPE"),
        });
    }

    let file = fs::File::open(&session.path).map_err(map_open_error)?;
    let mut archive =
        crate::utils::read_single_archive(file).map_err(|e| map_archive_error(e, false))?;
    for entry in archive.entries_with_options(&ReadOptions::with_password(
        session.password.as_deref().map(str::as_bytes),
    )) {
        let entry = entry.map_err(|error| map_archive_error(error, session.password.is_some()))?;
        if entry.header().path().as_str() != indexed.dto.path {
            continue;
        }
        let reader = entry
            .reader(ReadOptions::with_password(session.password.as_deref()))
            .map_err(|error| map_archive_error(error, session.password.is_some()))?;
        let mut bytes = Vec::with_capacity(limit.min(byte_count as usize));
        reader
            .take((limit + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|error| map_archive_error(error, session.password.is_some()))?;
        let truncated = bytes.len() > limit;
        bytes.truncate(limit);
        if bytes.contains(&0) {
            return Ok(PreviewDescriptor {
                kind: "unsupported",
                text: None,
                byte_count,
                truncated,
                message_code: Some("BINARY_DATA"),
            });
        }
        return Ok(PreviewDescriptor {
            kind: "text",
            text: Some(String::from_utf8_lossy(&bytes).into_owned()),
            byte_count,
            truncated,
            message_code: truncated.then_some("TRUNCATED"),
        });
    }
    Err(AppErrorDto::new(
        "PATH_NOT_FOUND",
        "The selected item was not found in the archive.",
        true,
    ))
}

fn ambiguous_entry_paths() -> AppErrorDto {
    AppErrorDto::new(
        "AMBIGUOUS_ENTRY_PATHS",
        "Opening archives with duplicate non-directory paths or a non-directory entry used as a folder is not supported.",
        false,
    )
}

fn finalize_hierarchy(
    mut entries: BTreeMap<String, IndexedEntry>,
) -> Result<Vec<IndexedEntry>, AppErrorDto> {
    let mut parents = HashSet::new();
    for path in entries.keys() {
        for parent in std::iter::successors(parent_path(path), |path| parent_path(path)) {
            if !parents.insert(parent.to_string()) {
                break;
            }
        }
    }
    for parent in &parents {
        let folder = entries
            .entry(parent.clone())
            .or_insert_with(|| IndexedEntry {
                dto: ArchiveEntryDto {
                    id: String::new(),
                    parent_id: None,
                    path: parent.to_string(),
                    name: entry_name(parent),
                    kind: "directory".to_string(),
                    original_bytes: None,
                    stored_bytes: None,
                    compression: None,
                    encryption: None,
                    modified_at: None,
                    has_children: true,
                },
                created_at: None,
                accessed_at: None,
                permission: None,
                owner: None,
                group: None,
                xattr_count: 0,
            });
        if folder.dto.kind != "directory" {
            return Err(ambiguous_entry_paths());
        }
    }
    let ids = entries
        .keys()
        .enumerate()
        .map(|(index, path)| (path.clone(), format!("entry-{index}")))
        .collect::<HashMap<_, _>>();
    Ok(entries
        .into_iter()
        .map(|(path, mut entry)| {
            entry.dto.id = ids[&path].clone();
            entry.dto.parent_id = parent_path(&path).and_then(|parent| ids.get(parent).cloned());
            entry.dto.has_children = parents.contains(&path);
            entry
        })
        .collect())
}

fn page(
    mut items: Vec<IndexedEntry>,
    cursor: Option<String>,
    limit: Option<usize>,
    sort: Option<SortSpec>,
) -> ArchiveEntryPage {
    sort_entries(&mut items, sort.as_ref());
    let total_count = items.len();
    let start = cursor
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0)
        .min(total_count);
    let limit = limit.unwrap_or(DEFAULT_PAGE_SIZE).clamp(1, MAX_PAGE_SIZE);
    let end = start.saturating_add(limit).min(total_count);
    ArchiveEntryPage {
        items: items[start..end]
            .iter()
            .map(|entry| entry.dto.clone())
            .collect(),
        next_cursor: (end < total_count).then(|| end.to_string()),
        total_count,
    }
}

fn sort_entries(items: &mut [IndexedEntry], sort: Option<&SortSpec>) {
    let field = sort
        .and_then(|value| value.field.as_deref())
        .unwrap_or("name");
    let descending = sort
        .and_then(|value| value.direction.as_deref())
        .is_some_and(|value| value.eq_ignore_ascii_case("desc"));
    items.sort_by(|left, right| {
        let directories = (left.dto.kind != "directory").cmp(&(right.dto.kind != "directory"));
        let mut compared = match field {
            "originalBytes" => left.dto.original_bytes.cmp(&right.dto.original_bytes),
            "storedBytes" => left.dto.stored_bytes.cmp(&right.dto.stored_bytes),
            "modifiedAt" => left.dto.modified_at.cmp(&right.dto.modified_at),
            "kind" => left.dto.kind.cmp(&right.dto.kind),
            _ => left
                .dto
                .name
                .to_lowercase()
                .cmp(&right.dto.name.to_lowercase()),
        };
        if descending {
            compared = compared.reverse();
        }
        directories.then(compared)
    });
}

fn matches_filter(entry: &IndexedEntry, filter: Option<&EntryFilter>) -> bool {
    filter
        .and_then(|value| value.kinds.as_ref())
        .is_none_or(|kinds| kinds.is_empty() || kinds.contains(&entry.dto.kind))
}

fn find_entry<'a>(
    session: &'a ArchiveSession,
    entry_id: &str,
) -> Result<&'a IndexedEntry, AppErrorDto> {
    session
        .entries
        .iter()
        .find(|entry| entry.dto.id == entry_id)
        .ok_or_else(|| AppErrorDto::new("PATH_NOT_FOUND", "The selected item was not found.", true))
}

fn persist_recent(path: &Path, recent: &[ArchiveRecent]) -> Result<(), AppErrorDto> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| AppErrorDto::internal())?;
    }
    let bytes = serde_json::to_vec_pretty(recent).map_err(|_| AppErrorDto::internal())?;
    fs::write(path, bytes).map_err(|_| AppErrorDto::internal())
}

fn map_open_error(error: io::Error) -> AppErrorDto {
    match error.kind() {
        io::ErrorKind::NotFound => AppErrorDto::new(
            "PATH_NOT_FOUND",
            "The archive location was not found.",
            true,
        )
        .with_action("Check the location or choose the archive again."),
        io::ErrorKind::PermissionDenied => AppErrorDto::new(
            "PERMISSION_DENIED",
            "You do not have permission to read this archive.",
            true,
        ),
        _ => AppErrorDto::new("IO_ERROR", "The archive could not be read.", true),
    }
}

fn map_archive_error(error: io::Error, password_supplied: bool) -> AppErrorDto {
    if error
        .get_ref()
        .is_some_and(|e| e.is::<crate::utils::SplitArchive>())
    {
        AppErrorDto::split_archive()
    } else if password_supplied {
        AppErrorDto::new(
            "WRONG_PASSWORD",
            "The password is incorrect or the encrypted data could not be read.",
            true,
        )
        .with_action("Check the password and try again.")
    } else {
        AppErrorDto::new(
            "ARCHIVE_CORRUPT",
            "This is not a readable PNA archive, or its data is damaged.",
            false,
        )
    }
}

fn compression_name(value: Compression) -> &'static str {
    match value {
        Compression::NO => "Store",
        Compression::DEFLATE => "Deflate",
        Compression::ZSTANDARD => "Zstandard",
        Compression::XZ => "XZ",
        value if value.is_reserved() || value.is_private() => "Unknown",
        _ => "Unknown",
    }
}

fn encryption_name(value: Encryption) -> &'static str {
    match value {
        Encryption::NO => "None",
        Encryption::AES => "AES",
        Encryption::CAMELLIA => "Camellia",
        value if value.is_reserved() || value.is_private() => "Unknown",
        _ => "Unknown",
    }
}

fn kind_name(value: DataKind) -> &'static str {
    match value {
        DataKind::FILE => "file",
        DataKind::DIRECTORY => "directory",
        DataKind::SYMBOLIC_LINK => "symlink",
        DataKind::HARD_LINK => "hardlink",
        value if value.is_reserved() || value.is_private() => "unknown",
        _ => "unknown",
    }
}

fn entry_name(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_string()
}

fn parent_path(path: &str) -> Option<&str> {
    path.rsplit_once('/').map(|(parent, _)| parent)
}

fn push_unique(values: &mut Vec<String>, value: &str) {
    if !values.iter().any(|candidate| candidate == value) {
        values.push(value.to_string());
    }
}

fn u128_to_u64(value: u128) -> Option<u64> {
    u64::try_from(value).ok()
}

fn unix_now() -> i64 {
    system_time_to_unix(SystemTime::now()).unwrap_or_default()
}

fn system_time_to_unix(value: SystemTime) -> Option<i64> {
    value
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_secs()).ok())
}

fn is_text_preview(name: &str) -> bool {
    let extension = Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_lowercase();
    matches!(
        extension.as_str(),
        "txt"
            | "md"
            | "markdown"
            | "json"
            | "toml"
            | "yaml"
            | "yml"
            | "xml"
            | "csv"
            | "log"
            | "rs"
            | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "css"
            | "html"
            | "htm"
            | "svg"
            | "sh"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::process::Command;

    use libpna::{Archive, DirEntryBuilder, EntryName, FileEntryBuilder, WriteOptions};
    use sha2::Digest;
    use tempfile::tempdir;

    #[test]
    fn hierarchy_adds_implicit_directories() {
        // BE-INDEX-IMPLICIT-DIRS, BE-INDEX-PARENT-IDS, BE-INDEX-HAS-CHILDREN
        let entry = indexed("docs/specs/readme.md", "file", None, None, None);
        let entries =
            finalize_hierarchy(BTreeMap::from([(entry.dto.path.clone(), entry)])).unwrap();
        let docs = entries
            .iter()
            .find(|entry| entry.dto.path == "docs")
            .unwrap();
        let specs = entries
            .iter()
            .find(|entry| entry.dto.path == "docs/specs")
            .unwrap();
        let trail = folder_trail(&entries, parent_path("docs/specs/readme.md"));
        assert_eq!(
            trail
                .iter()
                .map(|folder| (&folder.id, &folder.name))
                .collect::<Vec<_>>(),
            [
                (&docs.dto.id, &docs.dto.name),
                (&specs.dto.id, &specs.dto.name)
            ],
        );
        assert!(folder_trail(&entries, parent_path("docs")).is_empty());
        assert!(docs.dto.parent_id.is_none());
        assert_eq!(specs.dto.parent_id.as_deref(), Some(docs.dto.id.as_str()));
    }

    #[test]
    fn reopening_resolves_the_nearest_remaining_folder_in_the_new_index() {
        let temp = tempdir().unwrap();
        let path = temp.path().join("test.pna");
        write_entries_archive(&path, &[("docs/specs/file", Some(b"before"))]);
        let (_, before) = build_index("before", &path, None).unwrap();
        write_entries_archive(
            &path,
            &[("a", Some(b"first")), ("docs/specs/file", Some(b"after"))],
        );
        let (_, after) = build_index("after", &path, None).unwrap();
        let trail = folder_trail(&after, Some("docs/specs"));
        assert_eq!(trail.len(), 2);
        assert_ne!(trail[1].id, before[1].dto.id);
        let resolved: Vec<_> = trail
            .iter()
            .map(|folder| {
                after
                    .iter()
                    .find(|entry| entry.dto.id == folder.id)
                    .unwrap()
                    .dto
                    .path
                    .as_str()
            })
            .collect();
        assert_eq!(resolved, ["docs", "docs/specs"]);

        write_entries_archive(&path, &[("docs/specs", Some(b"file"))]);
        let (_, remaining) = build_index("remaining", &path, None).unwrap();
        let trail = folder_trail(&remaining, Some("docs/specs"));
        assert_eq!(trail.len(), 1);
        assert_eq!(trail[0].name, "docs");
        assert!(folder_trail(&remaining, Some("gone")).is_empty());
    }

    #[test]
    fn index_rejects_ambiguous_paths_regardless_of_entry_order() {
        let temp = tempdir().unwrap();
        let archive = temp.path().join("test.pna");
        let file: Option<&[u8]> = Some(b"hello");
        for entries in [
            [("same", file), ("same", Some(b"other"))],
            [("same", None), ("same", file)],
            [("same", file), ("same/child", file)],
            [("same/child", file), ("same", file)],
        ] {
            write_entries_archive(&archive, &entries);
            assert_eq!(
                build_index("test", &archive, None).unwrap_err().code,
                "AMBIGUOUS_ENTRY_PATHS"
            );
        }
        write_entries_archive(
            &archive,
            &[
                ("a", None),
                ("a/readme", file),
                ("b/readme", file),
                ("a", None),
            ],
        );
        let (summary, entries) = build_index("test", &archive, None).unwrap();
        assert_eq!(summary.entry_count, 4);
        assert_eq!(entries.len(), 4);
    }

    #[test]
    fn page_caps_requested_limit() {
        // BE-PAGE-MAX-LIMIT, BE-PAGE-NEXT-CURSOR
        let item = |index: usize| IndexedEntry {
            dto: ArchiveEntryDto {
                id: format!("entry-{index}"),
                parent_id: None,
                path: format!("{index}.txt"),
                name: format!("{index}.txt"),
                kind: "file".into(),
                original_bytes: Some(1),
                stored_bytes: Some(1),
                compression: None,
                encryption: None,
                modified_at: None,
                has_children: false,
            },
            created_at: None,
            accessed_at: None,
            permission: None,
            owner: None,
            group: None,
            xattr_count: 0,
        };
        let page = page((0..1_100).map(item).collect(), None, Some(5_000), None);
        assert_eq!(page.items.len(), MAX_PAGE_SIZE);
        assert_eq!(page.next_cursor.as_deref(), Some("1000"));
    }

    #[test]
    fn the_browser_opens_the_combined_archive_but_not_an_individual_volume() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("complete.pna");
        write_entries_archive(
            &source,
            &[("a.txt", Some(b"a")), ("b.txt", Some(&[42; 4096]))],
        );
        let count = crate::operations::split_archive(
            &crate::operations::SplitRequest {
                archive_path: source,
                output_directory: dir.path().to_owned(),
                max_part_bytes: 512,
            },
            || false,
            |_, _, _| {},
        )
        .unwrap()
        .completed_items;
        assert!(count > 1);
        let part = |i| dir.path().join(format!("complete.part{i}.pna"));
        for i in 1..=count {
            let error = build_index("test", &part(i), None).unwrap_err();
            assert_eq!(error.code, "SPLIT_ARCHIVE");
            assert!(!error.retryable);
        }
        let joined = dir.path().join("combined.pna");
        crate::operations::concat_archives(
            &crate::operations::ConcatRequest {
                parts: vec![part(count)],
                output_path: joined.clone(),
            },
            || false,
            |_, _, _| {},
        )
        .unwrap();
        assert_eq!(build_index("test", &joined, None).unwrap().0.entry_count, 2);
    }

    #[test]
    fn reads_normal_archive_and_text_preview() {
        // BE-OPEN-NORMAL, BE-INDEX-SUMMARY, BE-PREVIEW-TEXT
        let path = test_archive_path("normal");
        write_test_archive(&path, false, false);
        let (summary, entries) = build_index("test-normal", &path, None).unwrap();
        assert_eq!(summary.entry_count, 1);
        assert!(!summary.solid);
        let file = entries
            .iter()
            .find(|entry| entry.dto.path == "docs/readme.txt")
            .unwrap()
            .clone();
        let session = ArchiveSession {
            path: path.clone(),
            password: None,
            summary,
            entries,
        };
        let preview = preview_entry(&session, &file, 128).unwrap();
        assert_eq!(preview.kind, "text");
        assert_eq!(preview.text.as_deref(), Some("hello from pna"));
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn solid_encrypted_archive_requires_correct_password() {
        // BE-OPEN-SOLID, BE-OPEN-PASSWORD-REQUIRED, BE-OPEN-WRONG-PASSWORD,
        // BE-OPEN-CORRECT-PASSWORD
        let path = test_archive_path("solid-encrypted");
        write_test_archive(&path, true, true);
        assert_eq!(
            build_index("missing-password", &path, None)
                .unwrap_err()
                .code,
            "PASSWORD_REQUIRED"
        );
        assert_eq!(
            build_index("wrong-password", &path, Some("wrong"))
                .unwrap_err()
                .code,
            "WRONG_PASSWORD"
        );
        let (summary, entries) = build_index("correct-password", &path, Some("secret")).unwrap();
        assert!(summary.solid);
        assert_eq!(summary.entry_count, 1);
        assert!(entries
            .iter()
            .any(|entry| entry.dto.path == "docs/readme.txt"));
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn encrypted_archive_preview_decrypts_exact_content() {
        // BE-PREVIEW-ENCRYPTED
        let path = test_archive_path("encrypted-preview");
        write_test_archive(&path, false, true);
        let (summary, entries) = build_index("encrypted-preview", &path, Some("secret")).unwrap();
        let file = entries
            .iter()
            .find(|entry| entry.dto.path == "docs/readme.txt")
            .unwrap()
            .clone();
        let session = ArchiveSession {
            path: path.clone(),
            password: Some("secret".to_string()),
            summary,
            entries,
        };

        let preview = preview_entry(&session, &file, 128).unwrap();

        assert_eq!(preview.kind, "text");
        assert_eq!(preview.text.as_deref(), Some("hello from pna"));
        assert!(!preview.truncated);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn encrypted_stored_entry_rejects_wrong_password_before_indexing() {
        // BE-OPEN-NORMAL-WRONG-PASSWORD-INTEGRITY
        let path = test_archive_path("encrypted-stored-integrity");
        let plaintext = b"authenticated preview text";
        let file = fs::File::create(&path).unwrap();
        let mut archive = Archive::write_header(file).unwrap();
        let options = WriteOptions::builder()
            .encryption(Encryption::AES)
            .password(Some("secret"))
            .build();
        let mut entry =
            FileEntryBuilder::new_with_options(EntryName::from("docs/readme.txt"), options)
                .unwrap();
        entry.write_all(plaintext).unwrap();
        entry.add_extra_chunk(libpna::RawChunk::from_data(
            libpna::ChunkType::private(crate::operations::PLAINTEXT_DIGEST_CHUNK_BYTES).unwrap(),
            sha2::Sha256::digest(plaintext).to_vec(),
        ));
        archive.add_entry(entry.build().unwrap()).unwrap();
        archive.finalize().unwrap();

        assert_eq!(
            build_index("wrong-password", &path, Some("wrong"))
                .unwrap_err()
                .code,
            "WRONG_PASSWORD"
        );
        assert!(build_index("correct-password", &path, Some("secret")).is_ok());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn encrypted_stored_entry_without_integrity_is_not_mislabeled_as_wrong_password() {
        // BE-OPEN-ENCRYPTED-STORE-UNVERIFIABLE
        let path = test_archive_path("encrypted-stored-without-integrity");
        let file = fs::File::create(&path).unwrap();
        let mut archive = Archive::write_header(file).unwrap();
        let options = WriteOptions::builder()
            .encryption(Encryption::AES)
            .password(Some("correct"))
            .build();
        let mut entry =
            FileEntryBuilder::new_with_options(EntryName::from("legacy.txt"), options).unwrap();
        entry.write_all(b"legacy plaintext").unwrap();
        archive.add_entry(entry.build().unwrap()).unwrap();
        archive.finalize().unwrap();

        let error = build_index("legacy", &path, Some("correct")).unwrap_err();
        assert_eq!(error.code, "ENCRYPTED_DATA_UNVERIFIABLE");
        assert!(!error.retryable);
        assert!(error.message.contains("integrity"));
        assert!(!error.message.contains("password is incorrect"));
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn safe_text_preview_includes_module_source_files() {
        // BE-PREVIEW-MODULE-SOURCE
        assert!(is_text_preview("module.mjs"));
        assert!(is_text_preview("module.cjs"));
    }

    #[test]
    fn reads_archives_created_by_installed_cli() {
        if Command::new("pna").arg("--version").output().is_err() {
            return;
        }
        let repository = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("repository root");
        let normal = test_archive_path("cli-normal");
        let encrypted = test_archive_path("cli-solid-encrypted");

        let normal_status = Command::new("pna")
            .args(["create", "--overwrite", "--zstd", "--file"])
            .arg(&normal)
            .current_dir(repository)
            .arg("README.md")
            .status()
            .expect("run pna create");
        assert!(normal_status.success());

        let encrypted_status = Command::new("pna")
            .args([
                "create",
                "--overwrite",
                "--solid",
                "--zstd",
                "--aes",
                "cbc",
                "--password",
                "secret",
                "--file",
            ])
            .arg(&encrypted)
            .current_dir(repository)
            .arg("README.md")
            .status()
            .expect("run encrypted pna create");
        assert!(encrypted_status.success());

        let (normal_summary, _) = build_index("cli-normal", &normal, None).unwrap();
        let (encrypted_summary, _) =
            build_index("cli-solid-encrypted", &encrypted, Some("secret")).unwrap();
        assert_eq!(normal_summary.entry_count, 1);
        assert_eq!(encrypted_summary.entry_count, 1);
        assert!(encrypted_summary.solid);

        fs::remove_file(normal).unwrap();
        fs::remove_file(encrypted).unwrap();
    }

    #[test]
    fn paging_sorting_and_filtering_cover_boundary_states() {
        // BE-PAGE-DEFAULT, BE-PAGE-MIN-LIMIT, BE-PAGE-INVALID-CURSOR,
        // BE-PAGE-PAST-END, BE-SORT-NAME-ASC, BE-SORT-NAME-DESC,
        // BE-SORT-SIZE, BE-SORT-KIND, BE-SORT-DIRECTORIES-FIRST,
        // BE-FILTER-NONE, BE-FILTER-EMPTY, BE-FILTER-KIND
        let directory = indexed("dir", "directory", None, None, None);
        let alpha = indexed("Alpha.txt", "file", Some(2), Some(1), Some(20));
        let beta = indexed("beta.txt", "file", Some(1), Some(2), Some(10));
        let items = vec![beta.clone(), directory.clone(), alpha.clone()];

        let default_page = page(items.clone(), None, None, None);
        assert_eq!(default_page.total_count, 3);
        assert_eq!(default_page.items[0].kind, "directory");

        let min_page = page(items.clone(), None, Some(0), None);
        assert_eq!(min_page.items.len(), 1);
        let invalid = page(items.clone(), Some("bad".into()), Some(2), None);
        assert_eq!(invalid.items.len(), 2);
        let past_end = page(items.clone(), Some("999".into()), Some(2), None);
        assert!(past_end.items.is_empty());
        assert!(past_end.next_cursor.is_none());

        let asc = page(items.clone(), None, None, Some(sort("name", "asc")));
        assert_eq!(names(&asc), ["dir", "Alpha.txt", "beta.txt"]);
        let desc = page(items.clone(), None, None, Some(sort("name", "desc")));
        assert_eq!(names(&desc), ["dir", "beta.txt", "Alpha.txt"]);
        let size = page(
            items.clone(),
            None,
            None,
            Some(sort("originalBytes", "asc")),
        );
        assert_eq!(names(&size), ["dir", "beta.txt", "Alpha.txt"]);
        let kind = page(items.clone(), None, None, Some(sort("kind", "asc")));
        assert_eq!(kind.items[0].kind, "directory");

        assert!(items.iter().all(|item| matches_filter(item, None)));
        let empty_filter = EntryFilter {
            kinds: Some(Vec::new()),
        };
        assert!(items
            .iter()
            .all(|item| matches_filter(item, Some(&empty_filter))));
        let files_only = EntryFilter {
            kinds: Some(vec!["file".into()]),
        };
        assert_eq!(
            items
                .iter()
                .filter(|item| matches_filter(item, Some(&files_only)))
                .count(),
            2
        );
    }

    #[test]
    fn preview_covers_non_file_unsupported_binary_and_truncated_states() {
        // BE-PREVIEW-NON-FILE, BE-PREVIEW-UNSUPPORTED-TYPE,
        // BE-PREVIEW-BINARY, BE-PREVIEW-TRUNCATED, BE-PREVIEW-NOT-FOUND
        let temp = tempdir().unwrap();
        let path = temp.path().join("preview.pna");
        write_entries_archive(
            &path,
            &[
                ("folder", None),
                ("image.png", Some(b"png")),
                ("binary.txt", Some(b"a\0b")),
                ("long.txt", Some(b"abcdef")),
            ],
        );
        let (summary, entries) = build_index("preview", &path, None).unwrap();
        let session = ArchiveSession {
            path,
            password: None,
            summary,
            entries: entries.clone(),
        };
        let by_path = |path: &str| entries.iter().find(|entry| entry.dto.path == path).unwrap();

        assert_eq!(
            preview_entry(&session, by_path("folder"), 4)
                .unwrap()
                .message_code,
            Some("SELECT_FILE")
        );
        assert_eq!(
            preview_entry(&session, by_path("image.png"), 4)
                .unwrap()
                .message_code,
            Some("UNSUPPORTED_TYPE")
        );
        assert_eq!(
            preview_entry(&session, by_path("binary.txt"), 4)
                .unwrap()
                .message_code,
            Some("BINARY_DATA")
        );
        let truncated = preview_entry(&session, by_path("long.txt"), 3).unwrap();
        assert!(truncated.truncated);
        assert_eq!(truncated.text.as_deref(), Some("abc"));
        assert_eq!(truncated.message_code, Some("TRUNCATED"));

        let missing = indexed("missing.txt", "file", Some(1), Some(1), None);
        assert_eq!(
            preview_entry(&session, &missing, 4).unwrap_err().code,
            "PATH_NOT_FOUND"
        );
    }

    #[test]
    fn recent_items_are_loaded_deduplicated_capped_and_persisted_atomically() {
        // BE-RECENT-EMPTY, BE-RECENT-LOAD, BE-RECENT-DEDUPE,
        // BE-RECENT-CAP, BE-RECENT-PERSIST, BE-RECENT-PERSIST-FAILURE
        let temp = tempdir().unwrap();
        let recent_path = temp.path().join("state/recent.json");
        let state = ReaderState::new(recent_path.clone());
        assert!(state.recent.lock().unwrap().is_empty());

        for index in 0..12 {
            state.remember(&summary(&format!("/{index}.pna"))).unwrap();
        }
        state.remember(&summary("/11.pna")).unwrap();
        let recent = state.recent.lock().unwrap().clone();
        assert_eq!(recent.len(), MAX_RECENT_ITEMS);
        assert_eq!(recent[0].path, "/11.pna");
        assert_eq!(
            recent.iter().filter(|item| item.path == "/11.pna").count(),
            1
        );
        assert_eq!(
            ReaderState::new(recent_path).recent.lock().unwrap().len(),
            10
        );

        let impossible = ReaderState::new(temp.path().join("file/recent.json"));
        fs::write(temp.path().join("file"), b"not a directory").unwrap();
        assert_eq!(
            impossible
                .remember(&summary("/failure.pna"))
                .unwrap_err()
                .code,
            "INTERNAL_ERROR"
        );
        assert!(impossible.recent.lock().unwrap().is_empty());
    }

    #[test]
    fn opened_archive_remains_available_when_recents_cannot_be_saved() {
        let temp = tempdir().unwrap();
        let archive = temp.path().join("test.pna");
        write_entries_archive(&archive, &[("file", Some(b"contents"))]);
        let state = ReaderState::new(archive.join("recent.json"));
        let (summary, entries) = build_index("test", &archive, None).unwrap();
        let opened = state
            .register_session(
                ArchiveSession {
                    path: archive,
                    password: None,
                    summary,
                    entries,
                },
                None,
            )
            .unwrap();
        let session = state.session(&opened.handle).unwrap();
        assert_eq!(session.entries[0].dto.path, "file");
        assert!(state.recent.lock().unwrap().is_empty());
    }

    #[test]
    fn created_archive_is_remembered_without_opening_and_survives_restart() {
        // BE-UX-CREATE-RESULT-RECENT
        let temp = tempdir().unwrap();
        let archive_path = temp.path().join("created-result.pna");
        fs::write(&archive_path, b"created archive bytes").unwrap();
        let recent_path = temp.path().join("state/recent.json");
        let state = ReaderState::new(recent_path.clone());

        state.remember_created(&archive_path, 7).unwrap();

        let reopened = ReaderState::new(recent_path);
        let recent = reopened.recent.lock().unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].path, archive_path.to_string_lossy());
        assert_eq!(recent[0].display_name, "created-result.pna");
        assert_eq!(recent[0].entry_count, 7);
        assert_eq!(recent[0].stored_bytes, 21);
    }

    #[test]
    fn open_and_archive_error_mapping_covers_public_error_states() {
        // BE-ERROR-NOT-FOUND, BE-ERROR-PERMISSION, BE-ERROR-IO,
        // BE-ERROR-CORRUPT, BE-ERROR-WRONG-PASSWORD, BE-OPEN-DIRECTORY
        assert_eq!(
            map_open_error(io::Error::from(io::ErrorKind::NotFound)).code,
            "PATH_NOT_FOUND"
        );
        assert_eq!(
            map_open_error(io::Error::from(io::ErrorKind::PermissionDenied)).code,
            "PERMISSION_DENIED"
        );
        assert_eq!(
            map_open_error(io::Error::from(io::ErrorKind::Other)).code,
            "IO_ERROR"
        );
        assert_eq!(
            map_archive_error(io::Error::from(io::ErrorKind::InvalidData), false).code,
            "ARCHIVE_CORRUPT"
        );
        assert_eq!(
            map_archive_error(io::Error::from(io::ErrorKind::InvalidData), true).code,
            "WRONG_PASSWORD"
        );
        let temp = tempdir().unwrap();
        assert_eq!(
            build_index("directory", temp.path(), None)
                .unwrap_err()
                .code,
            "INVALID_ARGUMENT"
        );
    }

    #[test]
    fn domain_value_mappings_cover_supported_states() {
        // BE-KIND-FILE, BE-KIND-DIRECTORY, BE-KIND-SYMLINK, BE-KIND-HARDLINK,
        // BE-COMPRESSION-STORE, BE-COMPRESSION-DEFLATE,
        // BE-COMPRESSION-ZSTD, BE-COMPRESSION-XZ,
        // BE-ENCRYPTION-NONE, BE-ENCRYPTION-AES, BE-ENCRYPTION-CAMELLIA,
        // BE-TEXT-PREVIEW-SUPPORTED, BE-TEXT-PREVIEW-UNSUPPORTED
        assert_eq!(kind_name(DataKind::FILE), "file");
        assert_eq!(kind_name(DataKind::DIRECTORY), "directory");
        assert_eq!(kind_name(DataKind::SYMBOLIC_LINK), "symlink");
        assert_eq!(kind_name(DataKind::HARD_LINK), "hardlink");
        assert_eq!(compression_name(Compression::NO), "Store");
        assert_eq!(compression_name(Compression::DEFLATE), "Deflate");
        assert_eq!(compression_name(Compression::ZSTANDARD), "Zstandard");
        assert_eq!(compression_name(Compression::XZ), "XZ");
        assert_eq!(encryption_name(Encryption::NO), "None");
        assert_eq!(encryption_name(Encryption::AES), "AES");
        assert_eq!(encryption_name(Encryption::CAMELLIA), "Camellia");
        assert_eq!(kind_name(DataKind::from_byte(4)), "unknown");
        assert_eq!(kind_name(DataKind::new_private(128).unwrap()), "unknown");
        assert_eq!(compression_name(Compression::from_byte(3)), "Unknown");
        assert_eq!(
            compression_name(Compression::new_private(128).unwrap()),
            "Unknown"
        );
        assert_eq!(encryption_name(Encryption::from_byte(3)), "Unknown");
        assert_eq!(
            encryption_name(Encryption::new_private(128).unwrap()),
            "Unknown"
        );
        assert!(is_text_preview("README.MD"));
        assert!(!is_text_preview("photo.png"));
    }

    fn indexed(
        name: &str,
        kind: &str,
        original_bytes: Option<u64>,
        stored_bytes: Option<u64>,
        modified_at: Option<i64>,
    ) -> IndexedEntry {
        IndexedEntry {
            dto: ArchiveEntryDto {
                id: format!("entry-{name}"),
                parent_id: None,
                path: name.into(),
                name: name.into(),
                kind: kind.into(),
                original_bytes,
                stored_bytes,
                compression: None,
                encryption: None,
                modified_at,
                has_children: false,
            },
            created_at: None,
            accessed_at: None,
            permission: None,
            owner: None,
            group: None,
            xattr_count: 0,
        }
    }

    fn sort(field: &str, direction: &str) -> SortSpec {
        SortSpec {
            field: Some(field.into()),
            direction: Some(direction.into()),
        }
    }

    fn names(page: &ArchiveEntryPage) -> Vec<&str> {
        page.items.iter().map(|item| item.name.as_str()).collect()
    }

    fn summary(path: &str) -> ArchiveSummary {
        ArchiveSummary {
            handle: "test".into(),
            path: path.into(),
            display_name: entry_name(path),
            entry_count: 1,
            original_bytes: 1,
            stored_bytes: 1,
            compression_methods: vec!["Store".into()],
            encryption_methods: vec!["None".into()],
            solid: false,
            file_modified_at: None,
        }
    }

    fn write_entries_archive(path: &Path, entries: &[(&str, Option<&[u8]>)]) {
        let file = fs::File::create(path).unwrap();
        let mut archive = Archive::write_header(file).unwrap();
        for (name, content) in entries {
            let entry = if let Some(content) = content {
                let mut builder = FileEntryBuilder::new_with_options(
                    EntryName::from(*name),
                    WriteOptions::store(),
                )
                .unwrap();
                builder.write_all(content).unwrap();
                builder.build().unwrap()
            } else {
                DirEntryBuilder::new(EntryName::from(*name))
                    .build()
                    .unwrap()
            };
            archive.add_entry(entry).unwrap();
        }
        archive.finalize().unwrap();
    }

    fn test_archive_path(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "pna-gui-reader-{label}-{}-{}.pna",
            std::process::id(),
            unix_now()
        ))
    }

    fn write_test_archive(path: &Path, solid: bool, encrypted: bool) {
        let file = fs::File::create(path).unwrap();
        let mut options = WriteOptions::builder();
        options.compression(Compression::ZSTANDARD);
        if encrypted {
            options.encryption(Encryption::AES).password(Some("secret"));
        }
        if solid {
            let mut archive = Archive::write_solid_header(file, options.build()).unwrap();
            let mut entry = FileEntryBuilder::new_with_options(
                EntryName::from("docs/readme.txt"),
                WriteOptions::store(),
            )
            .unwrap();
            entry.write_all(b"hello from pna").unwrap();
            archive.add_entry(entry.build().unwrap()).unwrap();
            archive.finalize().unwrap();
        } else {
            let mut archive = Archive::write_header(file).unwrap();
            let mut entry = FileEntryBuilder::new_with_options(
                EntryName::from("docs/readme.txt"),
                options.build(),
            )
            .unwrap();
            entry.write_all(b"hello from pna").unwrap();
            archive.add_entry(entry.build().unwrap()).unwrap();
            archive.finalize().unwrap();
        }
    }
}
