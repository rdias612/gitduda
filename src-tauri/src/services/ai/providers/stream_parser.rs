//! Incremental UTF-8-safe framing parsers for SSE and NDJSON streaming responses.

use serde::de::DeserializeOwned;

/// Accumulates raw TCP/HTTP byte chunks and yields complete `\n`-delimited lines
/// (stripping trailing `\r`), preserving incomplete lines and multibyte UTF-8
/// sequences across chunk boundaries.
#[derive(Debug, Default)]
pub(crate) struct LineStreamBuffer {
    buf: Vec<u8>,
}

impl LineStreamBuffer {
    pub fn new() -> Self {
        Self { buf: Vec::new() }
    }

    /// Push a raw byte chunk and extract all complete lines terminated by `\n`.
    pub fn push_bytes(&mut self, bytes: &[u8]) -> Vec<String> {
        if bytes.is_empty() {
            return Vec::new();
        }
        self.buf.extend_from_slice(bytes);

        let mut lines = Vec::new();
        let mut cursor = 0;

        while let Some(rel_pos) = self.buf[cursor..].iter().position(|&b| b == b'\n') {
            let line_end = cursor + rel_pos;
            let trimmed_end = if line_end > cursor && self.buf[line_end - 1] == b'\r' {
                line_end - 1
            } else {
                line_end
            };
            lines.push(decode_utf8_safe(&self.buf[cursor..trimmed_end]));
            cursor = line_end + 1;
        }

        if cursor > 0 {
            self.buf.drain(..cursor);
        }

        lines
    }

    /// Flush any remaining bytes buffered without a trailing `\n` at EOF.
    pub fn finish(&mut self) -> Option<String> {
        if self.buf.is_empty() {
            return None;
        }
        let mut raw = std::mem::take(&mut self.buf);
        if raw.last() == Some(&b'\r') {
            raw.pop();
        }
        Some(decode_utf8_owned_safe(raw))
    }
}

fn decode_utf8_safe(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => String::from_utf8_lossy(bytes).into_owned(),
    }
}

fn decode_utf8_owned_safe(bytes: Vec<u8>) -> String {
    match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    }
}

/// A parsed Server-Sent Events (SSE) message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SseEvent {
    pub event: Option<String>,
    pub data: String,
}

/// Extract the payload of an SSE `data:` line, removing at most one leading
/// space after the colon per the WHATWG EventSource specification.
pub(crate) fn parse_sse_data_line(line: &str) -> Option<&str> {
    line.strip_prefix("data:")
        .map(|rest| rest.strip_prefix(' ').unwrap_or(rest))
}

/// Incremental parser for Server-Sent Events (SSE) byte streams.
#[derive(Debug, Default)]
pub(crate) struct SseParser {
    lines: LineStreamBuffer,
    current_event: Option<String>,
    data_lines: Vec<String>,
}

impl SseParser {
    pub fn new() -> Self {
        Self {
            lines: LineStreamBuffer::new(),
            current_event: None,
            data_lines: Vec::new(),
        }
    }

    /// Feed raw bytes and collect all complete SSE events delimited by blank lines.
    pub fn push_bytes(&mut self, bytes: &[u8]) -> Vec<SseEvent> {
        let mut events = Vec::new();
        for line in self.lines.push_bytes(bytes) {
            if let Some(event) = self.process_line(line) {
                events.push(event);
            }
        }
        events
    }

    /// Flush any trailing line and pending SSE event when the stream reaches EOF.
    pub fn finish(&mut self) -> Option<SseEvent> {
        if let Some(last_line) = self.lines.finish() {
            if let Some(event) = self.process_line(last_line) {
                return Some(event);
            }
        }
        self.flush_event()
    }

    fn process_line(&mut self, line: String) -> Option<SseEvent> {
        if line.is_empty() {
            return self.flush_event();
        }
        if line.starts_with(':') {
            return None;
        }
        if let Some(event_name) = line.strip_prefix("event:") {
            let trimmed = event_name.strip_prefix(' ').unwrap_or(event_name);
            self.current_event = Some(trimmed.to_string());
            return None;
        }
        if let Some(data) = parse_sse_data_line(&line) {
            self.data_lines.push(data.to_string());
            return None;
        }
        None
    }

    fn flush_event(&mut self) -> Option<SseEvent> {
        if self.data_lines.is_empty() {
            self.current_event = None;
            return None;
        }
        let data = self.data_lines.join("\n");
        self.data_lines.clear();
        let event = self.current_event.take();
        Some(SseEvent { event, data })
    }
}

/// Incremental parser for newline-delimited JSON (NDJSON) byte streams.
#[derive(Debug, Default)]
pub(crate) struct NdjsonParser {
    lines: LineStreamBuffer,
}

impl NdjsonParser {
    pub fn new() -> Self {
        Self {
            lines: LineStreamBuffer::new(),
        }
    }

