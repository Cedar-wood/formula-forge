use crate::error::{AppError, AppResult};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};
use zip::{CompressionMethod, ZipArchive};

const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ENTRIES: usize = 5_000;
const MAX_ENTRY_BYTES: u64 = 128 * 1024 * 1024;
const MAX_CASE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const CENTRAL_SIGNATURE: u32 = 0x0201_4b50;
const END_SIGNATURE: u32 = 0x0605_4b50;
const LOCAL_SIGNATURE: u32 = 0x0403_4b50;
const UTF8_FLAG: u16 = 0x0800;
const ENCRYPTED_FLAG: u16 = 0x0001;
const DATA_DESCRIPTOR_FLAG: u16 = 0x0008;

#[derive(Debug)]
pub struct ZfigSummary {
    pub entry_count: u32,
    pub package_id: String,
    pub purpose: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    created_at: String,
    entries: Vec<ManifestEntry>,
    generator: String,
    package_id: String,
    purpose: String,
    schema_version: u32,
    sources: Vec<SourceReference>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceReference {
    document_fingerprint: String,
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestEntry {
    case_file: String,
    case_sha256: String,
    image_file: String,
    image_identity: String,
    image_sha256: String,
    page_index: u32,
    page_label: String,
    rect: [f64; 4],
    result_id: String,
    source_id: String,
    tag: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FormulaCaseProbe {
    candidates: Vec<CandidateProbe>,
    created_at: String,
    image_identity: String,
    result_id: String,
    revision: u64,
    reviews: Vec<ReviewProbe>,
    runs: Vec<IdProbe>,
    schema_version: u32,
    selected_candidate_id: Option<String>,
    status: String,
    updated_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CandidateProbe {
    id: String,
    image_identity: String,
    latex: String,
    normalized_hash: String,
    run_id: Option<String>,
    source: String,
    supersedes_candidate_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct IdProbe {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewProbe {
    candidate_id: String,
    decision: String,
    id: String,
    kind: String,
    revision_candidate_id: Option<String>,
    run_id: Option<String>,
}

pub fn validate_zfig(path: &Path) -> AppResult<ZfigSummary> {
    let archive_size = path.metadata()?.len();
    if archive_size == 0 || archive_size > MAX_ARCHIVE_BYTES {
        return Err(AppError::Zfig("压缩包大小无效"));
    }
    let central_names = inspect_central_directory(path, archive_size)?;
    let mut archive = open_archive(path)?;
    let names = inspect_entries(&mut archive)?;
    if names != central_names {
        return Err(AppError::Zfig("ZIP 中央目录名称不一致"));
    }
    if !names.contains("manifest.json") {
        return Err(AppError::Zfig("缺少 manifest.json"));
    }
    let manifest_bytes = read_entry(&mut archive, "manifest.json", MAX_MANIFEST_BYTES)?;
    let manifest: Manifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|_| AppError::Zfig("manifest JSON 无效"))?;
    validate_manifest(&manifest)?;

    let mut expected = HashSet::from(["manifest.json".to_owned()]);
    let mut identities = HashSet::new();
    for entry in &manifest.entries {
        validate_manifest_entry(entry)?;
        if !identities.insert(format!("{}:{}", entry.source_id, entry.result_id)) {
            return Err(AppError::Zfig("包含重复公式条目"));
        }
        if !expected.insert(entry.case_file.clone()) || !expected.insert(entry.image_file.clone()) {
            return Err(AppError::Zfig("多个公式引用同一文件"));
        }
        let case_bytes = read_entry(&mut archive, &entry.case_file, MAX_CASE_BYTES)?;
        let image_bytes = read_entry(&mut archive, &entry.image_file, MAX_ENTRY_BYTES)?;
        if sha256_hex(&case_bytes) != entry.case_sha256
            || sha256_hex(&image_bytes) != entry.image_sha256
        {
            return Err(AppError::Zfig("条目 SHA-256 校验失败"));
        }
        if !image_bytes.starts_with(PNG_SIGNATURE) {
            return Err(AppError::Zfig("公式图像不是 PNG"));
        }
        let formula_case: FormulaCaseProbe = serde_json::from_slice(&case_bytes)
            .map_err(|_| AppError::Zfig("公式案件 JSON 无效"))?;
        validate_formula_case(&formula_case, entry, &manifest.purpose)?;
    }
    if expected != names {
        return Err(AppError::Zfig("压缩包包含未引用文件或缺少条目文件"));
    }
    Ok(ZfigSummary {
        entry_count: u32::try_from(manifest.entries.len())
            .map_err(|_| AppError::Zfig("公式条目过多"))?,
        package_id: manifest.package_id,
        purpose: manifest.purpose,
    })
}

fn open_archive(path: &Path) -> AppResult<ZipArchive<File>> {
    let file = File::open(path)?;
    ZipArchive::new(file).map_err(|_| AppError::Zfig("ZIP 中央目录无效"))
}

#[derive(Debug)]
struct RawCentralEntry {
    compressed_size: u64,
    crc32: u32,
    flags: u16,
    local_offset: u64,
    method: u16,
    name: String,
    uncompressed_size: u64,
}

fn inspect_central_directory(path: &Path, archive_size: u64) -> AppResult<HashSet<String>> {
    if archive_size < 22 {
        return Err(AppError::Zfig("ZIP 结束记录缺失"));
    }
    let mut file = File::open(path)?;
    let tail_size = archive_size.min(22 + u16::MAX as u64) as usize;
    file.seek(SeekFrom::End(-(tail_size as i64)))?;
    let mut tail = vec![0_u8; tail_size];
    file.read_exact(&mut tail)?;
    let end_index = (0..=tail_size - 22)
        .rev()
        .find(|&index| {
            read_u32(&tail, index) == Some(END_SIGNATURE)
                && read_u16(&tail, index + 20)
                    .is_some_and(|length| index + 22 + length as usize == tail_size)
        })
        .ok_or(AppError::Zfig("ZIP 结束记录无效"))?;
    let disk = read_u16(&tail, end_index + 4).ok_or(AppError::Zfig("ZIP 结束记录截断"))?;
    let central_disk =
        read_u16(&tail, end_index + 6).ok_or(AppError::Zfig("ZIP 结束记录截断"))?;
    let disk_entries =
        read_u16(&tail, end_index + 8).ok_or(AppError::Zfig("ZIP 结束记录截断"))?;
    let entry_count =
        read_u16(&tail, end_index + 10).ok_or(AppError::Zfig("ZIP 结束记录截断"))?;
    let central_size =
        read_u32(&tail, end_index + 12).ok_or(AppError::Zfig("ZIP 结束记录截断"))? as u64;
    let central_offset =
        read_u32(&tail, end_index + 16).ok_or(AppError::Zfig("ZIP 结束记录截断"))? as u64;
    let end_offset = archive_size - tail_size as u64 + end_index as u64;
    if disk != 0
        || central_disk != 0
        || disk_entries != entry_count
        || entry_count == 0
        || entry_count == u16::MAX
        || entry_count as usize > MAX_ENTRIES
        || central_offset.checked_add(central_size) != Some(end_offset)
    {
        return Err(AppError::Zfig("不支持多卷、ZIP64 或含前置数据的 ZIP"));
    }

    file.seek(SeekFrom::Start(central_offset))?;
    let mut entries = Vec::with_capacity(entry_count as usize);
    let mut names = HashSet::with_capacity(entry_count as usize);
    let mut total_size = 0_u64;
    for _ in 0..entry_count {
        let mut header = [0_u8; 46];
        file.read_exact(&mut header)
            .map_err(|_| AppError::Zfig("ZIP 中央目录截断"))?;
        if read_u32(&header, 0) != Some(CENTRAL_SIGNATURE) {
            return Err(AppError::Zfig("ZIP 中央目录签名无效"));
        }
        let flags = read_u16(&header, 8).ok_or(AppError::Zfig("ZIP 中央目录截断"))?;
        let method = read_u16(&header, 10).ok_or(AppError::Zfig("ZIP 中央目录截断"))?;
        let crc32 = read_u32(&header, 16).ok_or(AppError::Zfig("ZIP 中央目录截断"))?;
        let compressed_size =
            read_u32(&header, 20).ok_or(AppError::Zfig("ZIP 中央目录截断"))? as u64;
        let uncompressed_size =
            read_u32(&header, 24).ok_or(AppError::Zfig("ZIP 中央目录截断"))? as u64;
        let name_length =
            read_u16(&header, 28).ok_or(AppError::Zfig("ZIP 中央目录截断"))? as usize;
        let extra_length =
            read_u16(&header, 30).ok_or(AppError::Zfig("ZIP 中央目录截断"))? as u64;
        let comment_length =
            read_u16(&header, 32).ok_or(AppError::Zfig("ZIP 中央目录截断"))? as u64;
        let start_disk =
            read_u16(&header, 34).ok_or(AppError::Zfig("ZIP 中央目录截断"))?;
        let local_offset =
            read_u32(&header, 42).ok_or(AppError::Zfig("ZIP 中央目录截断"))? as u64;
        if flags & (ENCRYPTED_FLAG | DATA_DESCRIPTOR_FLAG) != 0
            || flags & UTF8_FLAG == 0
            || !matches!(method, 0 | 8)
            || start_disk != 0
            || name_length == 0
            || uncompressed_size > MAX_ENTRY_BYTES
        {
            return Err(AppError::Zfig("ZIP 条目编码、加密或压缩设置无效"));
        }
        let mut name_bytes = vec![0_u8; name_length];
        file.read_exact(&mut name_bytes)
            .map_err(|_| AppError::Zfig("ZIP 文件名截断"))?;
        let name = String::from_utf8(name_bytes)
            .map_err(|_| AppError::Zfig("ZIP 文件名不是 UTF-8"))?;
        validate_archive_path(&name)?;
        if !names.insert(name.clone()) {
            return Err(AppError::Zfig("ZIP 包含重复条目"));
        }
        let skip = i64::try_from(extra_length + comment_length)
            .map_err(|_| AppError::Zfig("ZIP 目录字段过大"))?;
        file.seek(SeekFrom::Current(skip))?;
        total_size = total_size
            .checked_add(uncompressed_size)
            .ok_or(AppError::Zfig("ZIP 解压大小溢出"))?;
        if total_size > MAX_TOTAL_BYTES {
            return Err(AppError::Zfig("ZIP 解压总大小超限"));
        }
        entries.push(RawCentralEntry {
            compressed_size,
            crc32,
            flags,
            local_offset,
            method,
            name,
            uncompressed_size,
        });
    }
    if file.stream_position()? != end_offset {
        return Err(AppError::Zfig("ZIP 中央目录长度不一致"));
    }
    validate_local_headers(&mut file, &entries, central_offset)?;
    Ok(names)
}

fn validate_local_headers(
    file: &mut File,
    entries: &[RawCentralEntry],
    central_offset: u64,
) -> AppResult<()> {
    let mut ranges = Vec::with_capacity(entries.len());
    for entry in entries {
        if entry.local_offset >= central_offset {
            return Err(AppError::Zfig("ZIP 本地条目偏移无效"));
        }
        file.seek(SeekFrom::Start(entry.local_offset))?;
        let mut header = [0_u8; 30];
        file.read_exact(&mut header)
            .map_err(|_| AppError::Zfig("ZIP 本地条目截断"))?;
        if read_u32(&header, 0) != Some(LOCAL_SIGNATURE)
            || read_u16(&header, 6) != Some(entry.flags)
            || read_u16(&header, 8) != Some(entry.method)
            || read_u32(&header, 14) != Some(entry.crc32)
            || read_u32(&header, 18).map(u64::from) != Some(entry.compressed_size)
            || read_u32(&header, 22).map(u64::from) != Some(entry.uncompressed_size)
        {
            return Err(AppError::Zfig("ZIP 本地条目与中央目录不一致"));
        }
        let name_length =
            read_u16(&header, 26).ok_or(AppError::Zfig("ZIP 本地条目截断"))? as usize;
        let extra_length =
            read_u16(&header, 28).ok_or(AppError::Zfig("ZIP 本地条目截断"))? as u64;
        let mut name_bytes = vec![0_u8; name_length];
        file.read_exact(&mut name_bytes)
            .map_err(|_| AppError::Zfig("ZIP 本地文件名截断"))?;
        if name_bytes != entry.name.as_bytes() {
            return Err(AppError::Zfig("ZIP 本地文件名与中央目录不一致"));
        }
        let data_start = entry
            .local_offset
            .checked_add(30 + name_length as u64)
            .and_then(|value| value.checked_add(extra_length))
            .ok_or(AppError::Zfig("ZIP 本地条目偏移溢出"))?;
        let data_end = data_start
            .checked_add(entry.compressed_size)
            .ok_or(AppError::Zfig("ZIP 本地数据偏移溢出"))?;
        if data_end > central_offset {
            return Err(AppError::Zfig("ZIP 本地数据越过中央目录"));
        }
        ranges.push((entry.local_offset, data_end));
    }
    ranges.sort_unstable();
    if ranges.first().map(|range| range.0) != Some(0)
        || ranges.last().map(|range| range.1) != Some(central_offset)
        || ranges
            .windows(2)
            .any(|pair| pair[0].1 != pair[1].0)
    {
        return Err(AppError::Zfig("ZIP 本地条目范围不连续"));
    }
    Ok(())
}

fn read_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    Some(u16::from_le_bytes(bytes.get(offset..offset + 2)?.try_into().ok()?))
}

fn read_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?))
}

fn inspect_entries(archive: &mut ZipArchive<File>) -> AppResult<HashSet<String>> {
    if archive.is_empty() || archive.len() > MAX_ENTRIES {
        return Err(AppError::Zfig("ZIP 条目数量无效"));
    }
    let mut names = HashSet::with_capacity(archive.len());
    let mut total = 0_u64;
    for index in 0..archive.len() {
        let file = archive
            .by_index(index)
            .map_err(|_| AppError::Zfig("无法读取 ZIP 条目"))?;
        let name = file.name().to_owned();
        validate_archive_path(&name)?;
        if file.is_dir() || !names.insert(name) {
            return Err(AppError::Zfig("ZIP 包含目录或重复条目"));
        }
        if !matches!(file.compression(), CompressionMethod::Stored | CompressionMethod::Deflated) {
            return Err(AppError::Zfig("ZIP 使用不支持的压缩方法"));
        }
        if file.size() > MAX_ENTRY_BYTES {
            return Err(AppError::Zfig("ZIP 单个条目过大"));
        }
        if file
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err(AppError::Zfig("ZIP 不允许符号链接"));
        }
        total = total
            .checked_add(file.size())
            .ok_or(AppError::Zfig("ZIP 解压大小溢出"))?;
        if total > MAX_TOTAL_BYTES {
            return Err(AppError::Zfig("ZIP 解压总大小超限"));
        }
    }
    Ok(names)
}

