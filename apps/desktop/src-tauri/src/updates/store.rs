//! Only the local CLI imports trusted builds. MCP never supplies a path, URL or program.
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Error, Result, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub const ACTIVE: &str = "active.json";
pub const STAGED: &str = "staged.json";
pub const REQUEST: &str = "restart.json";
pub const LAST: &str = "last-server-update.json";
pub const OLD_CHROME: &str = "Chrome.previous";
const BUILD_METADATA: &str = "creatorflow-build.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Build {
    pub version: String,
    pub sha256: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Release {
    pub installation: String,
    pub server: Build,
    pub extension: Build,
}

pub fn read<T: DeserializeOwned>(path: &Path) -> Result<T> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

pub fn write(path: &Path, value: &impl Serialize) -> Result<()> {
    let tmp = path.with_extension(Uuid::new_v4().simple().to_string());
    let mut file = File::create_new(&tmp)?;
    file.write_all(&serde_json::to_vec_pretty(value)?)?;
    file.sync_all()?;
    drop(file);
    fs::rename(tmp, path)
}

pub fn require(ok: bool, reason: &str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(Error::other(reason))
    }
}

pub fn digest(file: &Path) -> Result<String> {
    require(
        fs::symlink_metadata(file)?.is_file(),
        "expected a regular file",
    )?;
    let mut sha = Sha256::new();
    io::copy(&mut File::open(file)?, &mut sha)?;
    Ok(format!("{:x}", sha.finalize()))
}

fn directory(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        require(
            meta.file_attributes() & 0x400 == 0,
            "junctions are not allowed",
        )?;
    }
    require(meta.is_dir(), "expected a directory, not a link")
}

// Frame every relative path; include all resources, not only the manifest and worker.
fn tree(
    src: &Path,
    dst: Option<&Path>,
    prefix: &str,
    sha: &mut Sha256,
    stamped_file: Option<(&str, &str)>,
) -> Result<()> {
    directory(src)?;
    if let Some(out) = dst {
        fs::create_dir(out)?;
    }
    let mut entries = fs::read_dir(src)?.collect::<Result<Vec<_>>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| Error::other("non-UTF8 filename"))?;
        let path = entry.path();
        let out = dst.map(|d| d.join(&name));
        let key = format!("{prefix}{name}");
        if entry.file_type()?.is_dir() {
            tree(&path, out.as_deref(), &format!("{key}/"), sha, None)?;
        } else {
            sha.update((key.len() as u64).to_be_bytes());
            sha.update(key.as_bytes());
            match stamped_file {
                Some((name, hash)) if name == key => sha.update(hash),
                _ => sha.update(digest(&path)?),
            }
            if let Some(target) = out {
                fs::copy(&path, target)?;
            }
        }
    }
    Ok(())
}

pub(super) fn extension_hash(src: &Path, dst: Option<&Path>) -> Result<String> {
    let mut sha = Sha256::new();
    tree(src, dst, "", &mut sha, None)?;
    Ok(format!("{:x}", sha.finalize()))
}

fn component(root: &Path, folder: &str, build: &Build) -> Result<PathBuf> {
    require(
        build.sha256.len() == 64 && build.sha256.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid build digest",
    )?;
    let base = root.join(folder);
    directory(&base)?;
    Ok(base.join(&build.sha256))
}

pub fn server_path(root: &Path, build: &Build) -> Result<PathBuf> {
    let path = component(root, "servers", build)?.join(format!(
        "creatorflow-server{}",
        std::env::consts::EXE_SUFFIX
    ));
    directory(path.parent().unwrap())?;
    require(digest(&path)? == build.sha256, "server SHA-256 mismatch")?;
    Ok(path)
}

pub fn extension_path(root: &Path, build: &Build) -> Result<PathBuf> {
    let path = component(root, "extensions", build)?;
    require(
        extension_hash(&path, None)? == build.sha256,
        "extension SHA-256 mismatch",
    )?;
    Ok(path)
}

fn manifest(dir: &Path) -> Result<Value> {
    let data: Value = read(&dir.join("manifest.json"))?;
    require(
        data["manifest_version"] == 3
            && data["short_name"] == "CreatorFlow"
            && data["background"]["service_worker"] == "background.js"
            && data["version"].as_str().is_some_and(|v| !v.is_empty())
            && [
                "background.js",
                "content.js",
                "options.html",
                "sidepanel.html",
            ]
            .iter()
            .all(|file| dir.join(file).is_file()),
        "expected a built CreatorFlow MV3 extension (apps/extension/dist)",
    )?;
    Ok(data)
}

pub fn marker(release: &Release) -> String {
    format!(
        "{} CF.{}.{}",
        release.extension.version, release.installation, release.extension.sha256
    )
}

// Chrome renders version_name alongside the title. Keep the full installation
// identity in a packaged resource read once by the background worker.
fn metadata(release: &Release) -> Value {
    serde_json::json!({"marker":marker(release)})
}

