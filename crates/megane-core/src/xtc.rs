/// XTC (GROMACS trajectory) binary format parser.
///
/// Port of the xdrfile BSD-licensed decompression algorithm
/// (Erik Lindahl & David van der Spoel, 2009-2014).
///
/// Magic number that identifies an XTC frame header.
const XTC_MAGIC: i32 = 1995;

/// Smallest valid `smallidx` (the first non-zero `MAGICINTS` entry).
const FIRSTIDX: usize = 9;
/// Largest valid `smallidx` (the last `MAGICINTS` entry). A `smallidx` outside
/// `FIRSTIDX..=LASTIDX` names a zero or missing magic integer, so decoding
/// with it would divide by zero or index past the table.
const LASTIDX: usize = MAGICINTS.len() - 1;

#[rustfmt::skip]
static MAGICINTS: [u32; 73] = [
    0,        0,        0,        0,        0,        0,        0,        0,        0,        8,
    10,       12,       16,       20,       25,       32,       40,       50,       64,       80,
    101,      128,      161,      203,      256,      322,      406,      512,      645,      812,
    1024,     1290,     1625,     2048,     2580,     3250,     4096,     5060,     6501,     8192,
    10321,    13003,    16384,    20642,    26007,    32768,    41285,    52015,    65536,    82570,
    104031,   131072,   165140,   208063,   262144,   330280,   416127,   524287,   660561,   832255,
    1048576,  1321122,  1664510,  2097152,  2642245,  3329021,  4194304,  5284491,  6658042,  8388607,
    10568983, 13316085, 16777216,
];

use crate::trajectory::TrajectoryData;

/// Type alias kept for backwards compatibility.
pub type XtcData = TrajectoryData;

// ---------- XDR primitive readers ----------

/// `n` rounded up to the 4-byte XDR boundary, or `None` when that overflows
/// `usize` (a length near `u32::MAX` on wasm32).
fn xdr_padded(n: usize) -> Option<usize> {
    n.checked_add(3).map(|v| v & !3)
}

struct XdrReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> XdrReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }

    fn read_i32(&mut self) -> Result<i32, String> {
        if self.pos + 4 > self.data.len() {
            return Err("unexpected end of data reading i32".into());
        }
        let val = i32::from_be_bytes([
            self.data[self.pos],
            self.data[self.pos + 1],
            self.data[self.pos + 2],
            self.data[self.pos + 3],
        ]);
        self.pos += 4;
        Ok(val)
    }

    fn read_f32(&mut self) -> Result<f32, String> {
        Ok(f32::from_bits(self.read_i32()? as u32))
    }

    fn read_u32(&mut self) -> Result<u32, String> {
        Ok(self.read_i32()? as u32)
    }

    /// Read `n` raw bytes, advancing position (XDR pads to 4-byte boundary).
    fn read_opaque(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = xdr_padded(n)
            .and_then(|padded| self.pos.checked_add(padded))
            .filter(|&end| end <= self.data.len())
            .ok_or("unexpected end of data reading opaque")?;
        let slice = &self.data[self.pos..self.pos + n];
        self.pos = end;
        Ok(slice)
    }

    /// Jump to an absolute byte position (used to decode a single frame lazily).
    fn seek(&mut self, pos: usize) {
        self.pos = pos;
    }

    /// Advance `n` bytes without reading (used by the index scan to skip past a
    /// compressed coordinate block).
    fn skip(&mut self, n: usize) -> Result<(), String> {
        self.pos = self
            .pos
            .checked_add(n)
            .filter(|&end| end <= self.data.len())
            .ok_or("unexpected end of data while skipping")?;
        Ok(())
    }
}

// ---------- Bitstream reader for compressed coords ----------

/// Reads the compressed bitstream of one frame, borrowed from the file buffer.
/// Bits past its end are zero: the C reference decodes from a larger buffer
/// that is filled with zeros.
///
/// The hot loop needs these methods inlined, which `opt-level = "s"` would not
/// do by itself.
struct BitReader<'a> {
    data: &'a [u8],
    /// Position in bits (64-bit: on wasm32 a stream can have more bits than
    /// `usize` counts).
    pos: u64,
}

/// For a cursor `n` bits into a byte, the bits of each of the eight groups that
/// [`BitReader::peek`] returns which come from the byte the group starts in.
static FIRST_BYTE_BITS: [u64; 8] = {
    let mut masks = [0; 8];
    let mut n = 0;
    while n < masks.len() {
        masks[n] = u64::from_ne_bytes([0xff << n; 8]);
        n += 1;
    }
    masks
};

impl BitReader<'_> {
    /// The next 64 bits in groups of eight, the first group in the lowest byte.
    #[inline(always)]
    fn peek(&self) -> u64 {
        // The eight bytes from the cursor's byte on, and those one byte later.
        let at = (self.pos >> 3) as usize;
        let (first, second) = match self.data.get(at..at + 9) {
            Some(bytes) => Self::words(bytes.try_into().unwrap()),
            None => Self::words(&Self::padded(self.data, at)),
        };
        let shift = self.pos & 7;
        let from_first = FIRST_BYTE_BITS[shift as usize];
        ((first << shift) & from_first) | ((second >> (8 - shift)) & !from_first)
    }

    #[inline(always)]
    fn words(bytes: &[u8; 9]) -> (u64, u64) {
        let [first @ .., _] = bytes;
        let [_, second @ ..] = bytes;
        (u64::from_le_bytes(*first), u64::from_le_bytes(*second))
    }

    /// The nine bytes of `data` at `at` when it ends before the last of them.
    #[cold]
    fn padded(data: &[u8], at: usize) -> [u8; 9] {
        let mut bytes = [0; 9];
        let rest = data.get(at..).unwrap_or_default();
        bytes[..rest.len()].copy_from_slice(rest);
        bytes
    }

    /// Read a number of `n` bits (1..=32), stored most significant bit first.
    #[inline(always)]
    fn read(&mut self, n: u32) -> u32 {
        let value = self.peek().swap_bytes() >> (64 - n);
        self.pos += n as u64;
        value as u32
    }

    /// Read three integers packed into one number of `n` bits (up to 72):
    /// `(n0 * size1 + n1) * size2 + n2`, stored least significant byte first
    /// with what is left of `n` in the last byte. `reciprocal` is that of both
    /// sizes (see `RECIPROCALS`), or 0 to divide by them.
    #[inline(always)]
    fn read_triple(&mut self, n: u32, size1: u32, size2: u32, reciprocal: u64) -> [i32; 3] {
        let (size1, size2) = (size1 as u64, size2 as u64);
        // The number, or its lower 64 bits.
        let low_bits = n.min(64);
        let last_bits = (low_bits - 1) % 8 + 1;
        let mask = u64::MAX >> (64 - low_bits);
        let whole_bytes = mask >> last_bits;
        let groups = self.peek();
        let number = (groups & whole_bytes) | ((groups >> (8 - last_bits)) & mask & !whole_bytes);
        self.pos += low_bits as u64;

        let (upper, n0);
        if reciprocal != 0 {
            upper = (number * reciprocal) >> RECIPROCAL_BITS;
            n0 = (upper * reciprocal) >> RECIPROCAL_BITS;
        } else {
            upper = if n <= 64 {
                number / size2
            } else {
                divide_wide(self.read(n - 64), number, size2)
            };
            n0 = upper / size1;
        }
        // Only a number of more than 64 bits wraps here, back to its remainder.
        let n1 = upper - n0 * size1;
        let n2 = number.wrapping_sub(upper.wrapping_mul(size2));
        // The first integer keeps its lower 32 bits, as in the C reference;
        // only damaged data has more.
        [n0 as i32, n1 as i32, n2 as i32]
    }
}

