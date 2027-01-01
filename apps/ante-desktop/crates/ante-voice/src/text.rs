//! Transcript cleaning. Ported from Ante Parrot `engine.rs` (MIT, Humanitas Labs).

/// Collapse every control character and run of whitespace (newlines, tabs, U+2028) to one space.
/// This is why a transcript can never carry Enter or a terminal escape into a composer.
pub fn clean_draft(text: &str) -> String {
    text.split(|ch: char| ch.is_control() || ch.is_whitespace())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_submission_and_terminal_control_bytes() {
        let draft = clean_draft("\r\nReview\tSignet’s Order → Filler\u{1b}[31m\u{0}\u{2028}flow 🦜");
        assert_eq!(draft, "Review Signet’s Order → Filler [31m flow 🦜");
        assert!(!draft.chars().any(char::is_control));
    }

    #[test]
    fn empty_and_whitespace_only_become_empty() {
        assert_eq!(clean_draft(""), "");
        assert_eq!(clean_draft(" \n\t\r "), "");
    }
}