fn read_entry(
    archive: &mut ZipArchive<File>,
    name: &str,
    maximum: u64,
) -> AppResult<Vec<u8>> {
    let mut entry = archive
        .by_name(name)
        .map_err(|_| AppError::Zfig("缺少清单引用的文件"))?;
    let declared_size = entry.size();
    if declared_size > maximum {
        return Err(AppError::Zfig("清单引用的文件过大"));
    }
    let capacity = usize::try_from(declared_size)
        .map_err(|_| AppError::Zfig("条目大小超出平台范围"))?;
    let mut bytes = Vec::with_capacity(capacity);
    Read::by_ref(&mut entry)
        .take(maximum + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| AppError::Zfig("无法解压条目"))?;
    if bytes.len() as u64 != declared_size || bytes.len() as u64 > maximum {
        return Err(AppError::Zfig("条目解压大小不一致"));
    }
    Ok(bytes)
}

fn validate_manifest(manifest: &Manifest) -> AppResult<()> {
    if manifest.schema_version != 1 {
        return Err(AppError::Zfig("不支持的 schema 版本"));
    }
    if !matches!(manifest.purpose.as_str(), "review-task" | "final-results") {
        return Err(AppError::Zfig("purpose 无效"));
    }
    if !is_timestamp(&manifest.created_at)
        || manifest.generator.trim().is_empty()
        || manifest.generator.len() > 200
    {
        return Err(AppError::Zfig("生成器或创建时间无效"));
    }
    validate_identifier(&manifest.package_id)?;
    if manifest.sources.is_empty() || manifest.entries.is_empty() {
        return Err(AppError::Zfig("任务包没有来源或公式"));
    }
    let mut sources = HashSet::new();
    for source in &manifest.sources {
        validate_identifier(&source.id)?;
        if source.document_fingerprint.trim().is_empty()
            || source.document_fingerprint.len() > 500
            || !sources.insert(source.id.as_str())
        {
            return Err(AppError::Zfig("来源记录无效"));
        }
    }
    if manifest
        .entries
        .iter()
        .any(|entry| !sources.contains(entry.source_id.as_str()))
    {
        return Err(AppError::Zfig("公式引用未知来源"));
    }
    Ok(())
}

