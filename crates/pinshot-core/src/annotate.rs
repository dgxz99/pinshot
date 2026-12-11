use std::{ffi::OsString, fs, io::ErrorKind, path::Path, process::Command};

use crate::{PinshotError, Result, capture::ensure_png_bytes};

const SATTY_MISSING_HINT: &str = "未检测到 satty（可选标注依赖），请先安装 satty 后再使用标注功能";

/// 打开 Satty；未生成输出文件表示用户取消
pub fn edit_png(source: &[u8]) -> Result<Option<Vec<u8>>> {
    edit_png_with("satty", source)
}

fn satty_args(input: &Path, output: &Path) -> Vec<OsString> {
    vec![
        OsString::from("--filename"),
        input.as_os_str().to_os_string(),
        OsString::from("--output-filename"),
        output.as_os_str().to_os_string(),
        OsString::from("--save-after-copy"),
        OsString::from("--early-exit"),
        OsString::from("save"),
        OsString::from("copy"),
        OsString::from("--actions-on-enter"),
        OsString::from("save-to-file"),
        OsString::from("--actions-on-escape"),
        OsString::from("exit"),
    ]
}

fn edit_png_with(program: &str, source: &[u8]) -> Result<Option<Vec<u8>>> {
    let temp = tempfile::tempdir().map_err(|err| PinshotError::io(std::env::temp_dir(), err))?;
    let input = temp.path().join("input.png");
    let output = temp.path().join("output.png");
    fs::write(&input, source).map_err(|err| PinshotError::io(&input, err))?;
    let status = Command::new(program)
        .args(satty_args(&input, &output))
        .status()
        .map_err(|err| PinshotError::ExternalCommand {
            cmd: "satty".into(),
            detail: if err.kind() == ErrorKind::NotFound {
                SATTY_MISSING_HINT.into()
            } else {
                err.to_string()
            },
        })?;
    if !status.success() {
        return Err(PinshotError::ExternalCommand {
            cmd: "satty".into(),
            detail: status.to_string(),
        });
    }
    read_output(&output)
}

fn read_output(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => ensure_png_bytes(&bytes).map(Some),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(PinshotError::io(path, err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_cancel_from_invalid_output() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("output.png");
        assert!(read_output(&path).unwrap().is_none());
        fs::write(&path, b"invalid").unwrap();
        assert!(read_output(&path).is_err());
    }

    #[test]
    fn missing_satty_binary_returns_friendly_hint() {
        let err = edit_png_with("pinshot-nonexistent-satty-binary", b"png").unwrap_err();
        assert!(matches!(
            err,
            PinshotError::ExternalCommand { ref cmd, ref detail }
                if cmd == "satty" && detail == SATTY_MISSING_HINT
        ));
    }

    #[test]
    fn satty_args_enable_save_after_copy_and_exit_on_both_save_and_copy() {
        let args: Vec<String> = satty_args(Path::new("/tmp/in.png"), Path::new("/tmp/out.png"))
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.contains(&"--save-after-copy".to_string()));
        let exit_idx = args.iter().position(|a| a == "--early-exit").unwrap();
        assert_eq!(args.get(exit_idx + 1).map(String::as_str), Some("save"));
        assert_eq!(args.get(exit_idx + 2).map(String::as_str), Some("copy"));
        let enter_idx = args.iter().position(|a| a == "--actions-on-enter").unwrap();
        assert_eq!(
            args.get(enter_idx + 1).map(String::as_str),
            Some("save-to-file")
        );
        let esc_idx = args
            .iter()
            .position(|a| a == "--actions-on-escape")
            .unwrap();
        assert_eq!(args.get(esc_idx + 1).map(String::as_str), Some("exit"));
    }
}
