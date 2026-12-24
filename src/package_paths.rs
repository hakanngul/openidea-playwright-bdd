//! Pure helpers for finding a package's step definitions without the plugin
//! host: which packages to read and in what order, entry files, relative imports
//! and their candidate files, and when a package definition counts.
//! `packages.rs` walks the project with them; the VS Code engine reuses them
//! through `vscode/engine`.

use std::collections::BTreeSet;

use regex::Regex;
use serde_json::Value;

/// Packages and files are bounded: a project may depend on hundreds.
pub const MAX_PACKAGES: usize = 40;
pub const MAX_FILES: usize = 200;

/// The packages to read: the dependencies of `manifest`, those the project's
/// files import first, so the file limit is spent on them before the others.
pub fn scan_order(manifest: &str, imported: &BTreeSet<String>) -> Vec<String> {
    let mut names = dependencies(manifest);
    names.retain(|name| !has_no_steps(name));
    names.sort_by_key(|name| !imported.contains(name));
    names.truncate(MAX_PACKAGES);
    names
}

/// The test framework and type packages. They define no steps and would use up
/// the file limit.
fn has_no_steps(name: &str) -> bool {
    name.starts_with("@types/")
        || name.starts_with("@playwright/")
        || matches!(name, "playwright" | "playwright-core" | "playwright-bdd" | "typescript")
}

/// The package names a JS/TS file imports: `from 'x'`, `import 'x'`,
/// `import('x')` and `require('x')`. Relative paths are not package names.
pub fn imported_packages(text: &str) -> Vec<String> {
    let Ok(re) = Regex::new(r#"(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']((?:@[\w.-]+/)?[\w-][\w.-]*)"#) else {
        return Vec::new();
    };
    re.captures_iter(text).map(|capture| capture[1].to_owned()).collect()
}

/// Of the definitions that match a step, the project's own ones; those of
/// installed packages only when the project has none for this step.
pub fn prefer_own<'a, T>(matches: impl Iterator<Item = &'a T>, from_package: impl Fn(&T) -> bool) -> Vec<&'a T> {
    let (packages, own): (Vec<&T>, Vec<&T>) = matches.partition(|def| from_package(def));
    if own.is_empty() { packages } else { own }
}

/// Names under dependencies and devDependencies.
pub fn dependencies(manifest: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<Value>(manifest) else { return Vec::new() };
    ["dependencies", "devDependencies"]
        .iter()
        .filter_map(|key| value.get(*key).and_then(Value::as_object))
        .flat_map(|deps| deps.keys().cloned())
        .collect()
}

/// The JS/TS entry files a package.json points at (`exports`, `main`, `module`),
/// relative to the package directory.
pub fn entry_files(manifest: &str, dir: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<Value>(manifest) else { return Vec::new() };
    let mut targets = Vec::new();
    if let Some(exports) = value.get("exports") {
        collect_strings(exports, &mut targets);
    } else {
        for key in ["main", "module"] {
            if let Some(Value::String(target)) = value.get(key) {
                targets.push(target.clone());
            }
        }
    }
    let mut out = Vec::new();
    for target in targets {
        let path = if let Some(rest) = target.strip_prefix("./") {
            format!("{dir}/{rest}")
        } else if target.starts_with('/') {
            continue;
        } else {
            format!("{dir}/{target}")
        };
        if is_code(&path) && !out.contains(&path) {
            out.push(path);
        }
    }
    out
}

fn collect_strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(text) => out.push(text.clone()),
        Value::Object(map) => {
            for child in map.values() {
                collect_strings(child, out);
            }
        }
        Value::Array(items) => {
            for child in items {
                collect_strings(child, out);
            }
        }
        _ => {}
    }
}

fn is_code(path: &str) -> bool {
    !path.ends_with(".d.ts") && [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"].iter().any(|ext| path.ends_with(ext))
}

/// Relative import/require specifiers in a JS/TS file: `from "./x"`,
/// `import("./x")`, `require('./x')`.
pub fn relative_imports(text: &str) -> Vec<String> {
    let Ok(re) = Regex::new(r#"(?:from\s*|import\s*|require\s*\(\s*)["'](\.{1,2}/[^"']+)["']"#) else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    for capture in re.captures_iter(text) {
        let spec = capture[1].to_owned();
        if !out.contains(&spec) {
            out.push(spec);
        }
    }
    out
}

/// Candidate files for a relative specifier, most specific first: the path
/// itself, then the usual extensions and index files.
pub fn resolve_import(from: &str, spec: &str) -> Vec<String> {
    let dir = from.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
    let base = format!("{dir}/{spec}");
    let base = normalize(&base);
    if base.rsplit_once('/').map(|(_, name)| name).unwrap_or("").contains('.') {
        return vec![base];
    }
    [format!("{base}.js"), format!("{base}.ts"), format!("{base}.mjs"), format!("{base}.cjs"), format!("{base}/index.js")]
        .into_iter()
        .chain([base])
        .collect()
}

/// Removes `.` and `..` segments.
fn normalize(path: &str) -> String {
    let absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "." | "" => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    let joined = parts.join("/");
    if absolute { format!("/{joined}") } else { joined }
}
