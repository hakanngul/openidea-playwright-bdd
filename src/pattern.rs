//! Step patterns from TypeScript step definitions: Cucumber Expressions
//! (`{string}`, `{int}`, …) and regular expressions, matched against a
//! Gherkin step text.

use regex::Regex;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pattern {
    /// A Cucumber Expression, as written: `user {string} logs in`.
    Expression(String),
    /// A regular expression literal `/^user (.+) logs in$/i`.
    Regex { source: String, flags: String },
}

impl Pattern {
    pub fn matches(&self, text: &str) -> bool {
        match self {
            Pattern::Expression(source) => expression_regex(source).is_match(text),
            Pattern::Regex { source, flags } => {
                let source = if flags.contains('i') { format!("(?i){source}") } else { source.clone() };
                Regex::new(&source).map(|re| re.is_match(text)).unwrap_or(false)
            }
        }
    }
}

/// A Cucumber Expression as an anchored regex. Unknown parameter types are
/// matched as any text, so the step still navigates.
fn expression_regex(source: &str) -> Regex {
    let mut out = String::from("^");
    let mut chars = source.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '{' {
            let mut name = String::new();
            for n in chars.by_ref() {
                if n == '}' {
                    break;
                }
                name.push(n);
            }
            let piece = match name.as_str() {
                "string" => r#""(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'"#,
                "int" => r"-?\d+",
                "float" => r"-?\d*\.?\d+",
                "word" => r"[^\s]+",
                _ => r".*",
            };
            out.push_str(&format!("(?:{piece})"));
        } else {
            out.push_str(&regex::escape(&c.to_string()));
        }
    }
    out.push('$');
    Regex::new(&out).unwrap_or_else(|_| Regex::new("$^").expect("never matches"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cucumber_expressions_match_typed_parameters() {
        let p = Pattern::Expression("{string} parolasıyla giriş yaparsam".to_owned());
        assert!(p.matches("\"demo-pass\" parolasıyla giriş yaparsam"));
        assert!(p.matches("'demo-pass' parolasıyla giriş yaparsam"));
        assert!(!p.matches("demo-pass parolasıyla giriş yaparsam"));

        let n = Pattern::Expression("I have {int} cucumbers".to_owned());
        assert!(n.matches("I have 12 cucumbers"));
        assert!(n.matches("I have -3 cucumbers"));
        assert!(!n.matches("I have three cucumbers"));
    }

    #[test]
    fn unknown_parameters_match_anything() {
        let p = Pattern::Expression("\"/api/orders\" adresine {method} isteği atarım".to_owned());
        assert!(p.matches("\"/api/orders\" adresine GET isteği atarım"));
    }

    #[test]
    fn regex_patterns_honour_the_i_flag() {
        let p = Pattern::Regex { source: "^user (.+) logs in$".to_owned(), flags: "i".to_owned() };
        assert!(p.matches("User admin logs in"));
        assert!(!p.matches("admin logs in"));
        let broken = Pattern::Regex { source: "(".to_owned(), flags: String::new() };
        assert!(!broken.matches("anything"));
    }
}
