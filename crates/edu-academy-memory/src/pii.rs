//! Phone-number matching/redaction and stored-name detection for inquiry text.
//!
//! The phone-number matcher implements the behaviour of:
//! `(?<![0-9])(?:\+82[-. ]?1[0-9]|01[0-9]|0[2-6][0-9]?)[-. ]?[0-9]{3,4}[-. ]?[0-9]{4}(?![0-9])`
//! by hand with explicit ASCII digit-boundary checks (no external regex crate).

fn is_sep(b: u8) -> bool {
    matches!(b, b'-' | b'.' | b' ')
}

fn all_digits(bytes: &[u8]) -> bool {
    bytes.iter().all(u8::is_ascii_digit)
}

/// Match `[-. ]?[0-9]{3,4}[-. ]?[0-9]{4}(?![0-9])` starting at `p_end`.
fn match_tail(b: &[u8], p_end: usize) -> Option<usize> {
    let mut i = p_end;
    if i < b.len() && is_sep(b[i]) {
        i += 1;
    }
    for mid_len in [4usize, 3] {
        if i + mid_len > b.len() || !all_digits(&b[i..i + mid_len]) {
            continue;
        }
        let mut j = i + mid_len;
        if j < b.len() && is_sep(b[j]) {
            j += 1;
        }
        if j + 4 > b.len() || !all_digits(&b[j..j + 4]) {
            continue;
        }
        let end = j + 4;
        if end == b.len() || !b[end].is_ascii_digit() {
            return Some(end);
        }
    }
    None
}

/// If a phone-number form starts at byte offset `start`, return its end offset.
fn phone_match_at(b: &[u8], start: usize) -> Option<usize> {
    if start > 0 && b[start - 1].is_ascii_digit() {
        return None;
    }
    // Branch 1: \+82[-. ]?1[0-9]
    if b[start..].starts_with(b"+82") {
        let mut i = start + 3;
        if i < b.len() && is_sep(b[i]) {
            i += 1;
        }
        if i + 2 <= b.len()
            && b[i] == b'1'
            && b[i + 1].is_ascii_digit()
            && let Some(end) = match_tail(b, i + 2)
        {
            return Some(end);
        }
        return None;
    }
    // Branch 2: 01[0-9]
    if start + 3 <= b.len()
        && b[start] == b'0'
        && b[start + 1] == b'1'
        && b[start + 2].is_ascii_digit()
    {
        return match_tail(b, start + 3);
    }
    // Branch 3: 0[2-6][0-9]?
    if start + 2 <= b.len() && b[start] == b'0' && (b'2'..=b'6').contains(&b[start + 1]) {
        if start + 3 <= b.len()
            && b[start + 2].is_ascii_digit()
            && let Some(end) = match_tail(b, start + 3)
        {
            return Some(end);
        }
        return match_tail(b, start + 2);
    }
    None
}

/// Whether `text` contains any phone-number form.
pub fn has_phone(text: &str) -> bool {
    let b = text.as_bytes();
    for i in 0..b.len() {
        if (b[i] == b'+' || b[i] == b'0') && phone_match_at(b, i).is_some() {
            return true;
        }
    }
    false
}

/// Replace every phone-number form in `text` with `[redacted]`.
pub fn redact_phones(text: &str) -> String {
    let b = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    let mut i = 0;
    while i < b.len() {
        if (b[i] == b'+' || b[i] == b'0')
            && let Some(end) = phone_match_at(b, i)
        {
            out.push_str(&text[last..i]);
            out.push_str("[redacted]");
            i = end;
            last = end;
            continue;
        }
        i += 1;
    }
    out.push_str(&text[last..]);
    out
}

/// Whether `text` holds the student's stored name (only when the name is at
/// least 2 Unicode characters long).
pub fn contains_stored_name(text: &str, name: &str) -> bool {
    name.chars().count() >= 2 && text.contains(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phone_matcher_matches_and_ignores_listed_cases() {
        for matched in [
            "010-0000-0000",
            "01000000000",
            "010.0000.0000",
            "010 0000 0000",
            "+82 10-0000-0000",
            "02-000-0000",
            "call 010-1234-5678 now",
            "연락처 031-123-4567입니다",
            "+82-10-1234-5678",
            "+821012345678",
            "021234567",
            "0212345678",
        ] {
            assert!(has_phone(matched), "expected match: {matched}");
        }
        for unmatched in [
            "2040-01-02",
            "20400102",
            "R-20400102-001",
            "9780000000000",
            "010123456789",
            "1010-0000-0000",
            "score 8 of 10 on 2040-01-02",
        ] {
            assert!(!has_phone(unmatched), "expected no match: {unmatched}");
        }
    }

    #[test]
    fn phone_redactor_masks_each_match_and_keeps_surrounding_text() {
        assert_eq!(
            redact_phones("reach 010-0000-0000 or 02-000-0000 on 2040-01-02"),
            "reach [redacted] or [redacted] on 2040-01-02"
        );
        assert_eq!(
            redact_phones("연락처 +82 10-0000-0000입니다"),
            "연락처 [redacted]입니다"
        );
        assert_eq!(redact_phones("no phone here"), "no phone here");
    }

    #[test]
    fn stored_name_matches_two_or_more_characters_only() {
        assert!(contains_stored_name(
            "about Invented Student",
            "Invented Student"
        ));
        assert!(contains_stored_name("가나 요청", "가나"));
        assert!(!contains_stored_name("가 요청", "가"));
        assert!(!contains_stored_name("a note", "a"));
        assert!(!contains_stored_name("anything", ""));
    }
}