/// `(high << 64 | low) / size` in 32-bit digits, for a quotient below 2^64.
#[cold]
fn divide_wide(high: u32, low: u64, size: u64) -> u64 {
    let digits = ((high as u64) << 32) | (low >> 32);
    let rest = ((digits % size) << 32) | (low & 0xffff_ffff);
    ((digits / size) << 32) | (rest / size)
}

/// Scale of `RECIPROCALS`.
const RECIPROCAL_BITS: u32 = 42;

/// `2^RECIPROCAL_BITS / MAGICINTS[idx]`, rounded up, for every `smallidx` up to
/// 32: multiplying by it and shifting right by `RECIPROCAL_BITS` divides a
/// number of `idx` bits by the magic integer, faster than a 64-bit division.
static RECIPROCALS: [u64; 33] = {
    let mut reciprocals = [0; 33];
    let mut idx = FIRSTIDX;
    while idx < reciprocals.len() {
        let size = MAGICINTS[idx] as u64;
        let reciprocal = (1u64 << RECIPROCAL_BITS).div_ceil(size);
        // The product fits in 64 bits, and it is exact as long as rounding the
        // reciprocal up adds less than 1 / size to a quotient.
        assert!(reciprocal <= u64::MAX >> idx);
        assert!((reciprocal * size - (1 << RECIPROCAL_BITS)) << idx <= 1 << RECIPROCAL_BITS);
        reciprocals[idx] = reciprocal;
        idx += 1;
    }
    reciprocals
};

// ---------- Decompress one frame's coordinates ----------

/// `a + b - offset` in every dimension. It wraps, which only damaged data can
/// cause.
#[inline(always)]
fn add(a: [i32; 3], b: [i32; 3], offset: i32) -> [i32; 3] {
    [
        a[0].wrapping_add(b[0]).wrapping_sub(offset),
        a[1].wrapping_add(b[1]).wrapping_sub(offset),
        a[2].wrapping_add(b[2]).wrapping_sub(offset),
    ]
}

/// One frame's coordinates in Å, whichever way the frame stores them. XTC
/// stores nm.
fn decompress_coords(xdr: &mut XdrReader, natoms: usize) -> Result<Vec<f32>, String> {
    // Read lsize (number of atoms in coordinate block)
    let lsize = xdr.read_i32()? as usize;
    if lsize != natoms {
        return Err(format!("coord block size {} != natoms {}", lsize, natoms));
    }

    // Checked (wasm32).
    let size3 = natoms
        .checked_mul(3)
        .ok_or_else(|| format!("XTC atom count {natoms} is too large"))?;

    // Small atom count: plain XDR floats
    if natoms <= 9 {
        return (0..size3).map(|_| Ok(xdr.read_f32()? * 10.0)).collect();
    }

    // Read precision
    let precision = xdr.read_f32()?;
    if precision == 0.0 {
        return Err("zero precision in XTC".into());
    }
    let inv_precision = 1.0f32 / precision;

    // Read min/max integer coords
    let mut minint = [0i32; 3];
    let mut maxint = [0i32; 3];
    for v in &mut minint {
        *v = xdr.read_i32()?;
    }
    for v in &mut maxint {
        *v = xdr.read_i32()?;
    }

    let mut sizeint = [0u32; 3];
    for i in 0..3 {
        // A range is at least one integer and, as in the C reference's `int`
        // arithmetic, below 2^31 (so a large coordinate takes at most 31 bits).
        sizeint[i] = i32::try_from(maxint[i] as i64 - minint[i] as i64 + 1)
            .ok()
            .filter(|&n| n > 0)
            .map(|n| n as u32)
            .ok_or_else(|| format!("invalid XTC coordinate range {}..{}", minint[i], maxint[i]))?;
    }

    let smallidx_raw = xdr.read_i32()?;
    let smallidx = usize::try_from(smallidx_raw)
        .ok()
        .filter(|i| (FIRSTIDX..=LASTIDX).contains(i))
        .ok_or_else(|| format!("invalid XTC smallidx {smallidx_raw}"))?;

    // Read compressed bitstream
    let nbytes = xdr.read_u32()? as usize;
    let data = xdr.read_opaque(nbytes)?;

    // `natoms` comes from the frame header, so check it against the bitstream
    // before sizing buffers from it. Every atom costs at least two bits: an
    // absolute coordinate (one bit or more) plus its run flag, or a delta of
    // `smallidx` (>= FIRSTIDX) bits inside a run. The slack covers one run
    // decoded with an out-of-range `smallidx` before the decoder rejects it.
    if natoms > nbytes.saturating_mul(4).saturating_add(16) {
        return Err(format!(
            "XTC frame claims {natoms} atoms but its {nbytes}-byte bitstream cannot hold them"
        ));
    }

    let mut output = vec![0f32; size3];
    let atoms = output.as_chunks_mut().0;
    // A large coordinate is packed, unless one of its ranges is too large.
    if sizeint.iter().all(|&size| size <= 0x00ff_ffff) {
        let count: u128 = sizeint.iter().map(|&size| size as u128).product();
        let n = u128::BITS - count.leading_zeros();
        decode_atoms(data, smallidx, inv_precision, atoms, move |bits| {
            add(bits.read_triple(n, sizeint[1], sizeint[2], 0), minint, 0)
        })?;
    } else {
        let widths = sizeint.map(|size| u32::BITS - size.leading_zeros());
        decode_atoms(data, smallidx, inv_precision, atoms, move |bits| {
            add(widths.map(|n| bits.read(n) as i32), minint, 0)
        })?;
    }
    Ok(output)
}

/// Decode the atoms of a compressed frame into `atoms`. They come in groups of a
/// large (absolute) coordinate, which `read_large` reads, and a run of small
/// ones, each stored as its distance from the one before it.
fn decode_atoms(
    data: &[u8],
    mut smallidx: usize,
    inv_precision: f32,
    atoms: &mut [[f32; 3]],
    read_large: impl Fn(&mut BitReader) -> [i32; 3],
) -> Result<(), String> {
    let mut bits = BitReader { data, pos: 0 };
    let natoms = atoms.len();
    let mut slots = atoms.iter_mut();
    // A run can go past the last atom; those it has too many are dropped.
    let mut push = |[x, y, z]: [i32; 3]| {
        if let Some(slot) = slots.next() {
            *slot = [
                x as f32 * inv_precision * 10.0,
                y as f32 * inv_precision * 10.0,
                z as f32 * inv_precision * 10.0,
            ];
        }
    };

    let mut run = 0;
    let mut i = 0;
    while i < natoms {
        let large = read_large(&mut bits);

        // One bit tells whether five more follow, with the length of the run
        // and the step of `smallidx`. Without them the last length applies.
        let mut step = 0;
        if bits.read(1) == 1 {
            let value = bits.read(5) as usize;
            run = value / 3;
            step = (value % 3) as isize - 1;
        }

        if run == 0 {
            push(large);
        } else {
            let size = MAGICINTS[smallidx];
            let half = (size / 2) as i32;
            let reciprocal = RECIPROCALS.get(smallidx).copied().unwrap_or(0);
            let mut previous = large;
            for k in 0..run {
                let delta = bits.read_triple(smallidx as u32, size, size, reciprocal);
                previous = add(previous, delta, half);
                push(previous);
                // The first two atoms of a group are stored in reverse order.
                if k == 0 {
                    push(large);
                }
            }
        }
        i += 1 + run;

        // A step out of the table is a corrupt bitstream (the C reference
        // rejects the zero magic integer below FIRSTIDX too).
        smallidx = smallidx
            .checked_add_signed(step)
            .filter(|i| (FIRSTIDX..=LASTIDX).contains(i))
            .ok_or("invalid sizesmall in xdr3dfcoord")?;
    }
    Ok(())
}