fn validate_manifest_entry(entry: &ManifestEntry) -> AppResult<()> {
    validate_identifier(&entry.result_id)?;
    validate_identifier(&entry.source_id)?;
    validate_archive_path(&entry.case_file)?;
    validate_archive_path(&entry.image_file)?;
    if entry.case_file == "manifest.json"
        || entry.image_file == "manifest.json"
        || !entry.case_file.ends_with(".json")
        || !entry.image_file.ends_with(".png")
        || !is_sha256(&entry.case_sha256)
        || !is_sha256(&entry.image_sha256)
        || entry.image_identity.is_empty()
        || entry.image_identity.len() > 10_000
        || entry.page_index == u32::MAX
        || entry.page_label.trim().is_empty()
        || entry.page_label.len() > 100
        || entry.tag.trim().is_empty()
        || entry.tag.len() > 500
        || !entry.rect.iter().all(|value| value.is_finite())
        || entry.rect[0] >= entry.rect[2]
        || entry.rect[1] >= entry.rect[3]
    {
        return Err(AppError::Zfig("公式清单条目无效"));
    }
    Ok(())
}

fn validate_formula_case(
    formula_case: &FormulaCaseProbe,
    entry: &ManifestEntry,
    purpose: &str,
) -> AppResult<()> {
    if formula_case.schema_version != 1
        || formula_case.result_id != entry.result_id
        || formula_case.image_identity != entry.image_identity
        || formula_case.status == "stale"
        || !matches!(
            formula_case.status.as_str(),
            "unrecognized" | "provisional" | "approved" | "needs-human" | "rejected"
        )
        || !is_timestamp(&formula_case.created_at)
        || !is_timestamp(&formula_case.updated_at)
    {
        return Err(AppError::Zfig("公式案件状态与清单不一致"));
    }
    if formula_case.revision == 0 && !formula_case.candidates.is_empty() {
        return Err(AppError::Zfig("公式案件修订号无效"));
    }

    let candidates: HashMap<&str, &CandidateProbe> =
        unique_by_id(&formula_case.candidates, |candidate| candidate.id.as_str())?;
    let runs: HashSet<&str> = unique_id_set(&formula_case.runs)?;
    unique_review_id_set(&formula_case.reviews)?;

    for candidate in &formula_case.candidates {
        validate_identifier(&candidate.id)?;
        if candidate.image_identity.is_empty()
            || candidate.image_identity.len() > 10_000
            || candidate.latex.trim().is_empty()
            || candidate.latex.len() > 1_000_000
            || !candidate.normalized_hash.starts_with("fnv1a32-")
            || !matches!(
                candidate.source.as_str(),
                "recognition" | "model-revision" | "human-edit" | "legacy"
            )
            || candidate
                .run_id
                .as_deref()
                .is_some_and(|run_id| !runs.contains(run_id))
            || candidate
                .supersedes_candidate_id
                .as_deref()
                .is_some_and(|candidate_id| !candidates.contains_key(candidate_id))
        {
            return Err(AppError::Zfig("公式候选记录无效"));
        }
    }

    for review in &formula_case.reviews {
        validate_identifier(&review.id)?;
        if !matches!(review.kind.as_str(), "deterministic" | "model" | "human")
            || !matches!(review.decision.as_str(), "accept" | "reject" | "abstain" | "revise")
            || !candidates.contains_key(review.candidate_id.as_str())
            || review
                .revision_candidate_id
                .as_deref()
                .is_some_and(|candidate_id| !candidates.contains_key(candidate_id))
            || review
                .run_id
                .as_deref()
                .is_some_and(|run_id| !runs.contains(run_id))
        {
            return Err(AppError::Zfig("公式审核记录无效"));
        }
    }

    let selected = formula_case
        .selected_candidate_id
        .as_deref()
        .and_then(|id| candidates.get(id).copied());
    if matches!(formula_case.status.as_str(), "provisional" | "approved" | "needs-human")
        && selected.is_none()
    {
        return Err(AppError::Zfig("公式案件缺少选中候选"));
    }
    if formula_case.selected_candidate_id.is_some() && selected.is_none() {
        return Err(AppError::Zfig("公式案件引用未知候选"));
    }
    if formula_case.status == "unrecognized" && formula_case.selected_candidate_id.is_some() {
        return Err(AppError::Zfig("未识别案件不能选择候选"));
    }
    if selected.is_some_and(|candidate| candidate.image_identity != formula_case.image_identity) {
        return Err(AppError::Zfig("选中候选不属于当前图像"));
    }

    if purpose == "final-results" {
        let selected_id = formula_case
            .selected_candidate_id
            .as_deref()
            .ok_or(AppError::Zfig("最终结果缺少批准候选"))?;
        let human_approved = formula_case.status == "approved"
            && formula_case.reviews.iter().any(|review| {
                review.kind == "human"
                    && review.decision == "accept"
                    && review.candidate_id == selected_id
            });
        if !human_approved {
            return Err(AppError::Zfig("最终结果未经人工批准"));
        }
    }
    Ok(())
}