fn check_dist(dir: &Path) -> Result<()> {
    require(
        dir.join(BUILD_METADATA).is_file()
            && read::<Value>(&dir.join(BUILD_METADATA))? == serde_json::json!({"marker":null}),
        "Expected a fresh extension build with creatorflow-build.json. Run pnpm build:ext.",
    )
}

pub(super) fn prepare_chrome(root: &Path, release: &Release) -> Result<PathBuf> {
    let source = extension_path(root, &release.extension)?;
    let dir = root.join(format!("chrome-{}", Uuid::new_v4().simple()));
    require(
        extension_hash(&source, Some(&dir))? == release.extension.sha256,
        "copy changed",
    )?;
    manifest(&dir)?;
    check_dist(&dir)?;
    write(&dir.join(BUILD_METADATA), &metadata(release))?;
    Ok(dir)
}

pub fn verify_chrome(root: &Path, release: &Release) -> Result<()> {
    let source = extension_path(root, &release.extension)?;
    let (file, stamped) = if source.join(BUILD_METADATA).is_file() {
        (BUILD_METADATA, metadata(release))
    } else {
        // Read-only compatibility: allow upgrading an already installed legacy worker.
        let mut legacy = manifest(&source)?;
        legacy["version_name"] = Value::String(marker(release));
        ("manifest.json", legacy)
    };
    let hash = format!("{:x}", Sha256::digest(serde_json::to_vec_pretty(&stamped)?));
    let mut expected = Sha256::new();
    tree(&source, None, "", &mut expected, Some((file, &hash)))?;
    require(
        extension_hash(&root.join("Chrome"), None)? == format!("{:x}", expected.finalize()),
        "Chrome files changed outside CreatorFlow",
    )
}

pub fn switch_chrome(root: &Path, release: &Release) -> Result<()> {
    let next = prepare_chrome(root, release)?;
    let old = root.join(OLD_CHROME);
    let live = root.join("Chrome");
    fs::rename(&live, &old)?;
    if let Err(e) = fs::rename(next, &live) {
        fs::rename(old, live)?;
        return Err(e);
    }
    Ok(())
}

// A leftover previous directory is a journal. Only keep the replacement if its
// files match the committed release, even after a process crash.
pub fn recover_chrome(root: &Path, committed: &Release) -> Result<()> {
    let old = root.join(OLD_CHROME);
    if !old.try_exists()? {
        return Ok(());
    }
    directory(&old)?;
    let live = root.join("Chrome");
    if live.try_exists()? {
        directory(&live)?;
        if verify_chrome(root, committed).is_ok() {
            return fs::remove_dir_all(old);
        }
        fs::rename(
            &live,
            root.join(format!("failed-{}", Uuid::new_v4().simple())),
        )?;
    }
    fs::rename(old, live)
}

pub fn import(root: &Path, dist: &Path, init: bool) -> Result<Release> {
    let dist = dist.canonicalize()?;
    let data = manifest(&dist)?;
    check_dist(&dist)?;
    if init {
        // Refuse to adopt or overwrite any existing installation.
        fs::create_dir(root)?;
        fs::create_dir(root.join("servers"))?;
        fs::create_dir(root.join("extensions"))?;
    }
    let root = root.canonicalize()?;
    require(
        !root.starts_with(&dist),
        "installation cannot be inside extension sources",
    )?;
    let lock = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(root.join("stage.lock"))?;
    lock.try_lock()
        .map_err(|_| Error::other("another import is running"))?;
    let installation = if init {
        Uuid::new_v4().simple().to_string()
    } else {
        read::<Release>(&root.join(ACTIVE))?.installation
    };
    let exe = std::env::current_exe()?;
    let release = Release {
        installation,
        server: Build {
            version: env!("CARGO_PKG_VERSION").into(),
            sha256: digest(&exe)?,
        },
        extension: Build {
            version: data["version"].as_str().unwrap().into(),
            sha256: extension_hash(&dist, None)?,
        },
    };
    let server = component(&root, "servers", &release.server)?;
    if !server.try_exists()? {
        let temp = root.join(Uuid::new_v4().simple().to_string());
        fs::create_dir(&temp)?;
        fs::copy(
            &exe,
            temp.join(format!(
                "creatorflow-server{}",
                std::env::consts::EXE_SUFFIX
            )),
        )?;
        fs::rename(temp, server)?;
    }
    server_path(&root, &release.server)?;
    let extension = component(&root, "extensions", &release.extension)?;
    if !extension.try_exists()? {
        let temp = root.join(Uuid::new_v4().simple().to_string());
        require(
            extension_hash(&dist, Some(&temp))? == release.extension.sha256,
            "source changed during import",
        )?;
        fs::rename(temp, extension)?;
    }
    extension_path(&root, &release.extension)?;
    if init {
        fs::copy(
            &exe,
            root.join(format!(
                "creatorflow-launcher{}",
                std::env::consts::EXE_SUFFIX
            )),
        )?;
        fs::rename(prepare_chrome(&root, &release)?, root.join("Chrome"))?;
        write(&root.join(ACTIVE), &release)?;
    }
    write(&root.join(STAGED), &release)?;
    Ok(release)
}