// ---------- Frame header + index scan (shared by eager and lazy paths) ----------

/// The fixed 52-byte XTC frame header: magic + natoms + step + time + 3x3 box.
struct FrameHeader {
    natoms: usize,
    time: f32,
    box_matrix: [f32; 9],
}

/// Read one frame header from the current cursor. Returns `Ok(None)` on a clean
/// end-of-stream (fewer than a header's worth of bytes remain), `Err` on a
/// corrupt header. Shared by `parse_xtc` (eager) and `build_index`/`decode_frame_at`
/// (lazy) so the header layout lives in exactly one place.
fn read_frame_header(xdr: &mut XdrReader) -> Result<Option<FrameHeader>, String> {
    // A frame needs at least magic+natoms+step+time (16 bytes) to begin.
    if xdr.remaining() < 16 {
        return Ok(None);
    }
    let magic = xdr.read_i32()?;
    if magic != XTC_MAGIC {
        return Err(format!("bad XTC magic: {} (expected {})", magic, XTC_MAGIC));
    }
    let natoms_raw = xdr.read_i32()?;
    let natoms = match usize::try_from(natoms_raw) {
        Ok(0) => return Err("zero atoms in XTC frame".into()),
        Ok(n) => n,
        Err(_) => return Err(format!("negative atom count {natoms_raw} in XTC frame")),
    };
    let _step = xdr.read_i32()?;
    let time = xdr.read_f32()?;
    let mut box_matrix = [0f32; 9];
    for v in &mut box_matrix {
        *v = xdr.read_f32()? * 10.0; // nm -> Angstrom
    }
    Ok(Some(FrameHeader {
        natoms,
        time,
        box_matrix,
    }))
}

/// Size of the fixed frame header read by `read_frame_header`.
const FRAME_HEADER_BYTES: usize = 52;

/// Bytes from the start of a frame that the index scan reads to find where the
/// next frame starts: the 52-byte header, the coordinate block's atom count,
/// and — for a compressed block — its 32-byte sub-header and byte count.
pub const FRAME_PEEK_BYTES: usize = FRAME_HEADER_BYTES + 4 + 32 + 4;

/// Byte length of the coordinate block at the cursor (at its `lsize` field),
/// read from its fixed-size sub-header (`nbytes` sits at a fixed offset), so
/// the index scan is O(1) per frame regardless of atom count and never reads
/// the block's body.
fn coord_block_len(xdr: &mut XdrReader, natoms: usize) -> Result<usize, String> {
    let lsize = xdr.read_i32()? as usize;
    if lsize != natoms {
        return Err(format!("coord block size {} != natoms {}", lsize, natoms));
    }
    if natoms <= 9 {
        // Plain XDR floats: natoms*3 four-byte values (already 4-byte aligned).
        return Ok(4 + natoms * 3 * 4);
    }
    // precision(4) + minint[3](12) + maxint[3](12) + smallidx(4) = 32 bytes.
    xdr.skip(32)?;
    let nbytes = xdr.read_u32()? as usize;
    // XDR opaque data is padded to a 4-byte boundary.
    xdr_padded(nbytes)
        .and_then(|padded| padded.checked_add(4 + 32 + 4))
        .ok_or_else(|| format!("XTC coordinate block of {nbytes} bytes is too large"))
}

/// Lightweight index over an XTC file: per-frame byte offsets + times + the box,
/// built without decompressing any coordinates. Backs lazy/streaming decode.
pub struct XtcIndex {
    pub n_atoms: usize,
    pub n_frames: usize,
    pub timestep_ps: f32,
    /// Frame 0's box: the representative cell `parse_xtc` reports.
    pub box_matrix: Option<[f32; 9]>,
    /// Byte offset of each frame's magic header (64-bit: a file indexed in
    /// windows by `XtcIndexBuilder` may be larger than wasm32's address space).
    pub offsets: Vec<u64>,
    /// Per-frame time (ps).
    pub times: Vec<f32>,
    /// Every frame's box, when it is not the same in all of them (an NPT run);
    /// `None` for a constant cell, as `parse_xtc` builds no side table then.
    pub frame_cells: Option<Vec<[f32; 9]>>,
}

/// Builds an [`XtcIndex`] from consecutive windows of a file instead of the
/// whole of it, so a host can index a file it never loads into memory: hand
/// [`scan`](Self::scan) the file's bytes from [`next_offset`](Self::next_offset)
/// on ([`window_len`](Self::window_len) of them), again and again, until that
/// offset reaches the end of the file. A window needs only
/// [`FRAME_PEEK_BYTES`] of each frame; the compressed coordinates past them
/// are skipped without being read.
#[derive(Default)]
pub struct XtcIndexBuilder {
    n_atoms: usize,
    first_box: Option<[f32; 9]>,
    /// Recorded from the first frame whose box differs from frame 0's.
    cells: Vec<[f32; 9]>,
    varies_cell: bool,
    offsets: Vec<u64>,
    times: Vec<f32>,
    next: u64,
}

impl XtcIndexBuilder {
    pub fn new() -> Self {
        Self::default()
    }

    /// File offset of the next frame header, where the next window starts.
    pub fn next_offset(&self) -> u64 {
        self.next
    }

    /// How many bytes to read for the next window. Going from header to header
    /// is faster than reading large frames whole, while of small ones many are
    /// read faster at once than one by one.
    pub fn window_len(&self) -> u32 {
        match self.offsets.last() {
            Some(last) if self.next - last < 256 * 1024 => 4 * 1024 * 1024,
            _ => 4 * 1024,
        }
    }

    /// Index every frame whose header lies in `window` (the file's bytes from
    /// `next_offset()` on) and move `next_offset()` past them, possibly beyond
    /// the window. Without `at_eof`, a frame whose first `FRAME_PEEK_BYTES`
    /// are not all in the window waits for the next one; with it (the window
    /// runs to the end of the file), fewer than 16 trailing bytes end the file
    /// and anything else must parse. Returns how many frames were found.
    pub fn scan(&mut self, window: &[u8], at_eof: bool) -> Result<usize, String> {
        let mut pos = 0usize;
        let mut found = 0usize;
        while pos < window.len() {
            let rest = &window[pos..];
            if rest.len() < FRAME_PEEK_BYTES && !at_eof {
                break;
            }
            let mut xdr = XdrReader::new(rest);
            let header = match read_frame_header(&mut xdr)? {
                Some(h) => h,
                None => break,
            };
            if self.n_atoms == 0 {
                self.n_atoms = header.natoms;
            } else if header.natoms != self.n_atoms {
                return Err(format!(
                    "inconsistent atom count: {} vs {}",
                    header.natoms, self.n_atoms
                ));
            }
            // Saturating (wasm32): a frame longer than the address space runs
            // past the end of the file, which `finish` reports.
            let len = coord_block_len(&mut xdr, self.n_atoms)?.saturating_add(FRAME_HEADER_BYTES);
            self.offsets.push(self.next + pos as u64);
            self.times.push(header.time);
            // The per-frame cell table `parse_xtc` builds, the same way.
            let first = *self.first_box.get_or_insert(header.box_matrix);
            if !self.varies_cell && first != header.box_matrix {
                self.varies_cell = true;
                self.cells
                    .extend(std::iter::repeat_n(first, self.offsets.len() - 1));
            }
            if self.varies_cell {
                self.cells.push(header.box_matrix);
            }
            pos = pos.saturating_add(len);
            found += 1;
        }
        self.next = self.next.saturating_add(pos as u64);
        Ok(found)
    }

