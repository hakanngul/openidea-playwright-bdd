//! TypeScript step definitions: scans a .ts/.js file for `Given(...)`,
//! `When(...)`, `Then(...)`, `And(...)` and `But(...)` calls (playwright-bdd,
//! @cucumber/cucumber) and reads the first argument as a pattern.
//!
//! Strings and comments are skipped, so `Given(` inside a comment or a test
//! name is not a definition.

use std::collections::BTreeMap;

use regex::Regex;

use crate::pattern::Pattern;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TsStepDef {
    /// 0-based line of the call.
    pub line: u32,
    /// 0-based UTF-16 column of the call's identifier.
    pub column: u32,
    pub pattern: Pattern,
}

const CALLS: &[&str] = &["given", "when", "then", "and", "but"];

pub fn step_definitions(text: &str) -> Vec<TsStepDef> {
    let props = string_properties(text);
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    let mut line = 0u32;
    let mut col = 0u32;
    while i < chars.len() {
        let c = chars[i];
        if c == '\n' {
            line += 1;
            col = 0;
            i += 1;
            continue;
        }
        if c == '/' && chars.get(i + 1) == Some(&'/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
                col += 1;
            }
            continue;
        }
        if c == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            col += 2;
            while i < chars.len() && !(chars[i] == '*' && chars.get(i + 1) == Some(&'/')) {
                if chars[i] == '\n' {
                    line += 1;
                    col = 0;
                } else {
                    col += 1;
                }
                i += 1;
            }
            i += 2;
            col += 2;
            continue;
        }
        if c == '\'' || c == '"' || c == '`' {
            let quote = c;
            i += 1;
            col += 1;
            while i < chars.len() && chars[i] != quote {
                if chars[i] == '\\' {
                    i += 1;
                    col += 1;
                    if i < chars.len() {
                        if chars[i] == '\n' {
                            line += 1;
                            col = 0;
                        } else {
                            col += 1;
                        }
                        i += 1;
                    }
                    continue;
                }
                if chars[i] == '\n' {
                    line += 1;
                    col = 0;
                } else {
                    col += 1;
                }
                i += 1;
            }
            i += 1;
            col += 1;
            continue;
        }
        if c.is_alphabetic() || c == '_' || c == '$' {
            let start = i;
            let start_col = col;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_' || chars[i] == '$') {
                i += 1;
                col += 1;
            }
            let word: String = chars[start..i].iter().collect();
            if CALLS.iter().any(|call| word.eq_ignore_ascii_case(call)) {
                let mut j = i;
                while j < chars.len() && chars[j].is_whitespace() {
                    j += 1;
                }
                if chars.get(j) == Some(&'(') {
                    for pattern in parse_argument(&chars, j + 1, &props) {
                        out.push(TsStepDef { line, column: start_col, pattern: pattern.clone() });
                    }
                }
            }
            continue;
        }
        i += 1;
        col += 1;
    }
    out
}

/// String values of object-literal properties in the file: `open: "…"`.
/// Step libraries keep their patterns there (`const text = TEXT[lang]; Given(text.open, …)`).
fn string_properties(text: &str) -> BTreeMap<String, Vec<String>> {
    let Ok(re) = Regex::new(r#"([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')"#) else {
        return BTreeMap::new();
    };
    let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for capture in re.captures_iter(text) {
        let prop = capture[1].to_owned();
        let literal = &capture[2];
        let value = unescape(&literal[1..literal.len() - 1]);
        let values = map.entry(prop).or_default();
        if !values.contains(&value) {
            values.push(value);
        }
    }
    map
}

fn unescape(raw: &str) -> String {
    let mut out = String::new();
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some(other) => out.push(other),
            None => out.push('\\'),
        }
    }
    out
}

