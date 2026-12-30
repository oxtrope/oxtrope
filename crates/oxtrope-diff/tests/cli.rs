//! The `oxtrope-diff` binary: `--json`, `--diff-out`, the error line and the exit codes.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use oxtrope_diff::{Image, colors, encode_png, read_png};

fn testdata(name: &str) -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("testdata")
        .join(name)
        .display()
        .to_string()
}

/// A fresh directory under the system temp dir, removed on drop.
struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("ox-diff-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn diff(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_oxtrope-diff"))
        .args(args)
        .output()
        .unwrap()
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

/// Writes an opaque `w × h` PNG whose pixel is `f(x, y)`.
fn write_png(path: &Path, w: usize, h: usize, f: impl Fn(usize, usize) -> [u8; 3]) {
    let rgb: Vec<u8> = (0..w * h).flat_map(|i| f(i % w, i / w)).collect();
    fs::write(path, encode_png(w, h, &rgb).unwrap()).unwrap();
}

#[test]
fn json_prints_one_object_and_exits_0() {
    let o = diff(&[&testdata("ref.png"), &testdata("test.png"), "--json"]);
    assert_eq!(o.status.code(), Some(0), "{}", stderr(&o));
    let out = String::from_utf8(o.stdout).unwrap();
    assert_eq!(out.lines().count(), 1);
    assert!(out.starts_with("{\"ssim\":0.7915"), "{out}");
    for key in [
        "\"psnr\":29.42",
        "\"p99\":",
        "\"largest_cluster_over_12\":",
        "\"pct_over_12\":",
        "\"width\":98",
        "\"height\":66",
        "\"alpha\":false",
    ] {
        assert!(out.contains(key), "{key} in {out}");
    }
    // Without --json: a usage error, `--json` is part of the syntax.
    let o = diff(&[&testdata("ref.png"), &testdata("ref.png")]);
    assert_eq!(o.status.code(), Some(2));
    assert!(o.stdout.is_empty());
    assert!(stderr(&o).contains("--json is required"), "{}", stderr(&o));
}

#[test]
fn diff_out_is_written_with_the_pixels_over_12_marked() {
    let t = TempDir::new("out");
    let (a, b, d) = (t.0.join("a.png"), t.0.join("b.png"), t.0.join("d.diff.png"));
    // A step at column 32; b moves it 1 px right (inside the neighbourhood: Δ 0) and recolours
    // the 4×4 block at (8, 8) of the black side.
    write_png(&a, 64, 32, |x, _| if x < 32 { [0; 3] } else { [255; 3] });
    write_png(&b, 64, 32, |x, y| match (x, y) {
        (8..12, 8..12) => [200, 0, 0],
        (x, _) if x < 33 => [0; 3],
        _ => [255; 3],
    });
    let o = diff(&[
        a.to_str().unwrap(),
        b.to_str().unwrap(),
        &format!("--diff-out={}", d.display()),
        "--json",
    ]);
    assert_eq!(o.status.code(), Some(0), "{}", stderr(&o));
    // 16 of 2048 pixels.
    assert!(
        String::from_utf8(o.stdout)
            .unwrap()
            .contains("\"largest_cluster_over_12\":16,\"pct_over_12\":0.78125,")
    );
    let Image { width, rgba, .. } = read_png(&d).unwrap();
    let px = |x: usize, y: usize| {
        let i = (y * width + x) * 4;
        [rgba[i], rgba[i + 1], rgba[i + 2]]
    };
    assert_eq!(px(9, 9), colors::CLUSTER);
    // The shifted edge (white in a, black in b): Δ 0, the reference's white at luma/4.
    assert_eq!(px(32, 3), [63, 63, 63]);
    assert_eq!(px(5, 3), [0, 0, 0]);
    // No temporary file stays behind.
    assert_eq!(fs::read_dir(&t.0).unwrap().count(), 3);
}

#[test]
fn a_4x128_pair_prints_ssim_null_with_p99_and_the_cluster() {
    // testdata/narrow-*.png: black 4×128; narrow-test.png has the 2×4 block x 1..3, y 60..64 white
    // (a side under 8 px has no SSIM).
    let t = TempDir::new("narrow");
    let d = t.0.join("d.diff.png");
    let o = diff(&[
        &testdata("narrow-ref.png"),
        &testdata("narrow-test.png"),
        &format!("--diff-out={}", d.display()),
        "--json",
    ]);
    assert_eq!(o.status.code(), Some(0), "{}", stderr(&o));
    let out = String::from_utf8(o.stdout).unwrap();
    assert!(out.starts_with("{\"ssim\":null,\"psnr\":18.06"), "{out}");
    assert!(
        out.ends_with(
            ",\"p99\":255,\"largest_cluster_over_12\":8,\"pct_over_12\":1.5625,\"width\":4,\"height\":128,\"alpha\":false}\n"
        ),
        "{out}"
    );
    let Image { width, height, .. } = read_png(&d).unwrap();
    assert_eq!((width, height), (4, 128));
}

#[test]
fn errors_have_their_exit_codes_and_one_line() {
    let t = TempDir::new("errors");
    let small = t.0.join("small.png");
    write_png(&small, 64, 63, |_, _| [0; 3]);
    let (r, s) = (testdata("ref.png"), small.display().to_string());
    let cases: [(Vec<&str>, i32, &str); 6] = [
        (vec![&r, &s, "--json"], 2, "differ in size: 98x66 and 64x63"),
        (vec![&r, "--json"], 2, "expected two images, got 1"),
        (
            vec![&r, &r, "--frames=1", "--json"],
            2,
            "unknown flag --frames",
        ),
        (
            vec![&r, &r, "--diff-out", "--json"],
            2,
            "--diff-out needs a value",
        ),
        (
            vec![&r, "/nonexistent/x.png", "--json"],
            2,
            "cannot read /nonexistent/x.png",
        ),
        (
            vec![&r, &r, "--diff-out=/nonexistent/d.png", "--json"],
            4,
            "/nonexistent/d.png",
        ),
    ];
    for (args, code, what) in cases {
        let o = diff(&args);
        assert_eq!(o.status.code(), Some(code), "{args:?}: {}", stderr(&o));
        assert!(o.stdout.is_empty(), "{args:?}");
        let err = stderr(&o);
        let lines: Vec<&str> = err.lines().collect();
        assert_eq!(lines.len(), 1, "{err}");
        let variant = if code == 2 { "Usage" } else { "Io" };
        assert!(
            lines[0].starts_with(&format!("oxtrope: {code} "))
                && lines[0].contains(what)
                && lines[0].ends_with(&format!("({variant}, frame -, stage -, layer -)")),
            "{err}"
        );
    }
}

#[test]
fn a_panic_is_exit_6_with_one_line() {
    // `OXTROPE_DIFF_TEST_PANIC` exists only in debug builds, as the tests build the binary.
    let r = testdata("ref.png");
    let o = Command::new(env!("CARGO_BIN_EXE_oxtrope-diff"))
        .args([&r, &r, "--json"])
        .env("OXTROPE_DIFF_TEST_PANIC", "1")
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(6));
    assert!(o.stdout.is_empty());
    assert_eq!(
        stderr(&o),
        "oxtrope: 6 panic: test panic (Internal, frame -, stage -, layer -)\n"
    );
}
