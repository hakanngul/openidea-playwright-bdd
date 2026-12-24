//! WebAssembly engine for the Playwright BDD VS Code extension.
//!
//! The parsing, step matching, pattern, results, formatting and package-path code is the
//! plugin's own `src/` modules, included below by path, so the OpenIDEA plugin and this engine
//! share one implementation. `features` holds the editor logic of `src/lib.rs` (definitions,
//! markers, lenses, the panel tree, run targets and step statuses) without the plugin host.
//!
//! ABI (no wasm-bindgen, no imports): the host calls `alloc(len)`, writes a UTF-8 JSON request
//! into the buffer, then calls `call(ptr, len)`, which consumes the buffer and returns
//! `(out_ptr << 32) | out_len` for a UTF-8 JSON response. The host frees the response with
//! `dealloc(out_ptr, out_len)`. Errors are `{"error": "..."}`.

#![allow(dead_code)]

#[path = "../../../src/gherkin.rs"]
pub mod gherkin;
#[path = "../../../src/pattern.rs"]
pub mod pattern;
#[path = "../../../src/ts_steps.rs"]
pub mod ts_steps;
#[path = "../../../src/format.rs"]
pub mod format;
#[path = "../../../src/results.rs"]
pub mod results;
#[path = "../../../src/package_paths.rs"]
pub mod package_paths;
#[path = "../../../src/generated.rs"]
pub mod generated;

pub mod features;

use features::State;
use serde_json::{Value, json};
use std::cell::RefCell;

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

// ------------------------------------------------------------------ ABI

/// Reserves `len` bytes of WebAssembly memory for the host to write into.
#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buf: Vec<u8> = Vec::with_capacity(len);
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// Frees a buffer returned by `alloc` or `call`.
///
/// # Safety
/// `ptr` and `len` must come from a previous `alloc` or `call` and not be freed twice.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if len > 0 {
        drop(unsafe { Vec::from_raw_parts(ptr, 0, len) });
    }
}

/// Runs one request. Consumes the input buffer and returns the packed output pointer and length.
///
/// # Safety
/// `ptr` and `len` must describe a buffer obtained from `alloc` and filled with `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn call(ptr: *mut u8, len: usize) -> u64 {
    let input = unsafe { Vec::from_raw_parts(ptr, len, len) };
    let output = match std::str::from_utf8(&input) {
        Ok(text) => handle_json(text),
        Err(_) => json!({ "error": "the request is not valid UTF-8" }).to_string(),
    };
    drop(input);
    let mut bytes = output.into_bytes().into_boxed_slice();
    let out_len = bytes.len();
    let out_ptr = bytes.as_mut_ptr();
    std::mem::forget(bytes);
    ((out_ptr as u64) << 32) | out_len as u64
}

/// Handles one JSON request. Used by `call` and by the native unit tests.
pub fn handle_json(raw: &str) -> String {
    let request: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(e) => return json!({ "error": format!("bad request: {e}") }).to_string(),
    };
    match STATE.with(|s| handle(&mut s.borrow_mut(), &request)) {
        Ok(v) => v.to_string(),
        Err(e) => json!({ "error": e }).to_string(),
    }
}

// ------------------------------------------------------------------ requests

fn text_of(req: &Value, key: &str) -> String {
    req.get(key).and_then(Value::as_str).unwrap_or("").to_owned()
}

fn number_of(req: &Value, key: &str) -> u32 {
    req.get(key).and_then(Value::as_u64).unwrap_or(0) as u32
}

fn files_of(req: &Value) -> Vec<(String, String)> {
    req.get("files")
        .and_then(Value::as_array)
        .map(|files| {
            files
                .iter()
                .map(|f| (f["path"].as_str().unwrap_or("").to_owned(), f["text"].as_str().unwrap_or("").to_owned()))
                .collect()
        })
        .unwrap_or_default()
}

fn handle(state: &mut State, req: &Value) -> Result<Value, String> {
    let op = req.get("op").and_then(Value::as_str).ok_or("the request has no \"op\"")?;
    let path = text_of(req, "path");
    let text = text_of(req, "text");
    match op {
        "reset" => {
            state.reset();
            Ok(json!({}))
        }
        "scan" => {
            let fallback = req.get("package").and_then(Value::as_bool).unwrap_or(false);
            let count = state.scan(&path, &text, fallback);
            Ok(json!({ "count": count }))
        }
        "definitions" => {
            let locations = state.definitions(&text, number_of(req, "line"));
            Ok(json!({ "locations": locations }))
        }
        "markers" => Ok(json!({ "markers": state.markers(&text) })),
        "lenses" => Ok(json!({ "lenses": features::lenses(&text) })),
        "tree" => {
            let running = req.get("running").and_then(Value::as_str).map(str::to_owned);
            Ok(state.tree(&files_of(req), running.as_deref()))
        }
        "results" => Ok(state.set_results(&text_of(req, "report"))),
        "stepLines" => Ok(json!({ "lines": gherkin::steps(&text).iter().map(|step| step.line).collect::<Vec<_>>() })),
        "statuses" => Ok(json!({ "statuses": state.statuses(&text) })),
        "format" => {
            let settings = format::FormatSettings {
                tab_size: number_of(req, "tabSize"),
                insert_spaces: req.get("insertSpaces").and_then(Value::as_bool).unwrap_or(true),
            };
            Ok(json!({ "text": format::format_feature(&text, settings) }))
        }
        "plan" => features::plan(req),
        "reporter" => Ok(json!({ "source": features::STEP_REPORTER_SOURCE })),
        "generated" => Ok(json!({ "generated": generated::is_generated(&path, &text) })),
        "importedPackages" => Ok(json!({ "names": package_paths::imported_packages(&text) })),
        "packages" => {
            let imported = req["imported"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
            Ok(json!({ "names": package_paths::scan_order(&text, &imported), "maxFiles": package_paths::MAX_FILES }))
        }
        "dependencies" => Ok(json!({ "names": package_paths::dependencies(&text) })),
        "entryFiles" => Ok(json!({ "files": package_paths::entry_files(&text, &text_of(req, "dir")) })),
        "imports" => Ok(json!({ "specs": package_paths::relative_imports(&text) })),
        "resolve" => Ok(json!({ "candidates": package_paths::resolve_import(&text_of(req, "from"), &text_of(req, "spec")) })),
        other => Err(format!("unknown op \"{other}\"")),
    }
}
