//! Private, local vocabulary hints and explicit literal substitutions; never acoustic training.
//!
//! Logic ported from Ante Parrot `dictionary.rs` (MIT, Humanitas Labs): validation, limits, `prompt()` and
//! `apply()`. Storage is rewritten for macOS in `storage.rs` and lives at `<app data>/voice/dictionary.json`.
use crate::{storage::Store, VoiceError};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, path::Path};

pub const MAX_FILE: u64 = 64 * 1024;
pub const MAX_ENTRIES: usize = 128;
pub const MAX_ALIASES: usize = 16;
pub const MAX_TEXT: usize = 256;
pub const MAX_PROMPT: usize = 1024;
pub const FILE_NAME: &str = "dictionary.json";

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Dictionary {
    pub terms: Vec<Term>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Term {
    pub canonical: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub pronunciation: Option<String>,
    #[serde(default = "enabled")]
    pub enabled: bool,
}

fn enabled() -> bool {
    true
}

fn valid_text(s: &str) -> bool {
    !s.trim().is_empty()
        && s.len() <= MAX_TEXT
        && !s.chars().any(|c| {
            c.is_control()
                || matches!(c, '\u{2028}' | '\u{2029}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
}

impl Dictionary {
    pub fn validate(&self) -> Result<(), VoiceError> {
        let bad = VoiceError::Dictionary;
        if self.terms.len() > MAX_ENTRIES {
            return Err(bad);
        }
        let mut names = HashSet::new();
        let mut aliases = HashSet::new();
        for term in &self.terms {
            if !(valid_text(&term.canonical) && names.insert(term.canonical.to_lowercase())) {
                return Err(bad);
            }
            if term.aliases.len() > MAX_ALIASES || !term.pronunciation.as_deref().is_none_or(valid_text) {
                return Err(bad);
            }
            for alias in &term.aliases {
                if !valid_text(alias) || (term.enabled && !aliases.insert(alias.to_lowercase())) {
                    return Err(bad);
                }
            }
        }
        Ok(())
    }

    /// Parse and validate a dictionary file's bytes.
    pub fn parse(data: &[u8]) -> Result<Self, VoiceError> {
        if data.len() as u64 > MAX_FILE {
            return Err(VoiceError::Dictionary);
        }
        let d: Self = serde_json::from_slice(data).map_err(|_| VoiceError::Dictionary)?;
        d.validate()?;
        Ok(d)
    }

    pub fn to_bytes(&self) -> Result<Vec<u8>, VoiceError> {
        self.validate()?;
        let bytes = serde_json::to_vec_pretty(self).map_err(|_| VoiceError::Dictionary)?;
        if bytes.len() as u64 > MAX_FILE {
            return Err(VoiceError::Dictionary);
        }
        Ok(bytes)
    }

    /// Load from `<base>/voice/dictionary.json`. A missing file is an empty dictionary.
    pub fn load(base: &Path) -> Result<Self, VoiceError> {
        match Store::new(base, VoiceError::Dictionary).read(FILE_NAME, MAX_FILE)? {
            None => Ok(Self::default()),
            Some(data) => Self::parse(&data),
        }
    }

    /// Validate and replace `<base>/voice/dictionary.json` (0600, atomic).
    pub fn save(&self, base: &Path) -> Result<(), VoiceError> {
        let bytes = self.to_bytes()?;
        Store::new(base, VoiceError::Dictionary).write(FILE_NAME, &bytes)
    }

    /// Canonical spellings of enabled terms, comma separated, as Whisper's initial prompt (<= 1024 bytes).
    pub fn prompt(&self) -> String {
        let mut prompt = String::new();
        for term in self.terms.iter().filter(|t| t.enabled) {
            let separator = if prompt.is_empty() { "" } else { ", " };
            if prompt.len() + separator.len() + term.canonical.len() > MAX_PROMPT {
                break;
            }
            prompt.push_str(separator);
            prompt.push_str(&term.canonical);
        }
        prompt
    }

    /// Literal, case-insensitive, whole-word, longest-match, non-cascading alias replacement.
    pub fn apply(&self, input: &str) -> String {
        if !self.terms.iter().any(|t| t.enabled && !t.aliases.is_empty()) {
            return input.to_owned();
        }
        let word = regex::Regex::new(r"^\w$").expect("static regex");
        let is_word = |c: char| word.is_match(c.encode_utf8(&mut [0; 4]));
        let aliases: Vec<_> = self
            .terms
            .iter()
            .filter(|t| t.enabled)
            .flat_map(|t| t.aliases.iter().map(move |a| (a, &t.canonical)))
            .map(|(a, c)| (regex::Regex::new(&format!("(?i)^{}", regex::escape(a))).expect("escaped regex"), c))
            .collect();
        // Choose the longest actual input span, not lowercased byte lengths. Scan original text only:
        // generated canonical forms never cascade.
        let mut out = String::new();
        let mut offset = 0;
        while offset < input.len() {
            let rest = &input[offset..];
            let previous = input[..offset].chars().next_back();
            let best = aliases
                .iter()
                .filter_map(|(re, canonical)| {
                    let found = re.find(rest)?;
                    if previous.is_some_and(is_word) || rest[found.end()..].chars().next().is_some_and(is_word) {
                        return None;
                    }
                    Some((found.end(), canonical.as_str()))
                })
                .max_by_key(|(len, _)| *len);
            if let Some((len, canonical)) = best {
                out.push_str(canonical);
                offset += len;
            } else {
                let c = rest.chars().next().unwrap();
                out.push(c);
                offset += c.len_utf8();
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Dictionary {
        Dictionary {
            terms: vec![
                Term {
                    canonical: "Target".into(),
                    aliases: vec!["test".into(), "test phrase".into(), "écho".into()],
                    pronunciation: Some("human note".into()),
                    enabled: true,
                },
                Term { canonical: "Other".into(), aliases: vec!["Target".into()], pronunciation: None, enabled: true },
            ],
        }
    }

    #[test]
    fn literal_unicode_longest_and_no_cascade() {
        let d = sample();
        assert_eq!(
            d.apply("TEST phrase, test! testing _test test2 éÉcho ÉCHO e\u{301}test"),
            "Target, Target! testing _test test2 éÉcho Target e\u{301}test"
        );
        assert_eq!(d.apply("test  phrase"), "Target  phrase");
        assert_eq!(d.prompt(), "Target, Other");
    }

    #[test]
    fn bounds_controls_disabled_empty() {
        let mut d = sample();
        d.terms[0].enabled = false;
        assert_eq!(d.apply("test"), "test");
        assert!(!d.prompt().contains("human note"));
        d.terms[0].canonical = "bad\nterm".into();
        assert!(d.validate().is_err());
        let mut d = sample();
        d.terms[0].aliases.push("bad\talias".into());
        assert!(d.validate().is_err());
        let d = Dictionary {
            terms: (0..128)
                .map(|i| Term { canonical: format!("{i}{}", "é".repeat(120)), aliases: vec![], pronunciation: None, enabled: true })
                .collect(),
        };
        d.validate().unwrap();
        assert!(d.prompt().len() <= MAX_PROMPT);
        assert_eq!(Dictionary::default().apply("unchanged"), "unchanged");
        assert!(Dictionary::default().prompt().is_empty());
    }

    #[test]
    fn limits_are_enforced() {
        let too_many = Dictionary {
            terms: (0..129).map(|i| Term { canonical: format!("t{i}"), aliases: vec![], pronunciation: None, enabled: true }).collect(),
        };
        assert!(too_many.validate().is_err());
        let mut d = sample();
        d.terms[0].aliases = (0..17).map(|i| format!("a{i}")).collect();
        assert!(d.validate().is_err());
        let mut d = sample();
        d.terms[0].canonical = "x".repeat(257);
        assert!(d.validate().is_err());
        let mut d = sample();
        d.terms[1].canonical = "target".into();
        assert!(d.validate().is_err(), "canonical names are unique, case-insensitively");
        let mut d = sample();
        d.terms[1].aliases = vec!["TEST".into()];
        assert!(d.validate().is_err(), "enabled aliases are unique");
        d.terms[1].enabled = false;
        d.validate().unwrap();
        let mut d = sample();
        d.terms[0].canonical = "zero\u{200b}width".into();
        assert!(d.validate().is_err());
    }

    #[test]
    fn rejects_unknown_fields_oversize_and_garbage() {
        assert!(Dictionary::parse(br#"{"terms":[],"extra":1}"#).is_err());
        assert!(Dictionary::parse(br#"{"terms":[{"canonical":"A","surprise":true}]}"#).is_err());
        assert!(Dictionary::parse(b"private malformed contents").is_err());
        assert!(Dictionary::parse(&vec![b' '; MAX_FILE as usize + 1]).is_err());
        let d = Dictionary::parse(br#"{"terms":[{"canonical":"A"}]}"#).unwrap();
        assert!(d.terms[0].enabled && d.terms[0].aliases.is_empty());
    }

    #[test]
    fn errors_never_echo_contents() {
        let msg = Dictionary::parse(b"secret-name-123").unwrap_err().to_string();
        assert!(!msg.contains("secret"));
    }

    #[cfg(unix)]
    mod storage {
        use super::*;
        use std::os::unix::fs::{symlink, PermissionsExt};

        #[test]
        fn round_trips_at_0600_in_a_0700_directory() {
            let base = tempfile::tempdir().unwrap();
            assert!(Dictionary::load(base.path()).unwrap().terms.is_empty());
            sample().save(base.path()).unwrap();
            assert_eq!(Dictionary::load(base.path()).unwrap(), sample());
            let dir = base.path().join("voice");
            assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(std::fs::metadata(dir.join(FILE_NAME)).unwrap().permissions().mode() & 0o777, 0o600);
            // replace
            Dictionary::default().save(base.path()).unwrap();
            assert!(Dictionary::load(base.path()).unwrap().terms.is_empty());
        }

        #[test]
        fn refuses_a_symlinked_file_and_a_symlinked_directory() {
            let base = tempfile::tempdir().unwrap();
            let elsewhere = tempfile::tempdir().unwrap();
            sample().save(base.path()).unwrap();
            let file = base.path().join("voice").join(FILE_NAME);
            std::fs::remove_file(&file).unwrap();
            std::fs::write(elsewhere.path().join("d.json"), br#"{"terms":[]}"#).unwrap();
            std::fs::set_permissions(elsewhere.path().join("d.json"), std::fs::Permissions::from_mode(0o600)).unwrap();
            symlink(elsewhere.path().join("d.json"), &file).unwrap();
            assert_eq!(Dictionary::load(base.path()), Err(VoiceError::Dictionary));
            assert_eq!(sample().save(base.path()), Err(VoiceError::Dictionary));

            let base2 = tempfile::tempdir().unwrap();
            symlink(elsewhere.path(), base2.path().join("voice")).unwrap();
            assert_eq!(sample().save(base2.path()), Err(VoiceError::Dictionary));
            assert_eq!(Dictionary::load(base2.path()), Err(VoiceError::Dictionary));
            assert!(!elsewhere.path().join(FILE_NAME).exists());
        }

        #[test]
        fn refuses_loose_permissions_and_malformed_files() {
            let base = tempfile::tempdir().unwrap();
            sample().save(base.path()).unwrap();
            let file = base.path().join("voice").join(FILE_NAME);
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(Dictionary::load(base.path()), Err(VoiceError::Dictionary));
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
            std::fs::write(&file, b"private malformed contents").unwrap();
            assert_eq!(Dictionary::load(base.path()), Err(VoiceError::Dictionary));
            std::fs::remove_file(&file).unwrap();
            assert!(Dictionary::load(base.path()).unwrap().terms.is_empty());
        }

        #[test]
        fn an_invalid_dictionary_is_never_written() {
            let base = tempfile::tempdir().unwrap();
            let mut d = sample();
            d.terms[0].canonical = "bad\nterm".into();
            assert!(d.save(base.path()).is_err());
            assert!(!base.path().join("voice").join(FILE_NAME).exists());
        }
    }
}