    /// The index of a `file_len`-byte file whose windows have all been scanned.
    pub fn finish(self, file_len: u64) -> Result<XtcIndex, String> {
        if self.next > file_len {
            return Err("truncated XTC frame: coordinates run past the end of the file".into());
        }
        if self.offsets.is_empty() {
            return Err("no frames found in XTC file".into());
        }
        let n_frames = self.offsets.len();
        let timestep_ps = if n_frames > 1 {
            self.times[1] - self.times[0]
        } else {
            1.0
        };
        Ok(XtcIndex {
            n_atoms: self.n_atoms,
            n_frames,
            timestep_ps,
            box_matrix: self.first_box,
            offsets: self.offsets,
            times: self.times,
            frame_cells: self.varies_cell.then_some(self.cells),
        })
    }
}

/// Scan an XTC file and build its frame index without decoding coordinates.
pub fn build_index(data: &[u8]) -> Result<XtcIndex, String> {
    let mut builder = XtcIndexBuilder::new();
    builder.scan(data, true)?;
    builder.finish(data.len() as u64)
}

/// Decode a single frame's coordinates (Å) given its byte offset (from
/// `build_index`). Reuses the exact `decompress_coords` path, so the output is
/// bit-identical to the corresponding `parse_xtc` frame.
pub fn decode_frame_at(data: &[u8], offset: usize, natoms: usize) -> Result<Vec<f32>, String> {
    let mut xdr = XdrReader::new(data);
    xdr.seek(offset);
    let header = read_frame_header(&mut xdr)?.ok_or("frame offset past end of data")?;
    if header.natoms != natoms {
        return Err(format!(
            "frame atom count {} != expected {}",
            header.natoms, natoms
        ));
    }
    decompress_coords(&mut xdr, natoms)
}

// ---------- Public API ----------

