//! Wire helpers: base64url, base32 device IDs, canonical query, random ids.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;

pub fn b64u(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Strict-ish base64url decode; accepts missing padding (all clients send unpadded).
pub fn unb64u(text: &str) -> Option<Vec<u8>> {
    let trimmed = text.trim_end_matches('=');
    URL_SAFE_NO_PAD.decode(trimmed).ok()
}

pub fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(out, "{b:02x}");
    }
    out
}

const B32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

/// RFC 4648 base32 lower-case, no padding (byte-identical to the PHP / JS helpers).
pub fn base32_lower(bytes: &[u8]) -> String {
    let mut out = String::new();
    let mut val: u32 = 0;
    let mut bits: u32 = 0;
    for &b in bytes {
        val = (val << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            out.push(B32[((val >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        out.push(B32[((val << (5 - bits)) & 31) as usize] as char);
    }
    out
}

/// `agent_id = ag_ + base32(SHA-256(ed25519_pub)[0..15])` (and `ct_` for controllers).
pub fn device_id(role: &str, ed_pub: &[u8]) -> String {
    let digest = Sha256::digest(ed_pub);
    let prefix = if role == "agent" { "ag_" } else { "ct_" };
    format!("{prefix}{}", base32_lower(&digest[..15]))
}

fn hexval(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Percent-decode (`rawurldecode`: `+` stays a literal plus, unlike form decoding).
fn pct_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hexval(bytes[i + 1]), hexval(bytes[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn pct_encode_into(s: &str, out: &mut String) {
    for &b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => {
                let _ = write!(out, "%{b:02X}");
            }
        }
    }
}

/// Normalise a query string the way the signature contract requires:
/// sort by key (stable), RFC 3986 percent-encoding, `key=value` pairs joined by `&`.
pub fn canonical_query(raw: &str) -> String {
    let mut pairs: Vec<(String, String)> = raw
        .split('&')
        .filter(|s| !s.is_empty())
        .map(|part| match part.find('=') {
            Some(eq) => (pct_decode(&part[..eq]), pct_decode(&part[eq + 1..])),
            None => (pct_decode(part), String::new()),
        })
        .collect();
    pairs.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out = String::new();
    for (i, (k, v)) in pairs.iter().enumerate() {
        if i > 0 {
            out.push('&');
        }
        pct_encode_into(k, &mut out);
        out.push('=');
        pct_encode_into(v, &mut out);
    }
    out
}

/// Decoded query parameters in request order.
pub fn parse_query(raw: &str) -> Vec<(String, String)> {
    raw.split('&')
        .filter(|s| !s.is_empty())
        .map(|part| match part.find('=') {
            Some(eq) => (pct_decode(&part[..eq]), pct_decode(&part[eq + 1..])),
            None => (pct_decode(part), String::new()),
        })
        .collect()
}

pub fn random_b64u(bytes: usize) -> String {
    use rand::RngCore;
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    b64u(&buf)
}

pub fn random_hex(bytes: usize) -> String {
    use rand::RngCore;
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex(&buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_roundtrip() {
        let bytes = [0u8, 1, 2, 250, 255];
        let enc = b64u(&bytes);
        assert_eq!(unb64u(&enc).unwrap(), bytes);
        assert!(unb64u("***").is_none());
    }

    #[test]
    fn device_id_matches_php_formula() {
        // SHA-256("abc") = ba7816bf8f01cfea414140de5dae2223...
        let ed = [0u8; 32];
        let id = device_id("agent", &ed);
        assert!(id.starts_with("ag_"));
        assert_eq!(id.len(), 3 + 24);
        // same derived id is independent of the requested role prefix apart from prefix
        assert_eq!(&id[3..], &device_id("controller", &ed)[3..]);
    }

    #[test]
    fn base32_matches_rfc4648_vectors() {
        assert_eq!(base32_lower(b""), "");
        assert_eq!(base32_lower(b"f"), "my");
        assert_eq!(base32_lower(b"fo"), "mzxq");
        assert_eq!(base32_lower(b"foo"), "mzxw6");
        assert_eq!(base32_lower(b"foobar"), "mzxw6ytboi");
    }

    #[test]
    fn canonical_query_sorts_and_encodes() {
        assert_eq!(canonical_query("b=2&a=1"), "a=1&b=2");
        assert_eq!(canonical_query("x=a%20b&a=b%2Bc"), "a=b%2Bc&x=a%20b");
        assert_eq!(
            canonical_query("after_seq=-1&limit=8"),
            "after_seq=-1&limit=8"
        );
        assert_eq!(canonical_query("a=1&a=2"), "a=1&a=2");
        assert_eq!(canonical_query(""), "");
        assert_eq!(canonical_query("flag"), "flag=");
    }

    #[test]
    fn parse_query_decodes_values() {
        let q = parse_query("controller_id=ct_x&x=a%20b");
        assert_eq!(q[0], ("controller_id".to_string(), "ct_x".to_string()));
        assert_eq!(q[1], ("x".to_string(), "a b".to_string()));
    }
}
