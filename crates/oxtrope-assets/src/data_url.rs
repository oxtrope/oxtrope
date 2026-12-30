//! The Fetch data: URL processor: the body of a `data:` URL, for SVG `<image href>` in `submit_packet`. The
//! JS processor (`@oxtrope/2d/data-url` `processDataUrl`, over WHATWG URL as Node parses it) serves the
//! loaders and `fetch`; both run the vector list `testdata/data-urls.json`, so they cannot drift. The MIME
//! type picks no decoder, so only the body is returned here; the base64 test on the MIME type string is the
//! processor's.

/// Why the processor rejected a `data:` URL; the JS processor has the same reasons.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataUrlError {
    /// No `,` after the MIME type.
    NoComma,
    /// A `;base64` body that forgiving-base64 decode rejects.
    Base64,
}

impl DataUrlError {
    pub fn reason(self) -> &'static str {
        match self {
            Self::NoComma => "no comma after the MIME type",
            Self::Base64 => "the body is not forgiving-base64",
        }
    }
}

/// A C0 control or a space: the URL parser strips them at both ends, which Oxtrope does not do for
/// a scene address (such an address is not a supported one).
fn c0_or_space(c: char) -> bool {
    c <= ' '
}

/// The body of `raw` when it is a `data:` URL: `None` when it is not one (another scheme, no
/// scheme, a leading or trailing C0 control or space, or a URL WHATWG URL does not parse, such as
/// an invalid port), else the result of the Fetch data: URL processor run on the URL's
/// serialization without its fragment ([`serialize`]).
pub fn data_url(raw: &str) -> Option<Result<Vec<u8>, DataUrlError>> {
    if raw.starts_with(c0_or_space) || raw.ends_with(c0_or_space) {
        return None;
    }
    let input: String = raw
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .collect();
    let colon = input.find(':')?;
    let scheme = &input[..colon];
    let valid = scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        && scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    if !valid || !scheme.eq_ignore_ascii_case("data") {
        return None;
    }
    let rest = &input[colon + 1..];
    let rest = rest.split('#').next().unwrap_or("");
    Some(process(&serialize(rest)?))
}

/// The part of the URL record's serialization after `data:` (WHATWG URL, a non-special scheme):
/// after `//` an authority (credentials, an opaque or IPv6 host, a port of at most 65535; a
/// forbidden host code point, a missing host with credentials or a port, or a bad port is a parse
/// failure, `None`) and a path; after one `/` a path; with dot segments removed in both; else an
/// opaque path. Each component gets its percent-encode set; percent-decoding undoes the encoding,
/// so it changes the MIME type string only, never the body.
fn serialize(rest: &str) -> Option<String> {
    let Some(after) = rest.strip_prefix('/') else {
        let (path, query) = split_query(rest);
        let mut out = encode(path, |c| c < ' ');
        if let Some(q) = query {
            out.push('?');
            out.push_str(&encode(q, query_set));
        }
        return Some(out);
    };
    let Some(auth_rest) = after.strip_prefix('/') else {
        return Some(path(after, true, String::new()));
    };
    let end = auth_rest.find(['/', '?']).unwrap_or(auth_rest.len());
    let out = format!("//{}", authority(&auth_rest[..end])?);
    let rem = &auth_rest[end..];
    Some(match rem.strip_prefix('/') {
        Some(p) => path(p, false, out),
        // Path start state: no path, then the query if any.
        None => match rem.strip_prefix('?') {
            Some(q) => format!("{out}?{}", encode(q, query_set)),
            None => out,
        },
    })
}

fn split_query(s: &str) -> (&str, Option<&str>) {
    match s.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (s, None),
    }
}

/// The query percent-encode set (non-special) beyond C0 controls and non-ASCII.
fn query_set(c: char) -> bool {
    c <= ' ' || matches!(c, '"' | '#' | '<' | '>')
}