fn unique_by_id<'a, T, F>(values: &'a [T], id: F) -> AppResult<HashMap<&'a str, &'a T>>
where
    F: Fn(&'a T) -> &'a str,
{
    let mut result = HashMap::new();
    for value in values {
        let key = id(value);
        if result.insert(key, value).is_some() {
            return Err(AppError::Zfig("公式候选 ID 重复"));
        }
    }
    Ok(result)
}

fn unique_id_set(values: &[IdProbe]) -> AppResult<HashSet<&str>> {
    let mut result = HashSet::new();
    for value in values {
        validate_identifier(&value.id)?;
        if !result.insert(value.id.as_str()) {
            return Err(AppError::Zfig("模型运行 ID 重复"));
        }
    }
    Ok(result)
}

fn unique_review_id_set(values: &[ReviewProbe]) -> AppResult<HashSet<&str>> {
    let mut result = HashSet::new();
    for value in values {
        if !result.insert(value.id.as_str()) {
            return Err(AppError::Zfig("审核 ID 重复"));
        }
    }
    Ok(result)
}

fn validate_archive_path(value: &str) -> AppResult<()> {
    let valid = !value.is_empty()
        && value.len() <= 1024
        && !value.starts_with('/')
        && !value.contains('\\')
        && !value.contains('\0')
        && !value.ends_with('/')
        && value
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != ".." && !part.contains(':'));
    if valid {
        Ok(())
    } else {
        Err(AppError::Zfig("ZIP 路径不安全"))
    }
}