/// The first argument as patterns: a string literal, a template without
/// interpolation, a regex literal, or a property reference resolved to the
/// file's string literals.
fn parse_argument(chars: &[char], mut i: usize, props: &BTreeMap<String, Vec<String>>) -> Vec<Pattern> {
    while i < chars.len() && chars[i].is_whitespace() {
        i += 1;
    }
    let Some(&first) = chars.get(i) else { return Vec::new() };
    match first {
        '\'' | '"' => {
            let quote = first;
            i += 1;
            let mut text = String::new();
            while i < chars.len() && chars[i] != quote {
                if chars[i] == '\\' {
                    i += 1;
                    match chars.get(i) {
                        Some('n') => text.push('\n'),
                        Some('t') => text.push('\t'),
                        Some('r') => text.push('\r'),
                        Some(other) => text.push(*other),
                        None => {}
                    }
                    i += 1;
                    continue;
                }
                text.push(chars[i]);
                i += 1;
            }
            vec![Pattern::Expression(text)]
        }
        '`' => {
            i += 1;
            let mut text = String::new();
            while i < chars.len() && chars[i] != '`' {
                if chars[i] == '$' && chars.get(i + 1) == Some(&'{') {
                    return Vec::new();
                }
                if chars[i] == '\\' {
                    i += 1;
                    if let Some(c) = chars.get(i) {
                        text.push(*c);
                    }
                    i += 1;
                    continue;
                }
                text.push(chars[i]);
                i += 1;
            }
            vec![Pattern::Expression(text)]
        }
        '/' => {
            i += 1;
            let mut source = String::new();
            let mut in_class = false;
            while i < chars.len() {
                match chars[i] {
                    '\\' => {
                        source.push('\\');
                        i += 1;
                        if let Some(c) = chars.get(i) {
                            source.push(*c);
                        }
                    }
                    '[' => {
                        in_class = true;
                        source.push('[');
                    }
                    ']' => {
                        in_class = false;
                        source.push(']');
                    }
                    '/' if !in_class => break,
                    other => source.push(other),
                }
                i += 1;
            }
            i += 1;
            let mut flags = String::new();
            while i < chars.len() && chars[i].is_ascii_alphabetic() {
                flags.push(chars[i]);
                i += 1;
            }
            vec![Pattern::Regex { source, flags }]
        }
        c if c.is_alphabetic() || c == '_' || c == '$' => {
            let mut last = String::new();
            loop {
                let start = i;
                while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_' || chars[i] == '$') {
                    i += 1;
                }
                last = chars[start..i].iter().collect();
                if chars.get(i) == Some(&'.') && chars.get(i + 1).is_some_and(|c| c.is_alphabetic() || *c == '_' || *c == '$') {
                    i += 1;
                    continue;
                }
                break;
            }
            if chars.get(i) == Some(&'(') {
                return Vec::new();
            }
            props.get(&last).map(|values| values.iter().cloned().map(Pattern::Expression).collect()).unwrap_or_default()
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_string_regex_and_template_definitions() {
        let text = r#"import { createBdd } from "playwright-bdd";
const { Given, When, Then } = createBdd(test);

Given('user is on the login page', async ({ page }) => {});
When("{string} parolasıyla giriş yaparsam", async ({ page }, password: string) => {});
Then(/^I see (\d+) items?$/, async () => {});
And(`a template step`, async () => {});
"#;
        let defs = step_definitions(text);
        assert_eq!(defs.len(), 4);
        assert_eq!(defs[0].pattern, Pattern::Expression("user is on the login page".to_owned()));
        assert_eq!(defs[1].pattern, Pattern::Expression("{string} parolasıyla giriş yaparsam".to_owned()));
        assert_eq!(defs[2].pattern, Pattern::Regex { source: "^I see (\\d+) items?$".to_owned(), flags: String::new() });
        assert_eq!(defs[3].pattern, Pattern::Expression("a template step".to_owned()));
        assert_eq!(defs[0].line, 3);
        assert_eq!(defs[1].line, 4);
    }

    #[test]
    fn skips_comments_strings_and_interpolated_templates() {
        let text = r#"// Given('commented out', () => {});
/* When('also commented', () => {}); */
const name = "Then('inside a string', () => {})";
Given(`step ${n} of ${total}`, () => {});
Given('the real one', () => {});
"#;
        let defs = step_definitions(text);
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].pattern, Pattern::Expression("the real one".to_owned()));
    }

    #[test]
    fn resolves_property_references_to_the_file_literals() {
        let text = r#"const TEXT = {
  tr: { open: "{string} sayfasını açarım", status: "yanıt kodu {int} olmalı" },
  en: { open: "I open {string}" },
};
export function registerCommonSteps(language = "tr") {
  const { Given, Then } = createBdd(test);
  const text = TEXT[language];
  Given(text.open, async ({ page }, path) => {});
  Then(text.status, async ({ api }, status) => {});
  Given(text.unknown, async () => {});
}
"#;
        let defs = step_definitions(text);
        assert_eq!(defs.len(), 3);
        assert!(defs.iter().any(|d| d.pattern == Pattern::Expression("{string} sayfasını açarım".to_owned())));
        assert!(defs.iter().any(|d| d.pattern == Pattern::Expression("I open {string}".to_owned())));
        assert!(defs.iter().any(|d| d.pattern == Pattern::Expression("yanıt kodu {int} olmalı".to_owned())));
    }

    #[test]
    fn reports_utf16_columns_of_indented_calls() {
        let defs = step_definitions("  When('indented', () => {});\n");
        assert_eq!(defs[0].column, 2);
        assert_eq!(defs[0].line, 0);
    }

    #[test]
    fn ignores_names_that_only_start_like_a_call() {
        let defs = step_definitions("const GivenName = 'x';\nGivenX('nope');\n");
        assert!(defs.is_empty());
    }
}
