//! WHATWG URLSearchParams subset (parse / serialize / get / set / delete).
//! Matches Node's `new URLSearchParams(...)` byte-for-byte for the operations
//! used by timeline `query()` and premium page URL rewriting.

#[derive(Debug, Clone, Default)]
pub struct UrlSearchParams {
    pub pairs: Vec<(String, String)>,
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_component(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'+' {
            out.push(b' ');
            i += 1;
        } else if b == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
            } else {
                out.push(b);
                i += 1;
            }
        } else {
            out.push(b);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn encode_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        let c = *b;
        let allowed = c.is_ascii_alphanumeric() || c == b'*' || c == b'-' || c == b'.' || c == b'_';
        if c == b' ' {
            out.push('+');
        } else if allowed {
            out.push(c as char);
        } else {
            out.push_str(&format!("%{:02X}", c));
        }
    }
    out
}

impl UrlSearchParams {
    pub fn parse(input: &str) -> Self {
        let mut pairs = Vec::new();
        if input.is_empty() {
            return Self { pairs };
        }
        for part in input.split('&') {
            if part.is_empty() {
                continue;
            }
            let (name, value) = match part.find('=') {
                Some(idx) => (&part[..idx], &part[idx + 1..]),
                None => (part, ""),
            };
            pairs.push((decode_component(name), decode_component(value)));
        }
        Self { pairs }
    }

    pub fn to_string(&self) -> String {
        self.pairs
            .iter()
            .map(|(k, v)| format!("{}={}", encode_component(k), encode_component(v)))
            .collect::<Vec<_>>()
            .join("&")
    }

    pub fn get(&self, name: &str) -> Option<String> {
        self.pairs.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone())
    }

    pub fn set(&mut self, name: &str, value: &str) {
        let mut found = None;
        for (i, (k, _)) in self.pairs.iter().enumerate() {
            if k == name {
                found = Some(i);
                break;
            }
        }
        match found {
            Some(idx) => {
                self.pairs[idx].1 = value.to_string();
                let mut i = idx + 1;
                while i < self.pairs.len() {
                    if self.pairs[i].0 == name {
                        self.pairs.remove(i);
                    } else {
                        i += 1;
                    }
                }
            }
            None => self.pairs.push((name.to_string(), value.to_string())),
        }
    }

    pub fn delete(&mut self, name: &str) {
        self.pairs.retain(|(k, _)| k != name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_like_whatwg_url_search_params() {
        let mut sp = UrlSearchParams::default();
        sp.set("a", "x y*z~!'()/:#@=+&");
        assert_eq!(sp.to_string(), "a=x+y*z%7E%21%27%28%29%2F%3A%23%40%3D%2B%26");
    }

    #[test]
    fn parses_duplicates_plus_and_utf8() {
        let sp = UrlSearchParams::parse("a=1&a=2&b=x+y&c=%E4%B8%AD");
        assert_eq!(sp.get("a").as_deref(), Some("1"));
        assert_eq!(sp.get("b").as_deref(), Some("x y"));
        assert_eq!(sp.get("c").as_deref(), Some("中"));
        assert_eq!(sp.to_string(), "a=1&a=2&b=x+y&c=%E4%B8%AD");
    }

    #[test]
    fn set_replaces_in_place_and_delete_drops_key() {
        let mut sp = UrlSearchParams::parse("a=1&b=2");
        sp.delete("a");
        sp.set("b", "z");
        sp.set("profile", "premium");
        assert_eq!(sp.to_string(), "b=z&profile=premium");
    }

    #[test]
    fn empty_input_serializes_empty() {
        assert_eq!(UrlSearchParams::parse("").to_string(), "");
    }
}