fn validate_identifier(value: &str) -> AppResult<()> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .enumerate()
            .all(|(index, byte)| {
                byte.is_ascii_alphanumeric() || (index > 0 && matches!(byte, b'-' | b'_'))
            });
    if valid {
        Ok(())
    } else {
        Err(AppError::Zfig("标识符无效"))
    }
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn is_timestamp(value: &str) -> bool {
    if value.len() < 20 || value.len() > 40 || !value.is_ascii() {
        return false;
    }
    let bytes = value.as_bytes();
    let fixed_layout = bytes.get(4) == Some(&b'-')
        && bytes.get(7) == Some(&b'-')
        && bytes.get(10).is_some_and(|value| matches!(value, b'T' | b't'))
        && bytes.get(13) == Some(&b':')
        && bytes.get(16) == Some(&b':')
        && [0..4, 5..7, 8..10, 11..13, 14..16, 17..19]
            .into_iter()
            .all(|range| bytes.get(range).is_some_and(|part| part.iter().all(u8::is_ascii_digit)));
    let has_zone = value.ends_with('Z')
        || value.ends_with('z')
        || value
            .get(19..)
            .is_some_and(|suffix| suffix.contains('+') || suffix.contains('-'));
    fixed_layout && has_zone
}

fn sha256_hex(value: &[u8]) -> String {
    format!("{:x}", Sha256::digest(value))
}