/// UTF-8 percent-encodes the code points in `set`, C0 controls, U+007F and non-ASCII.
fn encode(s: &str, set: impl Fn(char) -> bool) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if !(' '..='~').contains(&c) || set(c) {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// The path state from its first segment: `.`/`%2e` segments dropped and `..` ones popping the
/// last, as WHATWG URL does; `host_null` adds `/.` before a path starting with an empty segment.
fn path(input: &str, host_null: bool, mut out: String) -> String {
    let (p, query) = split_query(input);
    let single = |b: &str| b == "." || b.eq_ignore_ascii_case("%2e");
    let double = |b: &str| {
        let b = b.to_ascii_lowercase();
        matches!(b.as_str(), ".." | ".%2e" | "%2e." | "%2e%2e")
    };
    let parts: Vec<&str> = p.split('/').collect();
    let mut segments: Vec<String> = Vec::new();
    for (i, part) in parts.iter().enumerate() {
        let last = i + 1 == parts.len();
        let buf = encode(part, |c| {
            query_set(c) || matches!(c, '?' | '^' | '`' | '{' | '}')
        });
        if double(&buf) {
            segments.pop();
            if last {
                segments.push(String::new());
            }
        } else if single(&buf) {
            if last {
                segments.push(String::new());
            }
        } else {
            segments.push(buf);
        }
    }
    if host_null && segments.len() > 1 && segments[0].is_empty() {
        out.push_str("/.");
    }
    for seg in segments {
        out.push('/');
        out.push_str(&seg);
    }
    if let Some(q) = query {
        out.push('?');
        out.push_str(&encode(q, query_set));
    }
    out
}

/// An authority of a non-special URL, serialized; `None` = a parse failure.
fn authority(a: &str) -> Option<String> {
    let (userinfo, hostport) = match a.rfind('@') {
        Some(i) => (Some(&a[..i]), &a[i + 1..]),
        None => (None, a),
    };
    let mut out = String::new();
    if let Some(info) = userinfo {
        if hostport.is_empty() {
            return None;
        }
        let userinfo_set = |c: char| {
            query_set(c)
                || matches!(
                    c,
                    '?' | '^'
                        | '`'
                        | '{'
                        | '}'
                        | '/'
                        | ':'
                        | ';'
                        | '='
                        | '@'
                        | '['
                        | '\\'
                        | ']'
                        | '|'
                )
        };
        let (user, pass) = info.split_once(':').unwrap_or((info, ""));
        if !user.is_empty() || !pass.is_empty() {
            out.push_str(&encode(user, userinfo_set));
            if !pass.is_empty() {
                out.push(':');
                out.push_str(&encode(pass, userinfo_set));
            }
            out.push('@');
        }
    }
    let (host, port) = if hostport.starts_with('[') {
        let close = hostport.find(']')?;
        let after = &hostport[close + 1..];
        let port = if after.is_empty() {
            None
        } else {
            Some(after.strip_prefix(':')?)
        };
        (&hostport[..=close], port)
    } else {
        match hostport.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (hostport, None),
        }
    };
    if host.is_empty() && port.is_some() {
        return None;
    }
    if let Some(v6) = host.strip_prefix('[') {
        let addr: std::net::Ipv6Addr = v6.strip_suffix(']')?.parse().ok()?;
        out.push_str(&format!("[{}]", ipv6(addr.segments())));
    } else {
        let forbidden = |c: char| {
            matches!(
                c,
                '\0' | '\t'
                    | '\n'
                    | '\r'
                    | ' '
                    | '#'
                    | '/'
                    | ':'
                    | '<'
                    | '>'
                    | '?'
                    | '@'
                    | '['
                    | '\\'
                    | ']'
                    | '^'
                    | '|'
            )
        };
        if host.contains(forbidden) {
            return None;
        }
        out.push_str(&encode(host, |_| false));
    }
    if let Some(p) = port.filter(|p| !p.is_empty()) {
        if !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let digits = p.trim_start_matches('0');
        if digits.len() > 5 {
            return None;
        }
        let n: u32 = if digits.is_empty() {
            0
        } else {
            digits.parse().ok()?
        };
        if n > 65535 {
            return None;
        }
        out.push_str(&format!(":{n}"));
    }
    Some(out)
}

/// The WHATWG URL IPv6 serializer: lowercase hex pieces, the first longest run of two or more zero
/// pieces compressed to `::`.
fn ipv6(pieces: [u16; 8]) -> String {
    let (mut best, mut best_len) = (None, 1);
    let mut i = 0;
    while i < 8 {
        let run = pieces[i..].iter().take_while(|&&p| p == 0).count();
        if run > best_len {
            (best, best_len) = (Some(i), run);
        }
        i += run.max(1);
    }
    let mut out = String::new();
    let mut i = 0;
    while i < 8 {
        if Some(i) == best {
            out.push_str(if i == 0 { "::" } else { ":" });
            i += best_len;
            continue;
        }
        out.push_str(&format!("{:x}", pieces[i]));
        if i < 7 {
            out.push(':');
        }
        i += 1;
    }
    out
}

