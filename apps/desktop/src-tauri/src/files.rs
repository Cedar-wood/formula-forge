use crate::{
    database::{Database, DocumentRecord, ZfigPackageRecord},
    error::{AppError, AppResult},
    time::unix_time_ms,
    zfig::validate_zfig,
};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

const MAX_PDF_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_ZFIG_BYTES: u64 = 512 * 1024 * 1024;
const COPY_BUFFER_BYTES: usize = 1024 * 1024;

pub struct AppFileStore {
    documents: PathBuf,
    zfig_inbox: PathBuf,
}

impl AppFileStore {
    pub fn new(data_root: &Path) -> AppResult<Self> {
        let documents = data_root.join("documents");
        let zfig_inbox = data_root.join("handoff").join("inbox");
        fs::create_dir_all(&documents)?;
        fs::create_dir_all(&zfig_inbox)?;
        Ok(Self {
            documents: documents.canonicalize()?,
            zfig_inbox: zfig_inbox.canonicalize()?,
        })
    }

    pub fn import_pdf(&self, database: &Database, selected: &Path) -> AppResult<DocumentRecord> {
        assert_extension(selected, "pdf")?;
        let source = selected.canonicalize()?;
        let original_name = display_filename(&source, "document.pdf");
        let id = Uuid::new_v4().to_string();
        let stored_name = format!("{id}.pdf");
        let partial = self.documents.join(format!("{id}.partial"));
        let target = self.documents.join(&stored_name);
        let copied = copy_and_hash(&source, &partial, MAX_PDF_BYTES)?;

        if !looks_like_pdf(&copied.prefix) {
            cleanup(&partial);
            return Err(AppError::InvalidInput("所选文件没有有效的 PDF 文件头"));
        }
        match database.find_document_by_sha256(&copied.sha256) {
            Ok(Some(existing)) => {
                cleanup(&partial);
                return Ok(existing);
            }
            Ok(None) => {}
            Err(error) => {
                cleanup(&partial);
                return Err(error);
            }
        }

        let imported_at_ms = match unix_time_ms() {
            Ok(value) => value,
            Err(error) => {
                cleanup(&partial);
                return Err(error);
            }
        };
        let record = DocumentRecord {
            id,
            imported_at_ms,
            original_name,
            sha256: copied.sha256,
            size_bytes: copied.size,
            stored_name,
        };
        if let Err(error) = fs::rename(&partial, &target) {
            cleanup(&partial);
            return Err(error.into());
        }
        if let Err(error) = database.insert_document(&record) {
            cleanup(&target);
            return Err(error);
        }
        Ok(record)
    }

    pub fn import_zfig(
        &self,
        database: &Database,
        selected: &Path,
    ) -> AppResult<ZfigPackageRecord> {
        assert_extension(selected, "zfig")?;
        let source = selected.canonicalize()?;
        let id = Uuid::new_v4().to_string();
        let stored_name = format!("{id}.zfig");
        let partial = self.zfig_inbox.join(format!("{id}.partial"));
        let target = self.zfig_inbox.join(&stored_name);
        let copied = copy_and_hash(&source, &partial, MAX_ZFIG_BYTES)?;
        let summary = match validate_zfig(&partial) {
            Ok(value) => value,
            Err(error) => {
                cleanup(&partial);
                return Err(error);
            }
        };
        match database.find_zfig_by_sha256(&copied.sha256) {
            Ok(Some(existing)) => {
                cleanup(&partial);
                return Ok(existing);
            }
            Ok(None) => {}
            Err(error) => {
                cleanup(&partial);
                return Err(error);
            }
        }

        let imported_at_ms = match unix_time_ms() {
            Ok(value) => value,
            Err(error) => {
                cleanup(&partial);
                return Err(error);
            }
        };
        let record = ZfigPackageRecord {
            direction: "import",
            entry_count: summary.entry_count,
            id,
            imported_at_ms,
            package_id: summary.package_id,
            purpose: summary.purpose,
            sha256: copied.sha256,
            size_bytes: copied.size,
            stored_name,
        };
        if let Err(error) = fs::rename(&partial, &target) {
            cleanup(&partial);
            return Err(error.into());
        }
        if let Err(error) = database.insert_zfig(&record) {
            cleanup(&target);
            return Err(error);
        }
        Ok(record)
    }

