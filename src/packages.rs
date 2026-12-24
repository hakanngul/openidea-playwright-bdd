//! Step definitions in installed npm packages. `find_files` skips ignored
//! folders such as node_modules, but `Project::read_file` reads any path inside
//! the project, so this follows package.json entry points and relative imports
//! instead of walking the tree.

use std::collections::BTreeSet;

use openidea_plugin::host::Project;

use crate::package_paths::{MAX_FILES, entry_files, relative_imports, resolve_import, scan_order};
use crate::ts_steps::{self, TsStepDef};

/// Every step definition found in the project's installed packages, with the
/// file that holds it. `imported` names the packages the project's files import.
pub fn package_definitions(project: &Project, imported: &BTreeSet<String>) -> Vec<(String, TsStepDef)> {
    let mut out = Vec::new();
    let Ok(root) = project.root() else { return out };
    let root = root.trim_end_matches('/');
    let Ok(manifest) = project.read_file(&format!("{root}/package.json")) else { return out };
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for package in scan_order(&manifest, imported) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::package_paths::{dependencies, imported_packages};
    use openidea_plugin::mock::MockHost;

    #[test]
    fn reads_dependency_names() {
        let deps = dependencies(r#"{"dependencies":{"a":"1"},"devDependencies":{"b":"2"}}"#);
        assert_eq!(deps, ["a", "b"]);
    }

    #[test]
    fn package_names_are_read_from_imports_without_relative_paths() {
        let text = "import { a } from \"@scope/lib/bdd\";\nimport \"side\";\nconst b = require('other');\nawait import('lazy');\nexport * from \"./local\";\n";
        assert_eq!(imported_packages(text), ["@scope/lib", "side", "other", "lazy"]);
    }

    #[test]
    fn framework_packages_are_skipped_and_imported_ones_come_first() {
        let manifest = r#"{"dependencies":{"a":"1","b":"1","playwright-bdd":"1","typescript":"1"},"devDependencies":{"@playwright/test":"1","@types/node":"1","playwright":"1"}}"#;
        let imported = BTreeSet::from(["b".to_owned()]);
        assert_eq!(scan_order(manifest, &imported), ["b", "a"]);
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
        let defs = package_definitions(&project, &BTreeSet::new());
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].0, "/project/node_modules/pw-lib/dist/steps.js");
        assert_eq!(defs[0].1.pattern, crate::pattern::Pattern::Expression("{string} sayfasını açarım".to_owned()));
    }
}
