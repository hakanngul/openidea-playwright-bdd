//! Step definitions in installed npm packages. `find_files` skips ignored
//! folders such as node_modules, but `Project::read_file` reads any path inside
//! the project, so this follows package.json entry points and relative imports
//! instead of walking the tree.

use std::collections::BTreeSet;

use openidea_plugin::host::Project;
use regex::Regex;
use serde_json::Value;

use crate::ts_steps::{self, TsStepDef};

/// Packages and files are bounded: a project may depend on hundreds.
pub const MAX_PACKAGES: usize = 40;
pub const MAX_FILES: usize = 200;

/// Every step definition found in the project's installed packages, with the
/// file that holds it.
pub fn package_definitions(project: &Project) -> Vec<(String, TsStepDef)> {
    let mut out = Vec::new();
    let Ok(root) = project.root() else { return out };
    let root = root.trim_end_matches('/');
    let Ok(manifest) = project.read_file(&format!("{root}/package.json")) else { return out };
    let packages = dependencies(&manifest);
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for package in packages.into_iter().take(MAX_PACKAGES) {
        let dir = format!("{root}/node_modules/{package}");
        let Ok(meta) = project.read_file(&format!("{dir}/package.json")) else { continue };
        let mut queue = entry_files(&meta, &dir);
        while let Some(path) = queue.pop() {
            if seen.len() >= MAX_FILES || !seen.insert(path.clone()) {
                continue;
            }
            let Ok(text) = project.read_file(&path) else { continue };
            for def in ts_steps::step_definitions(&text) {
                out.push((path.clone(), def));
            }
            for spec in relative_imports(&text) {
                for candidate in resolve_import(&path, &spec) {
                    if !seen.contains(&candidate) {
                        queue.push(candidate);
                    }
                }
            }
        }
    }
    out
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

#[cfg(test)]
mod tests {
    use super::*;
    use openidea_plugin::mock::MockHost;

    #[test]
    fn reads_dependency_names() {
        let deps = dependencies(r#"{"dependencies":{"a":"1"},"devDependencies":{"b":"2"}}"#);
        assert_eq!(deps, ["a", "b"]);
    }

    #[test]
    fn entry_files_come_from_exports_and_main() {
        let manifest = r#"{"main":"index.js","exports":{".":{"import":"./dist/index.mjs"},"./bdd":{"types":"./dist/bdd.d.ts","default":"./dist/bdd/index.js"}}}"#;
        let files = entry_files(manifest, "node_modules/x");
        assert_eq!(files, ["node_modules/x/dist/index.mjs", "node_modules/x/dist/bdd/index.js"]);
    }

    #[test]
    fn relative_imports_are_found() {
        let text = "import { a } from './steps.js';\nexport * from \"../shared\";\nconst b = require('./b');\nimport x from 'external';\n";
        assert_eq!(relative_imports(text), ["./steps.js", "../shared", "./b"]);
    }

    #[test]
    fn imports_resolve_to_extensions_and_index_files() {
        let candidates = resolve_import("node_modules/x/dist/bdd/index.js", "../steps");
        assert_eq!(candidates[0], "node_modules/x/dist/steps.js");
        let exact = resolve_import("node_modules/x/dist/a.js", "./b.mjs");
        assert_eq!(exact, ["node_modules/x/dist/b.mjs"]);
    }

    #[test]
    fn package_definitions_follow_the_package_entry_points() {
        let host = MockHost::install();
        host.add_file(
            "/project/package.json",
            r#"{"devDependencies":{"pw-lib":"1.0.0"}}"#,
        );
        host.add_file(
            "/project/node_modules/pw-lib/package.json",
            r#"{"exports":{".":"./dist/index.js"}}"#,
        );
        host.add_file("/project/node_modules/pw-lib/dist/index.js", "export { steps } from './steps.js';\n");
        host.add_file(
            "/project/node_modules/pw-lib/dist/steps.js",
            "const TEXT = { tr: { open: \"{string} sayfasını açarım\" } };\nconst text = TEXT.tr;\nGiven(text.open, async () => {});\n",
        );
        let project = openidea_plugin::host::projects().unwrap().into_iter().next().unwrap();
        let defs = package_definitions(&project);
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].0, "/project/node_modules/pw-lib/dist/steps.js");
        assert_eq!(defs[0].1.pattern, crate::pattern::Pattern::Expression("{string} sayfasını açarım".to_owned()));
    }
}