    pub fn export_zfig(
        &self,
        database: &Database,
        id: &str,
        selected_destination: &Path,
    ) -> AppResult<()> {
        validate_generated_id(id)?;
        let record = database.get_zfig(id)?.ok_or(AppError::NotFound)?;
        validate_stored_name(&record.stored_name, "zfig")?;
        let source = self.zfig_inbox.join(&record.stored_name);
        validate_zfig(&source)?;
        let destination = with_required_extension(selected_destination, "zfig");
        if destination.exists() {
            return Err(AppError::DestinationExists);
        }
        let result = copy_owned_file(&source, &destination);
        if result.is_err() {
            cleanup(&destination);
        }
        result
    }
}

struct CopiedFile {
    prefix: Vec<u8>,
    sha256: String,
    size: u64,
}

fn copy_and_hash(source: &Path, destination: &Path, maximum: u64) -> AppResult<CopiedFile> {
    let mut input = File::open(source)?;
    let metadata = input.metadata()?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Err(AppError::InvalidInput("必须选择非空的普通文件"));
    }
    if metadata.len() > maximum {
        return Err(AppError::InvalidInput("所选文件超过大小限制"));
    }
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)?;
    let mut hasher = Sha256::new();
    let mut prefix = Vec::with_capacity(1024);
    let mut buffer = vec![0_u8; COPY_BUFFER_BYTES];
    let mut total = 0_u64;

    let result: AppResult<()> = (|| {
        loop {
            let count = input.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            total = total
                .checked_add(count as u64)
                .ok_or(AppError::InvalidInput("文件大小溢出"))?;
            if total > maximum {
                return Err(AppError::InvalidInput("所选文件超过大小限制"));
            }
            if prefix.len() < 1024 {
                let remaining = 1024 - prefix.len();
                prefix.extend_from_slice(&buffer[..count.min(remaining)]);
            }
            hasher.update(&buffer[..count]);
            output.write_all(&buffer[..count])?;
        }
        output.sync_all()?;
        Ok(())
    })();
    if let Err(error) = result {
        drop(output);
        cleanup(destination);
        return Err(error);
    }
    if total != metadata.len() {
        drop(output);
        cleanup(destination);
        return Err(AppError::InvalidInput("文件在导入过程中发生变化"));
    }
    Ok(CopiedFile {
        prefix,
        sha256: format!("{:x}", hasher.finalize()),
        size: total,
    })
}

fn copy_owned_file(source: &Path, destination: &Path) -> AppResult<()> {
    let mut input = File::open(source)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)?;
    std::io::copy(&mut input, &mut output)?;
    output.sync_all()?;
    Ok(())
}

fn looks_like_pdf(prefix: &[u8]) -> bool {
    prefix.windows(5).any(|window| window == b"%PDF-")
}

fn assert_extension(path: &Path, expected: &str) -> AppResult<()> {
    let matches = path
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|value| value.eq_ignore_ascii_case(expected));
    if matches {
        Ok(())
    } else {
        Err(AppError::InvalidInput("文件扩展名不受支持"))
    }
}

fn with_required_extension(path: &Path, extension: &str) -> PathBuf {
    if path
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|value| value.eq_ignore_ascii_case(extension))
    {
        path.to_path_buf()
    } else {
        path.with_extension(extension)
    }
}

fn display_filename(path: &Path, fallback: &str) -> String {
    let value = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| fallback.to_owned());
    let cleaned: String = value
        .chars()
        .filter(|value| !value.is_control())
        .take(255)
        .collect();
    if cleaned.is_empty() {
        fallback.to_owned()
    } else {
        cleaned
    }
}

fn validate_generated_id(value: &str) -> AppResult<()> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
    if valid {
        Ok(())
    } else {
        Err(AppError::InvalidInput("记录 ID 无效"))
    }
}

fn validate_stored_name(value: &str, extension: &str) -> AppResult<()> {
    validate_generated_id(value.trim_end_matches(&format!(".{extension}")))?;
    if value.ends_with(&format!(".{extension}")) {
        Ok(())
    } else {
        Err(AppError::InvalidInput("内部文件名无效"))
    }
}

fn cleanup(path: &Path) {
    let _ = fs::remove_file(path);
}
