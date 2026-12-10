//! Pairing tokens: 80 random bits written as 16 Crockford base32 characters
//! in groups of four (e.g. `K7QX-M2PD-9W4H-T3NA`), easy to type on a phone.

/// Crockford base32: no I, L, O or U.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SYMBOLS: usize = 16;

/// A new random token.
pub fn generate() -> String {
    let mut bytes = [0u8; 10];
    getrandom::fill(&mut bytes).expect("no system random source");
    let mut bits: u128 = 0;
    for b in bytes {
        bits = (bits << 8) | b as u128;
    }
    let mut out = String::with_capacity(SYMBOLS + 3);
    for i in 0..SYMBOLS {
        if i > 0 && i % 4 == 0 {
            out.push('-');
        }
        let shift = 5 * (SYMBOLS - 1 - i);
        out.push(ALPHABET[((bits >> shift) & 31) as usize] as char);
    }
    out
}

/// Canonical form for comparing: upper case, no separators, and the letters
/// Crockford base32 leaves out read as the digits they look like.
pub fn normalize(token: &str) -> String {
    token
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            other => other,
        })
        .collect()
}

/// True if `token` has the shape of a generated token.
pub fn is_valid(token: &str) -> bool {
    let n = normalize(token);
    n.len() == SYMBOLS && n.bytes().all(|b| ALPHABET.contains(&b))
}

/// Compare a token typed on the phone with the expected one, in time that
/// doesn't depend on where they differ.
pub fn matches(expected: &str, given: &str) -> bool {
    let a = normalize(expected);
    let b = normalize(given);
    if a.is_empty() || a.len() != b.len() {
        return false;
    }
    a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_tokens_have_the_right_shape() {
        let t = generate();
        assert_eq!(t.len(), 19);
        assert_eq!(t.matches('-').count(), 3);
        assert!(is_valid(&t));
        assert_ne!(generate(), t);
    }

    #[test]
    fn matching_ignores_case_dashes_and_lookalikes() {
        assert!(matches("K7QX-M2PD-9W4H-T3NA", "k7qxm2pd9w4ht3na"));
        assert!(matches("K7QX-M2PD-9W4H-T3N0", "K7QX M2PD 9W4H T3NO"));
        assert!(matches("K7QX-M2PD-9W4H-T3N1", "k7qx-m2pd-9w4h-t3nl"));
        assert!(!matches("K7QX-M2PD-9W4H-T3NA", "K7QX-M2PD-9W4H-T3NB"));
        assert!(!matches("K7QX-M2PD-9W4H-T3NA", "K7QX-M2PD-9W4H-T3N"));
        assert!(!matches("", ""));
    }

    #[test]
    fn validity() {
        assert!(is_valid("0000-0000-0000-0000"));
        assert!(!is_valid("0000-0000-0000-000U"));
        assert!(!is_valid("short"));
    }
}
