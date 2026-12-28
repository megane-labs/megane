//! Reading a text by lines and by the columns of a line.
//!
//! Large coordinate files hold millions of short lines. The parsers of the
//! formats they come in read an atom line with a [`TextReader`], in one pass
//! over its bytes, instead of finding its end, splitting it and parsing the
//! pieces.

/// Reads a text front to back, by whole lines or by the columns of a line.
#[derive(Clone, Copy)]
pub(crate) struct TextReader<'a> {
    text: &'a str,
    /// Where reading goes on.
    pos: usize,
    /// How many lines have been read to their end.
    pub(crate) lines_read: usize,
}

impl<'a> TextReader<'a> {
    pub(crate) fn new(text: &'a str) -> Self {
        Self {
            text,
            pos: 0,
            lines_read: 0,
        }
    }

    /// The text from here on.
    pub(crate) fn rest(&self) -> &'a str {
        &self.text[self.pos..]
    }

    /// Whether `n` more lines follow.
    pub(crate) fn has_lines(&self, n: usize) -> bool {
        n == 0 || self.rest().lines().nth(n - 1).is_some()
    }

    /// What is left of the line, without its line break, to go on in the next
    /// one; `None` at the end of the text. Read from its start on, a line is the
    /// one [`str::lines`] yields.
    pub(crate) fn next_line(&mut self) -> Option<&'a str> {
        let line = self.rest().split_inclusive('\n').next()?;
        self.pos += line.len();
        self.lines_read += 1;
        line.lines().next()
    }

    /// Go on in the next line.
    #[inline(always)]
    pub(crate) fn end_line(&mut self) {
        if self.text.as_bytes().get(self.pos) == Some(&b'\n') {
            self.pos += 1;
            self.lines_read += 1;
        } else {
            *self = after_line(*self);
        }
    }

    /// The next column of the line, as [`str::split_whitespace`] splits it.
    #[inline(always)]
    pub(crate) fn next_column(&mut self) -> Option<&'a str> {
        self.skip_blanks();
        let bytes = self.text.as_bytes();
        let start = self.pos;
        let mut end = start;
        while end < bytes.len() && bytes[end].is_ascii_graphic() {
            end += 1;
        }
        if end < bytes.len() && !ends_column(bytes[end]) {
            let (column, end) = any_column(*self);
            self.pos = end;
            return column;
        }
        self.pos = end;
        (start < end).then(|| &self.text[start..end])
    }

    /// The next column as a number: `self.next_column()?.parse().ok()`.
    #[inline(always)]
    pub(crate) fn next_number(&mut self) -> Option<f32> {
        self.skip_blanks();
        if let Some((value, end)) = plain_decimal(self.text.as_bytes(), self.pos) {
            self.pos = end;
            return Some(value);
        }
        let (value, end) = any_number(*self);
        self.pos = end;
        value
    }

    #[inline(always)]
    fn skip_blanks(&mut self) {
        let bytes = self.text.as_bytes();
        while self.pos < bytes.len() && bytes[self.pos] != b'\n' && ends_column(bytes[self.pos]) {
            self.pos += 1;
        }
    }
}

/// The reader once the rest of its line has been read.
#[inline(never)]
fn after_line(mut reader: TextReader) -> TextReader {
    reader.next_line();
    reader
}

/// The next column of a line with other characters than printable ASCII, and
/// where it ends.
#[cold]
fn any_column(reader: TextReader<'_>) -> (Option<&str>, usize) {
    let line = reader.rest().split('\n').next().unwrap_or_default();
    match line.split_whitespace().next() {
        Some(column) => {
            let start = column.as_ptr() as usize - reader.text.as_ptr() as usize;
            (Some(column), start + column.len())
        }
        None => (None, reader.pos + line.len()),
    }
}

/// The next column's number, if it is one, and where the column ends.
#[cold]
fn any_number(mut reader: TextReader) -> (Option<f32>, usize) {
    let value = reader.next_column().and_then(|column| column.parse().ok());
    (value, reader.pos)
}

/// Whether `byte` is one of the ASCII characters that `split_whitespace` splits
/// at, the line feed among them.
#[inline(always)]
fn ends_column(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t'..=b'\r')
}

/// The number in a fixed-width field of a line: `field.trim().parse().ok()`.
pub(crate) fn number(field: &str) -> Option<f32> {
    let mut reader = TextReader::new(field);
    let value = reader.next_number()?;
    reader.next_column().is_none().then_some(value)
}

/// Powers of ten, all of which an `f64` holds exactly.
static POWERS_OF_TEN: [f64; 19] = [
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16,
    1e17, 1e18,
];

