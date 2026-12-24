//! Pure helpers for finding a package's step definitions without the plugin
//! host: dependency names, entry files, relative imports and their candidate
//! files. `packages.rs` walks the project with them; the VS Code engine reuses
//! them through `vscode/engine`.

use regex::Regex;
use serde_json::Value;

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
