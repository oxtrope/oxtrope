#!/usr/bin/env python3
# ANGLE license notices, collected by scripts/webgl/build-angle.sh. Run with `python3 -I`.
#
#   python3 -I scripts/webgl/angle-notices.py <angle checkout> <out dir> <revision> <target>...
#
# Reads the GN project description of the build (`gn gen --ide=json`, `<out dir>/project.json`) and walks the
# `deps` of each target in the default toolchain only: targets of other toolchains are build tools (protoc, code
# generators), not code linked into the dylibs. Each source file and target directory belongs to the component of
# the nearest `README.chromium` above it (ANGLE's own at the checkout root), which gives the component's name,
# license and license file; the few directories without one are listed in NO_README. Writes the notices text to
# stdout; fails on a component without a license or a license file.
import json
import re
import sys
from pathlib import Path

# Components without a README.chromium in this checkout: the libc++ runtimes (their LLVM sources under `src/`, their
# GN targets in `buildtools/third_party/<name>`) and protobuf's bundled utf8_range.
NO_README = {
    "third_party/protobuf/third_party/utf8_range": {"Name": "utf8_range", "License": "MIT", "License File": "LICENSE"},
    "third_party/libc++": {"Name": "libc++", "License": "Apache-2.0 WITH LLVM-exception", "License File": "src/LICENSE.TXT"},
    "third_party/libc++abi": {"Name": "libc++abi", "License": "Apache-2.0 WITH LLVM-exception", "License File": "src/LICENSE.TXT"},
    "buildtools/third_party/libc++": {"Same": "third_party/libc++"},
    "buildtools/third_party/libc++abi": {"Same": "third_party/libc++abi"},
}


def parse_readme(f: Path) -> dict[str, str]:
    fields: dict[str, str] = {}
    for line in f.read_text(encoding="utf-8").splitlines():
        m = re.match(r"^([A-Za-z ]+):\s*(.*)$", line)
        if m and m.group(1) not in fields:
            fields[m.group(1)] = m.group(2).strip()
    return fields


def component_dir(checkout: Path, path: str) -> str | None:
    """The directory (relative to the checkout, "." for ANGLE) of the nearest README.chromium or NO_README entry
    above a GN path (`//a/b/c.cc` or `//a/b/`); None for generated files."""
    if not path.startswith("//") or path.startswith("//out/"):
        return None
    parts = [p for p in path[2:].split("/") if p]
    if not path.endswith("/"):
        parts = parts[:-1]
    while parts:
        rel = "/".join(parts)
        if rel in NO_README:
            return NO_README[rel].get("Same", rel)
        if (checkout / rel / "README.chromium").is_file():
            return rel
        parts = parts[:-1]
    return "."


def license_files(checkout: Path, base: Path, fields: dict[str, str]) -> list[Path]:
    files = []
    for name in [n.strip() for n in fields.get("License File", "").split(",") if n.strip()]:
        # `//x` names a path from the checkout root, others are relative to the README.
        f = checkout / name[2:] if name.startswith("//") else base / name
        if f.is_file():
            files.append(f)
    return files


def main() -> int:
    checkout, out, revision, *targets = sys.argv[1:]
    root = Path(checkout)
    all_targets = json.loads((Path(out) / "project.json").read_text(encoding="utf-8"))["targets"]
    seen: set[str] = set()
    stack = list(targets)
    dirs: set[str] = {"."}
    while stack:
        label = stack.pop()
        if label in seen or "(" in label:
            continue
        seen.add(label)
        t = all_targets[label]
        public = t.get("public")
        for path in [label.split(":")[0] + "/", *t.get("sources", []), *(public if isinstance(public, list) else [])]:
            d = component_dir(root, path)
            if d is not None:
                dirs.add(d)
        stack.extend(t.get("deps", []))

    # (label, license, files) per component, ANGLE first, then by directory.
    components: list[tuple[str, str, str, list[Path]]] = []
    missing = []
    for d in sorted(dirs, key=lambda x: (x != ".", x)):
        fields = NO_README[d] if d in NO_README else parse_readme(root / d / "README.chromium")
        files = license_files(root, root / d, fields)
        if not files or "License" not in fields:
            missing.append(d)
            continue
        if d == ".":
            label = f"ANGLE {revision}"
        else:
            version = fields.get("Version", "")
            name = fields.get("Name", d.rsplit("/", 1)[-1])
            label = f"{name} {version}" if version not in ("", "N/A", "0") else name
        components.append((d, label, fields["License"], files))
    if missing:
        print(f"angle-notices: no license or license file for {', '.join(missing)}", file=sys.stderr)
        return 1

    lines = [
        "Third-party notices for libEGL.dylib and libGLESv2.dylib: ANGLE, Metal backend only, built from",
        f"https://chromium.googlesource.com/angle/angle at {revision} by scripts/webgl/build-angle.sh",
        "(the build record: vendor/angle/BUILD.json).",
        "",
        "Components linked into the dylibs:",
    ]
    for d, label, lic, _ in components:
        lines.append(f"  {label} ({lic}{'' if d == '.' else ', ' + d})")
    # Each license text once, headed by every component it covers.
    texts: dict[Path, list[str]] = {}
    for _, label, lic, files in components:
        for f in files:
            texts.setdefault(f.resolve(), []).append(f"{label} ({lic})")
    for f, users in texts.items():
        lines += ["", "=" * 80, f"{'; '.join(users)}: {f.relative_to(root.resolve())}", "=" * 80, "",
                  f.read_text(encoding="utf-8", errors="replace").rstrip()]
    sys.stdout.write("\n".join(lines) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