    /// Feed raw bytes and yield all complete non-empty trimmed JSON lines.
    pub fn push_bytes(&mut self, bytes: &[u8]) -> Vec<String> {
        self.lines
            .push_bytes(bytes)
            .into_iter()
            .filter_map(|line| {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            })
            .collect()
    }

    /// Flush any trailing non-empty JSON line at EOF.
    pub fn finish(&mut self) -> Option<String> {
        self.lines.finish().and_then(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        })
    }
}

/// Deserialize a single NDJSON line, returning `Ok(None)` for blank lines.
pub(crate) fn parse_ndjson_line<T: DeserializeOwned>(
    line: &str,
) -> Result<Option<T>, serde_json::Error> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    serde_json::from_str(trimmed).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[test]
    fn line_buffer_handles_split_chunks_and_crlf() {
        let mut buf = LineStreamBuffer::new();
        assert!(buf.push_bytes(b"hel").is_empty());
        assert!(buf.push_bytes(b"lo\r").is_empty());
        assert_eq!(
            buf.push_bytes(b"\nworld\r\ntrailing"),
            vec!["hello", "world"]
        );
        assert_eq!(buf.finish().as_deref(), Some("trailing"));
        assert_eq!(buf.finish(), None);
    }

    #[test]
    fn line_buffer_preserves_multibyte_utf8_across_byte_boundaries() {
        let mut buf = LineStreamBuffer::new();
        let payload = "Olá 🚀 日本語 ç\nFim ✨".as_bytes();
        let mut collected = Vec::new();

        for byte in payload {
            collected.extend(buf.push_bytes(std::slice::from_ref(byte)));
        }
        if let Some(last) = buf.finish() {
            collected.push(last);
        }

        assert_eq!(collected, vec!["Olá 🚀 日本語 ç", "Fim ✨"]);
    }

    #[test]
    fn line_buffer_handles_invalid_utf8_without_panicking() {
        let mut buf = LineStreamBuffer::new();
        let lines = buf.push_bytes(&[b'a', 0xFF, 0xFE, b'b', b'\n']);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].starts_with('a'));
        assert!(lines[0].ends_with('b'));
        assert!(lines[0].contains('\u{FFFD}'));
    }

    #[test]
    fn sse_parser_reassembles_fragmented_events_and_comments() {
        let mut parser = SseParser::new();
        let stream = concat!(
            ": keep-alive\r\n",
            "event: content_block_delta\r\n",
            "data: {\"text\":\"Olá\"}\r\n",
            "\r\n",
            "data: line1\n",
            "data: line2\n",
            "\n",
            "data: [DONE]"
        );

        let mut events = Vec::new();
        for chunk in stream.as_bytes().chunks(3) {
            events.extend(parser.push_bytes(chunk));
        }
        if let Some(last) = parser.finish() {
            events.push(last);
        }

        assert_eq!(
            events,
            vec![
                SseEvent {
                    event: Some("content_block_delta".to_string()),
                    data: "{\"text\":\"Olá\"}".to_string(),
                },
                SseEvent {
                    event: None,
                    data: "line1\nline2".to_string(),
                },
                SseEvent {
                    event: None,
                    data: "[DONE]".to_string(),
                },
            ]
        );
    }

    #[test]
    fn parse_sse_data_line_strips_single_optional_space() {
        assert_eq!(parse_sse_data_line("data: hello"), Some("hello"));
        assert_eq!(parse_sse_data_line("data:  indented"), Some(" indented"));
        assert_eq!(parse_sse_data_line("data:compact"), Some("compact"));
        assert_eq!(parse_sse_data_line("event: ping"), None);
    }

    #[derive(Debug, Deserialize, PartialEq)]
    struct TestChunk {
        token: String,
        done: bool,
    }

    #[test]
    fn ndjson_parser_handles_fragmented_multibyte_json_lines() {
        let mut parser = NdjsonParser::new();
        let raw = "{\"token\":\"🚀\",\"done\":false}\n\n{\"token\":\"fim\",\"done\":true}";

        let mut raw_lines = Vec::new();
        for chunk in raw.as_bytes().chunks(5) {
            raw_lines.extend(parser.push_bytes(chunk));
        }
        if let Some(last) = parser.finish() {
            raw_lines.push(last);
        }

        let parsed: Vec<TestChunk> = raw_lines
            .iter()
            .filter_map(|line| parse_ndjson_line::<TestChunk>(line).unwrap())
            .collect();

        assert_eq!(
            parsed,
            vec![
                TestChunk {
                    token: "🚀".to_string(),
                    done: false,
                },
                TestChunk {
                    token: "fim".to_string(),
                    done: true,
                },
            ]
        );
        assert_eq!(parse_ndjson_line::<TestChunk>("   ").unwrap(), None);
    }
}
