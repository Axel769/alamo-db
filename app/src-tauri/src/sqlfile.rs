// SQL script files bound to an editor tab (§9.5.2): read and written as the
// user's text, keeping the byte-order mark and the line endings it had.
// The editor works with "\n" only; the file gets back what it had.

use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::Serialize;

/// Past this the editor slows down and the per-tab autosave (§9.4) would
/// copy megabytes on every pause in typing.
pub const MAX_BYTES: u64 = 10 * 1024 * 1024;

const BOM: &[u8] = b"\xEF\xBB\xBF";

/// A file as the tab holds it.
#[derive(Serialize, Debug, PartialEq)]
pub struct SqlFile {
    pub path: String,
    pub name: String,
    /// "\n" line endings only.
    pub text: String,
    pub bom: bool,
    pub crlf: bool,
    /// Last modification seen, in ms since the epoch: a save checks it is
    /// still the file's (`write`).
    pub mtime: i64,
}

/// Outcome of a save.
#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Saved {
    Written {
        mtime: i64,
    },
    /// Someone else changed the file after the tab read it: nothing written,
    /// the user chooses whether to overwrite.
    ChangedOnDisk,
}

pub fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

pub fn read(path: &Path) -> Result<SqlFile, String> {
    let name = file_name(path);
    let size = std::fs::metadata(path)
        .map_err(|e| format!("opening file {name}: {e}"))?
        .len();
    if size > MAX_BYTES {
        return Err(format!(
            "{name} is too large for the editor ({} MB, the limit is {} MB)",
            size.div_ceil(1024 * 1024),
            MAX_BYTES / (1024 * 1024)
        ));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("opening file {name}: {e}"))?;
    let (text, bom, crlf) = decode(bytes).map_err(|e| match e {
        Undecodable::NotUtf8 => {
            format!(
                "{name} is not UTF-8 text: save it as UTF-8 in another editor and open it again"
            )
        }
        Undecodable::Binary => format!("{name} is not a text file"),
    })?;
    Ok(SqlFile {
        path: path.display().to_string(),
        name,
        text,
        bom,
        crlf,
        mtime: mtime(path)?.unwrap_or(0),
    })
}

#[derive(Debug, PartialEq)]
pub enum Undecodable {
    NotUtf8,
    Binary,
}

/// Text with "\n" endings, BOM present, CRLF endings. A file mixing the
/// two counts as CRLF if its first line ends that way.
pub fn decode(mut bytes: Vec<u8>) -> Result<(String, bool, bool), Undecodable> {
    let bom = bytes.starts_with(BOM);
    if bom {
        bytes.drain(..BOM.len());
    }
    if bytes.contains(&0) {
        return Err(Undecodable::Binary);
    }
    let text = String::from_utf8(bytes).map_err(|_| Undecodable::NotUtf8)?;
    let crlf = text
        .find('\n')
        .is_some_and(|i| i > 0 && text.as_bytes()[i - 1] == b'\r');
    let text = if text.contains('\r') {
        text.replace("\r\n", "\n")
    } else {
        text
    };
    Ok((text, bom, crlf))
}

pub fn encode(text: &str, bom: bool, crlf: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() + 3);
    if bom {
        out.extend_from_slice(BOM);
    }
    if crlf {
        out.extend_from_slice(text.replace('\n', "\r\n").as_bytes());
    } else {
        out.extend_from_slice(text.as_bytes());
    }
    out
}

/// `None` = the file is not there.
pub fn mtime(path: &Path) -> Result<Option<i64>, String> {
    match std::fs::metadata(path) {
        Ok(m) => {
            let t = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            Ok(Some(t))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("opening file {}: {e}", file_name(path))),
    }
}

/// Saves unless another program changed the file since the tab saw it
/// (`expected`, its modification time then). A file that is gone is simply
/// written again.
pub fn save(
    path: &Path,
    text: &str,
    bom: bool,
    crlf: bool,
    expected: Option<i64>,
) -> Result<Saved, String> {
    if let (Some(seen), Some(now)) = (expected, mtime(path)?) {
        if seen != now {
            return Ok(Saved::ChangedOnDisk);
        }
    }
    write(path, text, bom, crlf).map(|mtime| Saved::Written { mtime })
}

/// Writes in place, so the file keeps its permissions and links (the text
/// is safe in the autosave meanwhile). Returns the new modification time.
pub fn write(path: &Path, text: &str, bom: bool, crlf: bool) -> Result<i64, String> {
    std::fs::write(path, encode(text, bom, crlf))
        .map_err(|e| format!("writing {}: {e}", file_name(path)))?;
    Ok(mtime(path)?.unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_keeps_bom_and_crlf_apart_from_the_text() {
        let (t, bom, crlf) = decode(b"\xEF\xBB\xBFSELECT 1;\r\nSELECT 2;\r\n".to_vec()).unwrap();
        assert_eq!(t, "SELECT 1;\nSELECT 2;\n");
        assert!(bom && crlf);
        let (t, bom, crlf) = decode(b"SELECT 1;\nSELECT 2;".to_vec()).unwrap();
        assert_eq!(t, "SELECT 1;\nSELECT 2;");
        assert!(!bom && !crlf);
    }

    #[test]
    fn decode_refuses_what_is_not_utf8_text() {
        assert_eq!(
            decode(b"SELECT '\xE8';".to_vec()),
            Err(Undecodable::NotUtf8)
        );
        assert_eq!(decode(b"PK\x03\x04\0\0".to_vec()), Err(Undecodable::Binary));
    }

    #[test]
    fn encode_gives_back_what_decode_read() {
        let original = b"\xEF\xBB\xBF-- \xC3\xA8\r\nSELECT 1;\r\n".to_vec();
        let (t, bom, crlf) = decode(original.clone()).unwrap();
        assert_eq!(encode(&t, bom, crlf), original);
    }

    #[test]
    fn write_refuses_a_file_changed_by_someone_else() {
        let dir = std::env::temp_dir().join(format!("alamo-sqlfile-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("a.sql");
        std::fs::write(&path, "SELECT 1;\n").unwrap();
        let f = read(&path).unwrap();
        let Saved::Written { mtime } =
            save(&path, "SELECT 2;\n", false, true, Some(f.mtime)).unwrap()
        else {
            panic!("not written");
        };
        assert_eq!(std::fs::read(&path).unwrap(), b"SELECT 2;\r\n");
        assert_eq!(
            save(&path, "SELECT 3;\n", false, false, Some(mtime - 5000)).unwrap(),
            Saved::ChangedOnDisk
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"SELECT 2;\r\n");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn read_refuses_a_file_too_large_for_the_editor() {
        let dir = std::env::temp_dir().join(format!("alamo-sqlfile-big-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("big.sql");
        let f = std::fs::File::create(&path).unwrap();
        f.set_len(MAX_BYTES + 1).unwrap();
        let err = read(&path).unwrap_err();
        assert!(
            err.starts_with("big.sql is too large for the editor"),
            "{err}"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