/// Parse an XTC binary trajectory and return all frames.
pub fn parse_xtc(data: &[u8]) -> Result<XtcData, String> {
    let mut xdr = XdrReader::new(data);
    // Frame-major flat coordinates.
    let mut frame_positions_flat: Vec<f32> = Vec::new();
    let mut n_frames: usize = 0;
    let mut n_atoms: usize = 0;
    let mut first_time: f32 = 0.0;
    let mut second_time: f32 = 0.0;
    let mut first_box: Option<[f32; 9]> = None;
    // Per-frame cell recording, started lazily only once a frame's box diverges
    // from frame 0 (constant-cell runs allocate nothing and keep parity).
    let mut per_frame_cells: Vec<[f32; 9]> = Vec::new();
    let mut varies_cell = false;

    while let Some(header) = read_frame_header(&mut xdr)? {
        if n_atoms == 0 {
            n_atoms = header.natoms;
        } else if header.natoms != n_atoms {
            return Err(format!(
                "inconsistent atom count: {} vs {}",
                header.natoms, n_atoms
            ));
        }

        if n_frames == 0 {
            first_time = header.time;
            first_box = Some(header.box_matrix);
        } else if n_frames == 1 {
            second_time = header.time;
        }
        // Detect a per-frame cell change; backfill earlier frames with frame 0's
        // box the first time we diverge.
        if !varies_cell && first_box != Some(header.box_matrix) {
            varies_cell = true;
            per_frame_cells.extend(std::iter::repeat_n(first_box.unwrap(), n_frames));
        }
        if varies_cell {
            per_frame_cells.push(header.box_matrix);
        }

        // Decompress coordinate data straight into the flat buffer.
        let positions = decompress_coords(&mut xdr, n_atoms)?;
        if n_frames == 0 {
            // Room for all frames at once, as a buffer that grows is copied and
            // takes up to twice the memory. When the headers do not add up,
            // this loop reports what is wrong.
            if let Ok(index) = build_index(data) {
                let size = positions.len().saturating_mul(index.n_frames);
                let _ = frame_positions_flat.try_reserve_exact(size);
            }
        }
        frame_positions_flat.extend_from_slice(&positions);
        n_frames += 1;
    }

    if n_frames == 0 {
        return Err("no frames found in XTC file".into());
    }

    let timestep_ps = if n_frames > 1 {
        second_time - first_time
    } else {
        1.0
    };

    let hetero = crate::trajectory::build_cell_hetero(varies_cell, per_frame_cells, n_atoms);

    Ok(XtcData {
        n_atoms,
        n_frames,
        timestep_ps,
        box_matrix: first_box,
        box_origin: None,
        frame_positions_flat,
        vector_channels: vec![],
        hetero,
        warnings: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_demo_xtc() {
        let data = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/fixtures/1crn_vibration.xtc"
        ))
        .expect("read XTC");
        let result = parse_xtc(&data).expect("parse XTC");
        assert_eq!(result.n_atoms, 327);
        assert_eq!(result.n_frames, 100);

        // Reference values from MDAnalysis (Angstroms)
        let frame0 = result.frame(0);
        let check = |idx: usize, ex: f32, ey: f32, ez: f32| {
            let (x, y, z) = (frame0[idx * 3], frame0[idx * 3 + 1], frame0[idx * 3 + 2]);
            assert!(
                (x - ex).abs() < 0.02 && (y - ey).abs() < 0.02 && (z - ez).abs() < 0.02,
                "atom {} mismatch: got ({:.4},{:.4},{:.4}), expected ({:.4},{:.4},{:.4})",
                idx,
                x,
                y,
                z,
                ex,
                ey,
                ez,
            );
        };
        check(0, 17.22, 14.25, 3.76);
        check(169, 7.09, 15.22, 0.81);
        check(200, 1.44, 13.00, 6.36);
        check(326, 12.61, 4.89, 10.66);
        // This demo trajectory holds a constant box → uniform fast path.
        assert!(result.hetero.is_none());
    }

    #[test]
    fn decode_frame_at_matches_parse_xtc() {
        let data = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/fixtures/1crn_vibration.xtc"
        ))
        .expect("read XTC");

        let eager = parse_xtc(&data).expect("parse XTC");
        let idx = build_index(&data).expect("build index");

        // Index parity with the eager parse.
        assert_eq!(idx.n_frames, eager.n_frames);
        assert_eq!(idx.n_atoms, eager.n_atoms);
        assert_eq!(idx.offsets.len(), eager.n_frames);
        assert_eq!(idx.offsets[0], 0);
        assert!((idx.timestep_ps - eager.timestep_ps).abs() < 1e-6);

        // Every lazily-decoded frame must be BIT-IDENTICAL to the eager frame:
        // decode_frame_at reuses the same decompress_coords, so this is exact.
        for i in 0..idx.n_frames {
            let lazy = decode_frame_at(&data, idx.offsets[i] as usize, idx.n_atoms)
                .unwrap_or_else(|e| panic!("decode frame {i}: {e}"));
            assert_eq!(lazy, eager.frame(i), "frame {i} mismatch");
        }
    }

    fn demo_xtc() -> Vec<u8> {
        std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/fixtures/1crn_vibration.xtc"
        ))
        .expect("read XTC")
    }

    /// The windows a host reads to index `data`: their starts and lengths.
    fn windows_read(data: &[u8]) -> Vec<(usize, usize)> {
        let mut builder = XtcIndexBuilder::new();
        let mut windows = Vec::new();
        while (builder.next_offset() as usize) < data.len() {
            let start = builder.next_offset() as usize;
            let end = (start + builder.window_len() as usize).min(data.len());
            windows.push((start, end - start));
            builder.scan(&data[start..end], end == data.len()).unwrap();
        }
        let index = builder.finish(data.len() as u64).unwrap();
        assert_eq!(index.offsets, build_index(data).unwrap().offsets);
        windows
    }

    #[test]
    fn the_index_scan_skips_large_frames_and_reads_small_ones_together() {
        let large = compressed_frame(10, 9, &[0; 300_000]);
        let starts = [0, large.len(), 2 * large.len()];
        assert_eq!(
            windows_read(&large.repeat(3)),
            starts.map(|start| (start, 4096))
        );
        let small = compressed_frame(10, 9, &[0; 6000]);
        let rest = 499 * small.len();
        assert_eq!(
            windows_read(&small.repeat(500)),
            [(0, 4096), (small.len(), rest)]
        );
    }

    /// Index `data` the way a host reading a file in `window`-byte pieces does.
    fn index_in_windows(data: &[u8], window: usize) -> Result<XtcIndex, String> {
        let mut builder = XtcIndexBuilder::new();
        while (builder.next_offset() as usize) < data.len() {
            let start = builder.next_offset() as usize;
            let end = (start + window).min(data.len());
            builder.scan(&data[start..end], end == data.len())?;
        }
        builder.finish(data.len() as u64)
    }

    #[test]
    fn windowed_index_matches_whole_file_index() {
        let data = demo_xtc();
        let whole = build_index(&data).expect("build index");
        // From a window that holds only a header's worth of bytes to one that
        // holds several frames: the index must not depend on how it was read.
        for window in [FRAME_PEEK_BYTES, 100, 4096, 65536] {
            let idx = index_in_windows(&data, window).expect("windowed index");
            assert_eq!(idx.offsets, whole.offsets, "window {window}");
            assert_eq!(idx.times, whole.times, "window {window}");
            assert_eq!(idx.n_atoms, whole.n_atoms);
            assert_eq!(idx.box_matrix, whole.box_matrix);
            assert_eq!(idx.timestep_ps, whole.timestep_ps);
        }
    }

    #[test]
    fn a_frame_decodes_from_its_own_bytes() {
        let data = demo_xtc();
        let eager = parse_xtc(&data).expect("parse XTC");
        let idx = index_in_windows(&data, 4096).expect("windowed index");
        for i in [0, 1, idx.n_frames - 1] {
            let start = idx.offsets[i] as usize;
            let end = idx.offsets.get(i + 1).map_or(data.len(), |&o| o as usize);
            let frame = decode_frame_at(&data[start..end], 0, idx.n_atoms).expect("decode");
            assert_eq!(frame, eager.frame(i), "frame {i}");
        }
    }

    #[test]
    fn a_window_short_of_a_header_waits_for_more() {
        let data = demo_xtc();
        let mut builder = XtcIndexBuilder::new();
        assert_eq!(builder.scan(&data[..FRAME_PEEK_BYTES - 1], false), Ok(0));
        assert_eq!(builder.next_offset(), 0);
    }

    #[test]
    fn a_truncated_file_is_rejected() {
        let data = demo_xtc();
        // The last frame's coordinates are cut short.
        assert!(build_index(&data[..data.len() - 8]).is_err());
        assert!(index_in_windows(&data[..data.len() - 8], 4096).is_err());
        // A partial header after the last frame is corrupt too.
        let mut extra = data.clone();
        extra.extend_from_slice(&data[..20]);
        assert!(build_index(&extra).is_err());
        // Fewer bytes than a header's first fields end the file cleanly.
        let mut tail = data.clone();
        tail.extend_from_slice(&[0; 8]);
        assert_eq!(build_index(&tail).expect("index").n_frames, 100);
    }

    /// A trajectory of `natoms <= 9` atoms, whose coordinates XTC stores as
    /// plain floats instead of compressing them.
    fn tiny_xtc(natoms: usize, frames: usize) -> Vec<u8> {
        let mut out = Vec::new();
        let push_i32 = |out: &mut Vec<u8>, v: i32| out.extend_from_slice(&v.to_be_bytes());
        let push_f32 = |out: &mut Vec<u8>, v: f32| out.extend_from_slice(&v.to_be_bytes());
        for f in 0..frames {
            push_i32(&mut out, XTC_MAGIC);
            push_i32(&mut out, natoms as i32);
            push_i32(&mut out, f as i32); // step
            push_f32(&mut out, f as f32 * 2.0); // time (ps)
            for v in [3.0, 0.0, 0.0, 0.0, 3.0, 0.0, 0.0, 0.0, 3.0] {
                push_f32(&mut out, v);
            }
            push_i32(&mut out, natoms as i32);
            for c in 0..natoms * 3 {
                push_f32(&mut out, (f * 100 + c) as f32);
            }
        }
        out
    }

    #[test]
    fn uncompressed_frames_are_indexed_in_windows_too() {
        let data = tiny_xtc(2, 3);
        let frame_len = FRAME_HEADER_BYTES + 4 + 2 * 3 * 4;
        let whole = build_index(&data).expect("build index");
        assert_eq!(whole.n_frames, 3);
        assert_eq!(
            whole.offsets,
            vec![0, frame_len as u64, 2 * frame_len as u64]
        );
        assert_eq!(whole.timestep_ps, 2.0);
        // Windows of FRAME_PEEK_BYTES or more (the builder's contract), here
        // a frame and a bit or several frames.
        for window in [FRAME_PEEK_BYTES, 2 * frame_len, 1000] {
            let idx = index_in_windows(&data, window).expect("windowed index");
            assert_eq!(idx.offsets, whole.offsets, "window {window}");
        }
        let last = &data[2 * frame_len..];
        assert_eq!(decode_frame_at(last, 0, 2).expect("decode").len(), 6);
    }

    #[test]
    fn a_changing_box_is_indexed_for_every_frame() {
        let mut data = tiny_xtc(2, 3);
        let frame_len = FRAME_HEADER_BYTES + 4 + 2 * 3 * 4;
        // Frames 1 and 2 grow their box's first edge (the box follows the
        // 16-byte magic / atom count / step / time fields).
        for (frame, edge) in [(1usize, 4.0f32), (2, 5.0)] {
            let at = frame * frame_len + 16;
            data[at..at + 4].copy_from_slice(&edge.to_be_bytes());
        }
        let idx = build_index(&data).expect("build index");
        // Frame 0's box is the representative cell, as `parse_xtc` reports it
        // (boxes are read in nm and kept in Å).
        let eager = parse_xtc(&data).expect("parse");
        assert_eq!(idx.box_matrix.expect("frame 0 box")[0], 30.0);
        assert_eq!(idx.box_matrix, eager.box_matrix);
        let cells = idx.frame_cells.expect("per-frame cells");
        assert_eq!(
            cells.iter().map(|c| c[0]).collect::<Vec<_>>(),
            [30.0, 40.0, 50.0]
        );
        for (f, cell) in cells.iter().enumerate() {
            assert_eq!(Some(&cell[..]), eager.frame_cell(f));
        }
        // A box that stays put records no per-frame table.
        assert!(build_index(&tiny_xtc(2, 3)).unwrap().frame_cells.is_none());
    }

    #[test]
    fn uncompressed_coordinates_are_converted_to_angstrom() {
        // tiny_xtc writes frame f's coordinate c as (f * 100 + c) nm, and a
        // 3 nm cubic box.
        let data = tiny_xtc(2, 3);
        let expected =
            |f: usize| -> Vec<f32> { (0..6).map(|c| (f * 100 + c) as f32 * 10.0).collect() };
        let eager = parse_xtc(&data).expect("parse XTC");
        assert_eq!(eager.n_atoms, 2);
        for f in 0..3 {
            assert_eq!(eager.frame(f), expected(f), "eager frame {f}");
        }
        let idx = build_index(&data).expect("build index");
        assert_eq!(idx.offsets.len(), 3);
        for (f, &offset) in idx.offsets.iter().enumerate() {
            let lazy = decode_frame_at(&data, offset as usize, 2).expect("decode");
            assert_eq!(lazy, expected(f), "lazy frame {f}");
        }
        // The box was already converted; positions now share its unit.
        assert_eq!(idx.box_matrix.expect("box")[0], 30.0);
    }

    #[test]
    fn an_empty_file_has_no_frames() {
        assert!(build_index(&[]).is_err());
        assert!(XtcIndexBuilder::new().finish(0).is_err());
    }

    #[test]
    fn inconsistent_atom_counts_are_rejected() {
        let data = demo_xtc();
        let idx = build_index(&data).expect("build index");
        let mut mixed = data[..idx.offsets[1] as usize].to_vec();
        // A second frame claiming one atom more.
        let mut second = data[idx.offsets[1] as usize..idx.offsets[2] as usize].to_vec();
        second[4..8].copy_from_slice(&328i32.to_be_bytes());
        mixed.extend_from_slice(&second);
        assert!(build_index(&mixed).is_err());
    }

    #[test]
    fn decode_frame_at_rejects_bad_offset() {
        let data = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/fixtures/1crn_vibration.xtc"
        ))
        .expect("read XTC");
        // An offset that is not a frame boundary must error (bad magic), not panic.
        assert!(decode_frame_at(&data, 3, 327).is_err());
    }

    /// A compressed frame header claiming 2^30 atoms over an empty bitstream
    /// is rejected before any buffer is sized from that count (a 92-byte
    /// file used to reserve ~25 GB and abort the process).
    #[test]
    fn an_atom_count_the_bitstream_cannot_hold_is_an_error() {
        let frame = |natoms: i32, nbytes: u32| {
            let mut d = Vec::new();
            d.extend_from_slice(&XTC_MAGIC.to_be_bytes());
            d.extend_from_slice(&natoms.to_be_bytes());
            d.extend_from_slice(&0i32.to_be_bytes()); // step
            d.extend_from_slice(&0f32.to_be_bytes()); // time
            d.extend_from_slice(&[0u8; 36]); // box
            d.extend_from_slice(&natoms.to_be_bytes()); // lsize
            d.extend_from_slice(&1000f32.to_be_bytes()); // precision
            d.extend_from_slice(&[0u8; 24]); // minint / maxint
            d.extend_from_slice(&9i32.to_be_bytes()); // smallidx
            d.extend_from_slice(&nbytes.to_be_bytes());
            d.extend(std::iter::repeat_n(0u8, (nbytes as usize + 3) & !3));
            d
        };
        let huge = frame(1 << 30, 0);
        assert_eq!(huge.len(), 92);
        let err = parse_xtc(&huge).err().expect("rejected");
        assert!(err.contains("bitstream"), "{err}");
        assert!(decode_frame_at(&huge, 0, 1 << 30).is_err());

        // A count the stream can hold still decodes (all-zero bits: every
        // atom at the origin, two bits each).
        let small = frame(16, 8);
        let t = parse_xtc(&small).expect("16 atoms fit in 8 bytes");
        assert_eq!(t.n_atoms, 16);
        assert!(t.frame(0).iter().all(|&v| v == 0.0));
    }

    fn crn_fixture() -> Vec<u8> {
        std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/fixtures/1crn_vibration.xtc"
        ))
        .expect("read XTC")
    }

    /// One compressed frame of `natoms` atoms: every coordinate range is the single
    /// integer 0 (one bit per large coordinate), then `smallidx` and the
    /// bitstream `bits`.
    fn compressed_frame(natoms: i32, smallidx: i32, bits: &[u8]) -> Vec<u8> {
        ranged_frame(natoms, 1000.0, [[0, 0]; 3], smallidx, bits)
    }

    /// One compressed frame whose integers lie in `ranges` (first and last of
    /// each dimension).
    fn ranged_frame(
        natoms: i32,
        precision: f32,
        ranges: [[i32; 2]; 3],
        smallidx: i32,
        bits: &[u8],
    ) -> Vec<u8> {
        let mut d = Vec::new();
        d.extend_from_slice(&XTC_MAGIC.to_be_bytes());
        d.extend_from_slice(&natoms.to_be_bytes());
        d.extend_from_slice(&0i32.to_be_bytes()); // step
        d.extend_from_slice(&0f32.to_be_bytes()); // time
        d.extend_from_slice(&[0u8; 36]); // box
        d.extend_from_slice(&natoms.to_be_bytes()); // lsize
        d.extend_from_slice(&precision.to_be_bytes());
        for end in 0..2 {
            for range in ranges {
                d.extend_from_slice(&range[end].to_be_bytes()); // minint, then maxint
            }
        }
        d.extend_from_slice(&smallidx.to_be_bytes());
        d.extend_from_slice(&(bits.len() as u32).to_be_bytes());
        d.extend_from_slice(bits);
        while !d.len().is_multiple_of(4) {
            d.push(0);
        }
        d
    }

    #[test]
    fn smallidx_outside_the_magic_table_is_an_error() {
        // The fixture's first frame keeps smallidx at bytes 84..88 (after the
        // 52-byte header, lsize, precision and minint/maxint).
        let crn = crn_fixture();
        for bad in [-1i32, 0, 5, 8, 73, 100] {
            let mut d = crn.clone();
            d[84..88].copy_from_slice(&bad.to_be_bytes());
            let err = parse_xtc(&d)
                .err()
                .unwrap_or_else(|| panic!("smallidx {bad}"));
            assert!(err.contains("smallidx"), "smallidx {bad}: {err}");
        }
        // The table's ends are valid: an all-zero bitstream decodes.
        for ok in [FIRSTIDX as i32, LASTIDX as i32] {
            let d = compressed_frame(10, ok, &[0; 8]);
            assert_eq!(parse_xtc(&d).expect("valid smallidx").n_frames, 1);
        }
    }

    #[test]
    fn a_zero_magic_integer_is_rejected_before_dividing_by_it() {
        // smallidx 5 names MAGICINTS[5] == 0; a run of small coordinates
        // (large = 0, flag = 1, run = 3) would divide by it.
        let d = compressed_frame(10, 5, &[0b0100_0110, 0, 0, 0]);
        assert!(parse_xtc(&d).err().unwrap().contains("smallidx"));
    }

    #[test]
    fn smallidx_stepping_past_the_table_is_an_error() {
        // large = 0, flag = 1, run_val = 2 → is_smaller = +1 with no run, so
        // smallidx steps from LASTIDX past the end of MAGICINTS.
        let d = compressed_frame(10, LASTIDX as i32, &[0b0100_0100, 0, 0, 0]);
        assert!(parse_xtc(&d).err().unwrap().contains("sizesmall"));
        // run_val = 0 → is_smaller = -1: from FIRSTIDX down to a zero magic
        // integer, which the C reference rejects too.
        let d = compressed_frame(10, FIRSTIDX as i32, &[0b0100_0000, 0, 0, 0]);
        assert!(parse_xtc(&d).err().unwrap().contains("sizesmall"));
    }

    #[test]
    fn a_negative_atom_count_is_an_error() {
        let d = compressed_frame(-1, 9, &[0; 4]);
        assert!(parse_xtc(&d).err().unwrap().contains("negative atom count"));
        assert!(build_index(&d)
            .err()
            .unwrap()
            .contains("negative atom count"));
        assert!(decode_frame_at(&d, 0, 10).is_err());
    }

    #[test]
    fn an_empty_coordinate_range_is_an_error() {
        // maxint < minint: a range of zero (or fewer) integers, which the
        // bitstream would divide by.
        let mut d = compressed_frame(10, 9, &[0; 4]);
        // minint[0] sits after the header, lsize and precision.
        d[60..64].copy_from_slice(&5i32.to_be_bytes());
        assert!(parse_xtc(&d).err().unwrap().contains("coordinate range"));
        // A range past i32 (the C reference's `int` arithmetic).
        let mut d = compressed_frame(10, 9, &[0; 4]);
        d[60..64].copy_from_slice(&i32::MIN.to_be_bytes());
        d[72..76].copy_from_slice(&i32::MAX.to_be_bytes());
        assert!(parse_xtc(&d).err().unwrap().contains("coordinate range"));
    }

    #[test]
    fn sizes_near_the_address_space_do_not_wrap() {
        // On wasm32 `nbytes + 3` overflows `usize`; the padding must refuse
        // rather than wrap to a tiny length.
        assert_eq!(xdr_padded(5), Some(8));
        assert_eq!(xdr_padded(usize::MAX - 2), None);
        let mut xdr = XdrReader::new(&[0u8; 8]);
        assert!(xdr.read_opaque(usize::MAX - 2).is_err());
        assert!(xdr.read_opaque(usize::MAX).is_err());
        assert!(xdr.skip(usize::MAX).is_err());
        // A byte count past the file is an error in the eager parse and the
        // index alike.
        let d = compressed_frame(10, 9, &[0; 4]);
        let mut huge = d.clone();
        huge[88..92].copy_from_slice(&0xFFFF_FFFEu32.to_be_bytes());
        assert!(parse_xtc(&huge).is_err());
        assert!(build_index(&huge).is_err());
    }

    /// The decoder as the C reference spells it out, one byte and one division
    /// at a time. `decompress_coords` must match it bit for bit.
    mod reference {
        use super::super::{XdrReader, FIRSTIDX, LASTIDX, MAGICINTS};

        struct BitReader<'a> {
            buf: &'a [u8],
            cnt: usize,
            lastbits: u32,
            lastbyte: u32,
        }

        impl BitReader<'_> {
            fn read_byte(&mut self) -> u32 {
                self.cnt += 1;
                self.buf.get(self.cnt - 1).map_or(0, |&b| b as u32)
            }

            fn decode_bits(&mut self, mut num_of_bits: u32) -> u32 {
                let mask = (1u32 << num_of_bits) - 1;
                let mut num: u32 = 0;
                while num_of_bits >= 8 {
                    self.lastbyte = (self.lastbyte << 8) | self.read_byte();
                    num |= (self.lastbyte >> self.lastbits) << (num_of_bits - 8);
                    num_of_bits -= 8;
                }
                if num_of_bits > 0 {
                    if self.lastbits < num_of_bits {
                        self.lastbits += 8;
                        self.lastbyte = (self.lastbyte << 8) | self.read_byte();
                    }
                    self.lastbits -= num_of_bits;
                    num |= (self.lastbyte >> self.lastbits) & ((1u32 << num_of_bits) - 1);
                }
                num & mask
            }

            fn decode_ints(&mut self, num_of_bits: u32, sizes: &[u32; 3]) -> [i32; 3] {
                let mut bytes = [0u32; 32];
                let mut num_of_bytes = 0;
                let mut remaining_bits = num_of_bits;
                while remaining_bits > 8 {
                    bytes[num_of_bytes] = self.decode_bits(8);
                    num_of_bytes += 1;
                    remaining_bits -= 8;
                }
                if remaining_bits > 0 {
                    bytes[num_of_bytes] = self.decode_bits(remaining_bits);
                    num_of_bytes += 1;
                }
                let mut nums = [0i32; 3];
                for i in (1..3).rev() {
                    let mut num: u32 = 0;
                    for j in (0..num_of_bytes).rev() {
                        num = (num << 8) | bytes[j];
                        let p = num / sizes[i];
                        bytes[j] = p;
                        num -= p * sizes[i];
                    }
                    nums[i] = num as i32;
                }
                nums[0] = (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) as i32;
                nums
            }
        }

        fn sizeofint(size: u32) -> u32 {
            let mut num: u32 = 1;
            let mut bits: u32 = 0;
            while size >= num && bits < 32 {
                bits += 1;
                num <<= 1;
            }
            bits
        }

        fn sizeofints(sizes: &[u32; 3]) -> u32 {
            let mut bytes = [0u32; 32];
            let mut num_of_bytes: usize = 1;
            bytes[0] = 1;
            for &size in sizes {
                let mut tmp: u64 = 0;
                for byte in bytes.iter_mut().take(num_of_bytes) {
                    tmp += *byte as u64 * size as u64;
                    *byte = (tmp & 0xff) as u32;
                    tmp >>= 8;
                }
                while tmp != 0 {
                    bytes[num_of_bytes] = (tmp & 0xff) as u32;
                    num_of_bytes += 1;
                    tmp >>= 8;
                }
            }
            let mut num: u32 = 1;
            let mut num_of_bits: u32 = 0;
            let last = num_of_bytes - 1;
            while bytes[last] >= num {
                num_of_bits += 1;
                num *= 2;
            }
            num_of_bits + last as u32 * 8
        }

        fn add(a: [i32; 3], b: [i32; 3]) -> [i32; 3] {
            std::array::from_fn(|k| a[k].wrapping_add(b[k]))
        }

        pub fn decompress_coords(xdr: &mut XdrReader, natoms: usize) -> Result<Vec<f32>, String> {
            let lsize = xdr.read_i32()? as usize;
            if lsize != natoms {
                return Err(format!("coord block size {lsize} != natoms {natoms}"));
            }
            if natoms <= 9 {
                return (0..natoms * 3)
                    .map(|_| Ok(xdr.read_f32()? * 10.0))
                    .collect();
            }
            let precision = xdr.read_f32()?;
            if precision == 0.0 {
                return Err("zero precision in XTC".into());
            }
            let inv_precision = 1.0f32 / precision;
            let mut minint = [0i32; 3];
            let mut maxint = [0i32; 3];
            for v in minint.iter_mut().chain(&mut maxint) {
                *v = xdr.read_i32()?;
            }
            let mut sizeint = [0u32; 3];
            for i in 0..3 {
                let size = maxint[i] as i64 - minint[i] as i64 + 1;
                if !(1..=i32::MAX as i64).contains(&size) {
                    return Err(format!(
                        "invalid XTC coordinate range {}..{}",
                        minint[i], maxint[i]
                    ));
                }
                sizeint[i] = size as u32;
            }
            let bitsizeint = sizeint.map(sizeofint);
            let bitsize = if (sizeint[0] | sizeint[1] | sizeint[2]) > 0x00ff_ffff {
                0
            } else {
                sizeofints(&sizeint)
            };
            let smallidx_raw = xdr.read_i32()?;
            if !(FIRSTIDX as i32..=LASTIDX as i32).contains(&smallidx_raw) {
                return Err(format!("invalid XTC smallidx {smallidx_raw}"));
            }
            let mut smallidx = smallidx_raw as usize;
            let nbytes = xdr.read_u32()? as usize;
            let buf = xdr.read_opaque(nbytes)?;
            if natoms > nbytes * 4 + 16 {
                return Err(format!(
                    "XTC frame claims {natoms} atoms but its {nbytes}-byte bitstream cannot hold them"
                ));
            }

            let mut bits = BitReader {
                buf,
                cnt: 0,
                lastbits: 0,
                lastbyte: 0,
            };
            let mut atoms: Vec<[i32; 3]> = Vec::new();
            let mut run = 0;
            let mut i = 0;
            while i < natoms {
                let large = if bitsize == 0 {
                    bitsizeint.map(|n| bits.decode_bits(n) as i32)
                } else {
                    bits.decode_ints(bitsize, &sizeint)
                };
                let large = add(large, minint);
                i += 1;
                let mut is_smaller = 0;
                if bits.decode_bits(1) == 1 {
                    let run_val = bits.decode_bits(5) as i32;
                    is_smaller = run_val % 3 - 1;
                    run = run_val / 3;
                }
                let smallnum = (MAGICINTS[smallidx] / 2) as i32;
                let mut prevcoord = large;
                for k in 0..run {
                    let small = bits.decode_ints(smallidx as u32, &[MAGICINTS[smallidx]; 3]);
                    prevcoord = add(add(small, prevcoord), [-smallnum; 3]);
                    i += 1;
                    atoms.push(prevcoord);
                    if k == 0 {
                        atoms.push(large);
                    }
                }
                if run == 0 {
                    atoms.push(large);
                }
                smallidx = (smallidx as i32 + is_smaller) as usize;
                if !(FIRSTIDX..=LASTIDX).contains(&smallidx) {
                    return Err("invalid sizesmall in xdr3dfcoord".into());
                }
            }
            atoms.truncate(natoms);
            let in_nm = atoms.iter().flatten().map(|&c| c as f32 * inv_precision);
            Ok(in_nm.map(|c| c * 10.0).collect())
        }
    }

    /// Decode `frame` with both decoders and compare every bit, or the error.
    /// Returns whether it decoded.
    fn matches_reference(frame: &[u8], what: &str) -> bool {
        let mut xdr = XdrReader::new(frame);
        let natoms = match read_frame_header(&mut xdr) {
            Ok(Some(header)) => header.natoms,
            _ => return false,
        };
        let block = xdr.pos;
        let expected = reference::decompress_coords(&mut xdr, natoms);
        let end = xdr.pos;
        xdr.seek(block);
        let result = decompress_coords(&mut xdr, natoms);
        assert_eq!(xdr.pos, end, "{what}");
        let bits = |v: Vec<f32>| v.into_iter().map(f32::to_bits).collect::<Vec<_>>();
        let decoded = expected.is_ok();
        assert_eq!(result.map(bits), expected.map(bits), "{what}");
        decoded
    }

    /// A small deterministic random number generator (xorshift).
    struct Random(u64);

    impl Random {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }

        fn below(&mut self, n: u64) -> u64 {
            (self.next() >> 16) % n
        }

        fn bytes(&mut self, n: usize) -> Vec<u8> {
            (0..n).map(|_| self.below(256) as u8).collect()
        }
    }

    #[test]
    fn fixtures_decode_like_the_reference() {
        for name in ["1crn_vibration.xtc", "caffeine_water_vibration.xtc"] {
            let path = format!("{}/../../tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
            let data = std::fs::read(path).expect("read XTC");
            for &offset in &build_index(&data).expect("index").offsets {
                let what = format!("{name} at {offset}");
                assert!(matches_reference(&data[offset as usize..], &what));
            }
        }
        assert!(matches_reference(&tiny_xtc(9, 1), "nine atoms"));
    }

    #[test]
    fn any_bitstream_decodes_like_the_reference() {
        let mut random = Random(1);
        // Sizes of coordinate ranges: packed into a few bits up to 72, or too
        // large to pack in one, two or all dimensions.
        let sizes: [[u64; 3]; 9] = [
            [1, 1, 1],
            [7, 1, 300],
            [1 << 13, 1 << 13, 1 << 13],
            [60_000, 1, 1 << 20],
            [3_000_000, 2_500_000, 2_700_000],
            [0xff_ffff, 0xff_ffff, 0xff_ffff],
            [1 << 24, 5, 1],
            [1, i32::MAX as u64, 1 << 25],
            [i32::MAX as u64; 3],
        ];
        let precisions = [1000.0, 1e6, -0.5, 1e-30, 1e30, f32::INFINITY, f32::NAN];
        let mut decoded = 0;
        for smallidx in FIRSTIDX..=LASTIDX {
            for size in sizes {
                for _ in 0..8 {
                    let ranges = size.map(|size| {
                        let last = 1 + random.below(size);
                        let first = i32::MIN as i64 + random.below((1 << 32) - last) as i64;
                        [first as i32, (first + last as i64 - 1) as i32]
                    });
                    let precision = precisions[random.below(7) as usize];
                    let natoms = 10 + random.below(40);
                    // Often too few bytes for the atoms: the rest reads as zeros.
                    let length = natoms / 4 + random.below(natoms * 12);
                    let bits = random.bytes(length as usize);
                    let frame =
                        ranged_frame(natoms as i32, precision, ranges, smallidx as i32, &bits);
                    let what = format!("smallidx {smallidx}, ranges {ranges:?}, {length} bytes");
                    decoded += matches_reference(&frame, &what) as usize;
                }
            }
        }
        // Only a run of steps beyond an end of the table is an error.
        assert!(decoded > 4000, "{decoded}");
    }

    #[test]
    fn damaged_frames_decode_like_the_reference() {
        let data = demo_xtc();
        let frame = &data[..build_index(&data).expect("index").offsets[1] as usize];
        let mut random = Random(2);
        let mut decoded = 0;
        for round in 0..2000 {
            let mut damaged = frame.to_vec();
            // Half of the rounds also hit the coordinate block's own header.
            let from = if round % 2 == 0 { 52 } else { FRAME_PEEK_BYTES };
            for _ in 0..1 + random.below(4) {
                let at = from + random.below((frame.len() - from) as u64) as usize;
                damaged[at] = random.below(256) as u8;
            }
            let end = FRAME_PEEK_BYTES + random.below(frame.len() as u64) as usize;
            damaged.truncate(if round % 8 == 0 { end } else { frame.len() });
            decoded += matches_reference(&damaged, &format!("round {round}")) as usize;
        }
        assert!((500..1990).contains(&decoded), "{decoded}");
    }

    #[test]
    fn an_eager_parse_allocates_its_positions_once() {
        let data = demo_xtc();
        let positions = parse_xtc(&data).expect("parse").frame_positions_flat;
        assert_eq!(positions.len(), 100 * 327 * 3);
        assert_eq!(positions.capacity(), positions.len());
        // Headers that do not add up leave the error to the frame that has it.
        let cut = &data[..data.len() - 8];
        let err = parse_xtc(cut).err().expect("cut short");
        assert!(err.contains("reading opaque"), "{err}");
    }
}