/// The processor's steps from the serialized URL after `data:`.
fn process(serialized: &str) -> Result<Vec<u8>, DataUrlError> {
    let comma = serialized.find(',').ok_or(DataUrlError::NoComma)?;
    let mime = serialized[..comma].trim_matches(|c: char| c.is_ascii_whitespace());
    let body = percent_decode(&serialized.as_bytes()[comma + 1..]);
    if is_base64(mime) {
        forgiving_base64(&body).ok_or(DataUrlError::Base64)
    } else {
        Ok(body)
    }
}

/// The MIME type string ends with `;`, zero or more spaces and `base64` (ASCII case-insensitive).
fn is_base64(mime: &str) -> bool {
    let Some(head) = mime.len().checked_sub(6) else {
        return false;
    };
    mime.is_char_boundary(head)
        && mime[head..].eq_ignore_ascii_case("base64")
        && mime[..head].trim_end_matches(' ').ends_with(';')
}

/// WHATWG URL percent-decode: `%` and two hex digits is a byte, any other `%` stays.
fn percent_decode(input: &[u8]) -> Vec<u8> {
    let hex = |b: u8| (b as char).to_digit(16);
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        if input[i] == b'%'
            && let (Some(h), Some(l)) = (
                input.get(i + 1).and_then(|&b| hex(b)),
                input.get(i + 2).and_then(|&b| hex(b)),
            )
        {
            out.push((h * 16 + l) as u8);
            i += 3;
        } else {
            out.push(input[i]);
            i += 1;
        }
    }
    out
}

/// Infra forgiving-base64 decode over the isomorphic decode of `input` (a byte is a code point of
/// the same value, so any byte above 0x7F is outside the alphabet). `None` = failure.
fn forgiving_base64(input: &[u8]) -> Option<Vec<u8>> {
    let mut data: Vec<u8> = input
        .iter()
        .copied()
        .filter(|b| !matches!(b, b'\t' | b'\n' | 0x0c | b'\r' | b' '))
        .collect();
    if data.len().is_multiple_of(4) {
        if data.ends_with(b"==") {
            data.truncate(data.len() - 2);
        } else if data.ends_with(b"=") {
            data.truncate(data.len() - 1);
        }
    }
    if data.len() % 4 == 1 {
        return None;
    }
    let value = |b: u8| match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    };
    let mut out = Vec::with_capacity(data.len() / 4 * 3 + 2);
    let (mut buffer, mut bits) = (0u32, 0u32);
    for b in data {
        buffer = (buffer << 6) | u32::from(value(b)?);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shared vector list (`testdata/data-urls.json`), as the JS processor runs it
    /// (`packages/2d/test/data-url.test.ts`): the body, a failure, or not a `data:` URL.
    #[test]
    fn the_shared_vector_list() {
        let json: serde_json::Value =
            serde_json::from_str(include_str!("../testdata/data-urls.json")).unwrap();
        let vectors = json["vectors"].as_array().unwrap();
        assert!(vectors.len() > 30);
        for v in vectors {
            let url = v["url"].as_str().unwrap();
            let got = data_url(url);
            if v["notData"] == true {
                assert_eq!(got, None, "{url:?}");
            } else if v["fail"] == true {
                assert!(matches!(got, Some(Err(_))), "{url:?}: {got:?}");
            } else {
                let want = match (v["text"].as_str(), v["hex"].as_str()) {
                    (Some(t), _) => t.as_bytes().to_vec(),
                    (None, Some(h)) => (0..h.len())
                        .step_by(2)
                        .map(|i| u8::from_str_radix(&h[i..i + 2], 16).unwrap())
                        .collect(),
                    _ => panic!("{url:?}: no body"),
                };
                assert_eq!(got, Some(Ok(want)), "{url:?}");
            }
        }
    }

    #[test]
    fn failure_reasons() {
        assert_eq!(
            data_url("data:text/plain"),
            Some(Err(DataUrlError::NoComma))
        );
        assert_eq!(data_url("data:;base64,a"), Some(Err(DataUrlError::Base64)));
    }
}