/// The number `bytes[start..end]` and that `end`, when it is a plain decimal
/// (an optional sign and digits with or without a point) that ends the column.
/// `None` for every other column, and for the few decimals this cannot round
/// as `f32::from_str` does.
#[inline(always)]
fn plain_decimal(bytes: &[u8], start: usize) -> Option<(f32, usize)> {
    let digit = |at: usize| {
        bytes
            .get(at)
            .map_or(u8::MAX, |byte| byte.wrapping_sub(b'0'))
    };
    let mut at = start;
    let sign = bytes.get(at).copied();
    at += matches!(sign, Some(b'-' | b'+')) as usize;

    let first = at;
    let mut mantissa = 0i64;
    while digit(at) <= 9 {
        mantissa = mantissa.wrapping_mul(10).wrapping_add(digit(at) as i64);
        at += 1;
    }
    let mut digits = at - first;
    let mut decimals = 0;
    if bytes.get(at) == Some(&b'.') {
        at += 1;
        let point = at;
        while digit(at) <= 9 {
            mantissa = mantissa.wrapping_mul(10).wrapping_add(digit(at) as i64);
            at += 1;
        }
        decimals = at - point;
        digits += decimals;
    }
    let ends = bytes.get(at).is_none_or(|&byte| ends_column(byte));
    // Up to 18 digits fit in the mantissa, and an `f64` holds it below 2^53.
    if !ends || !(1..=18).contains(&digits) || mantissa >= 1 << 53 {
        return None;
    }
    // A quotient of two exact numbers is the `f64` nearest to the decimal.
    // Rounding that once more gives the nearest `f32`, unless it lies halfway
    // between two of them, where the decimal may be a little off to one side.
    let value = mantissa as f64 / POWERS_OF_TEN[decimals];
    if value.to_bits() & 0x1fff_ffff == 0x1000_0000 {
        return None;
    }
    let value = value as f32;
    Some((if sign == Some(b'-') { -value } else { value }, at))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bits(value: Option<f32>) -> Option<u32> {
        value.map(f32::to_bits)
    }

    /// Every text of up to four of these characters: blanks of both kinds, line
    /// breaks, what numbers are made of, and characters that need the general
    /// splitting.
    fn short_texts() -> Vec<String> {
        const CHARS: [char; 14] = [
            ' ', '\t', '\u{b}', '\r', '\n', '0', '7', '.', '-', '+', 'e', 'é', '\u{a0}', '\u{1c}',
        ];
        let mut texts = vec![String::new()];
        let mut longest = 0..1;
        for _ in 0..4 {
            for i in longest.clone() {
                texts.extend(CHARS.map(|c| format!("{}{c}", texts[i])));
            }
            longest = longest.end..texts.len();
        }
        texts
    }

    #[test]
    fn lines_and_columns_are_those_of_str() {
        for text in short_texts() {
            let mut lines = TextReader::new(&text);
            let mut columns = lines;
            let mut numbers = lines;
            for (i, line) in text.lines().enumerate() {
                assert_eq!(lines.lines_read, i, "{text:?}");
                assert!(lines.has_lines(1), "{text:?}");
                assert_eq!(lines.next_line(), Some(line), "{text:?}");
                for column in line.split_whitespace() {
                    assert_eq!(columns.next_column(), Some(column), "{text:?}");
                    let number = column.parse().ok();
                    assert_eq!(bits(numbers.next_number()), bits(number), "{text:?}");
                }
                assert_eq!(columns.next_column(), None, "{text:?}");
                assert_eq!(numbers.next_number(), None, "{text:?}");
                columns.end_line();
                numbers.end_line();
                assert_eq!(columns.rest(), lines.rest(), "{text:?}");
                assert_eq!(numbers.rest(), lines.rest(), "{text:?}");
            }
            assert_eq!(lines.next_line(), None, "{text:?}");
            assert!(lines.has_lines(0) && !lines.has_lines(1), "{text:?}");
        }
    }

    #[test]
    fn a_field_is_read_like_the_trimmed_text() {
        let fields = short_texts()
            .into_iter()
            .filter(|text| !text.contains('\n'));
        for text in fields {
            assert_eq!(
                bits(number(&text)),
                bits(text.trim().parse().ok()),
                "{text:?}"
            );
        }
    }

    #[test]
    fn numbers_are_what_from_str_reads() {
        let check = |text: String| {
            let number = TextReader::new(&text).next_number();
            assert_eq!(bits(number), bits(text.parse().ok()), "{text}");
        };
        for text in [
            "nan", "-inf", "1e3", "2.5E-4", "1,5", "0x10", "1_000", "--1", "1.2.3",
        ] {
            check(text.to_string());
        }
        for i in 0..100_000u32 {
            let hash = i.wrapping_mul(0x9E37_79B1);
            // Decimals of any length, as files have them.
            check(format!(
                "{:.*}",
                (i % 12) as usize,
                f64::from(hash as i32) / 1e5
            ));
            // Decimals that lie, as an `f64`, halfway between two `f32` values.
            let below = f32::from_bits(hash >> 9 | (110 + i % 40) << 23);
            let above = f32::from_bits(below.to_bits() + 1);
            check(format!("{}", (f64::from(below) + f64::from(above)) / 2.0));
        }
    }

    #[test]
    fn plain_decimals_are_read_without_from_str() {
        assert_eq!(plain_decimal(b"-12.345 6", 0), Some((-12.345, 7)));
        assert_eq!(plain_decimal(b"x +7", 2), Some((7.0, 4)));
        assert_eq!(plain_decimal(b".5\t", 0), Some((0.5, 2)));
        let zero = plain_decimal(b"-0.000", 0).unwrap().0;
        assert!(zero == 0.0 && zero.is_sign_negative());
        // Halfway between two `f32` values, and more digits than an `f64` holds.
        assert_eq!(plain_decimal(b"16777217", 0), None);
        assert_eq!(plain_decimal(b"0.12345678901234567", 0), None);
        for text in ["", "-", ".", "1e3", "1.2.3", "1-2", "1é"] {
            assert_eq!(plain_decimal(text.as_bytes(), 0), None, "{text}");
        }
    }
}
