//! The single registry of file formats the bindings expose.
//!
//! Every per-format `parse_*` function in the WASM (`megane-wasm`) and PyO3
//! (`megane-python`) bindings is generated from the two tables below,
//! [`for_each_structure_format!`] and [`for_each_trajectory_format!`]. A format
//! added here therefore appears on both hosts at once with the same name and
//! signature — CRITICAL RULE #6 (host consistency) by construction rather than
//! by review. The tables also drive [`StructureFormat`] / [`TrajectoryFormat`],
//! whose `parse` is the one place a format is dispatched to its parser.
//!
//! A binding consumes a table with the callback pattern: it defines a
//! `macro_rules!` that turns one entry into one exported function and passes
//! that macro's name to the table macro.
//!
//! Host-specific exports that are deliberately *not* in these tables (each
//! binding's parity test keeps an explicit allowlist of them):
//!
//! - WASM only: the lazy decoders (`XtcDecoder`, `LammpstrjDecoder`,
//!   `StructureFrameDecoder`), the bounded-prefix first-paint helpers
//!   (`parse_structure_prefix`, `decode_trajectory_frame0`), and the
//!   topology-side helpers the browser calls on text it already holds
//!   (`parse_top_bonds`, `parse_top_bonds_with_includes`, `parse_pdb_bonds`,
//!   `extract_labels`).
//! - Python only: `parse_amber(prmtop, inpcrd)` (a two-file parse; the browser
//!   joins prmtop + inpcrd in its pipeline instead) and
//!   `parse_top_bonds_from_path` (resolves `#include`s from the filesystem).
//! - Both, but not structures: `parse_jcampdx` (a spectrum, no coordinates) and
//!   `parse_psf_bonds` (bond pairs only).

use crate::parser::ParsedStructure;
use crate::reader::{decode_text, into_text, TextSource};
use crate::trajectory::TrajectoryData;
use std::borrow::Cow;

/// Every structure format, as `Variant => binding_fn(arg: type);`.
///
/// `binding_fn` is the exported name on both hosts (`megane_wasm.parse_pdb`,
/// `megane_parser.parse_pdb`); `arg: type` is its single argument, `&str` for
/// text formats and `&[u8]` for binary ones. The `#[doc]` attributes on each
/// entry become the exported function's documentation. They are plain string
/// attributes rather than `///` comments because `macro_rules!` turns `///`
/// into raw-string literals, which `wasm-bindgen` copies verbatim (`r"…"`)
/// into the generated `.d.ts`.
///
/// Call it with the name of a macro that accepts
/// `$( $(#[doc = $doc:tt])* $variant:ident => $binding:ident($arg:ident: $ty:ty); )*`.
#[macro_export]
macro_rules! for_each_structure_format {
    ($callback:ident) => {
        $callback! {
            #[doc = " Parse a PDB file text and return structured data."]
            Pdb => parse_pdb(text: &str);
            #[doc = " Parse a GRO file text and return structured data."]
            Gro => parse_gro(text: &str);
            #[doc = " Parse an XYZ file text and return structured data."]
            Xyz => parse_xyz(text: &str);
            #[doc = " Parse an XCrySDen structure file (`.xsf` / `.axsf`) and return"]
            #[doc = " structured data. An `ANIMSTEPS` animation yields a multi-frame"]
            #[doc = " structure."]
            Xsf => parse_xsf(text: &str);
            #[doc = " Parse a Chemical Markup Language (`.cml`) document and return"]
            #[doc = " structured data."]
            Cml => parse_cml(text: &str);
            #[doc = " Parse a VASP POSCAR / CONTCAR / XDATCAR (also `.vasp`) text and"]
            #[doc = " return structured data. An XDATCAR yields a multi-frame structure."]
            Vasp => parse_vasp(text: &str);
            #[doc = " Parse a Molden file (`.molden`) and return structured data. A"]
            #[doc = " `[GEOMETRIES] XYZ` block yields a multi-frame structure."]
            Molden => parse_molden(text: &str);
            #[doc = " Parse a Chem3D XML (`.c3xml`) document and return structured data."]
            C3xml => parse_c3xml(text: &str);
            #[doc = " Parse a Wavefunction Odyssey (`.xodydata` / `.odydata`) file and"]
            #[doc = " return structured data. The XML and text flavours are detected"]
            #[doc = " from the content."]
            Odydata => parse_odydata(text: &str);
            #[doc = " Parse a CASTEP / Quantum ESPRESSO NMR `.magres` file and return"]
            #[doc = " structured data from its `[atoms]` block."]
            Magres => parse_magres(text: &str);
            #[doc = " Parse a GAMESS (US / Firefly) output file and return structured"]
            #[doc = " data. Each `COORDINATES OF ALL ATOMS ARE` block becomes a frame."]
            Gamess => parse_gamess(text: &str);
            #[doc = " Parse a CASTEP `.phonon` lattice-dynamics file and return the"]
            #[doc = " periodic structure from its header."]
            Phonon => parse_phonon(text: &str);
            #[doc = " Parse an MDL Molfile (V2000) text and return structured data."]
            Mol => parse_mol(text: &str);
            #[doc = " Parse a Tripos MOL2 file text and return structured data."]
            Mol2 => parse_mol2(text: &str);
            #[doc = " Parse a CIF file text and return structured data."]
            #[doc = ""]
            #[doc = " Auto-detects mmCIF (PDBx/macromolecular) vs small-molecule CIF"]
            #[doc = " and routes to the appropriate parser."]
            Cif => parse_cif(text: &str);
            #[doc = " Parse an mmCIF (PDBx) file text and return structured data."]
            Mmcif => parse_mmcif(text: &str);
            #[doc = " Parse a LAMMPS data file text and return structured data."]
            LammpsData => parse_lammps_data(text: &str);
            #[doc = " Parse an AMBER prmtop topology file (topology only, positions at"]
            #[doc = " origin)."]
            Prmtop => parse_prmtop(text: &str);
            #[doc = " Parse a LAMMPS dump as a standalone multi-frame **structure**"]
            #[doc = " (frame-0 topology + extra frames). Element identities are the"]
            #[doc = " integer LAMMPS `type` ids used as an atomic-number proxy; bonds"]
            #[doc = " are inferred from frame 0."]
            LammpsDump => parse_lammpstrj_structure(text: &str);
            #[doc = " Parse an ASE .traj file (ULM binary format) and return"]
            #[doc = " structured data."]
            AseTraj => parse_traj(data: &[u8]);
        }
    };
}

/// Every trajectory format (frames attached to a separately loaded topology),
/// as `Variant => wasm_fn / python_fn(arg: type);`.
///
/// The two hosts historically name these differently (`parse_xtc_file` in the
/// browser, `parse_xtc` in Python) and both names are public API, so each
/// entry carries both; a binding uses its own and ignores the other.
///
/// Call it with the name of a macro that accepts
/// `$( $(#[doc = $doc:tt])* $variant:ident => $wasm:ident / $py:ident($arg:ident: $ty:ty); )*`.
#[macro_export]
macro_rules! for_each_trajectory_format {
    ($callback:ident) => {
        $callback! {
            #[doc = " Parse an XTC trajectory binary and return frame data."]
            Xtc => parse_xtc_file / parse_xtc(data: &[u8]);
            #[doc = " Parse a DCD trajectory binary (CHARMM/NAMD/X-PLOR) and return"]
            #[doc = " frame data."]
            Dcd => parse_dcd_file / parse_dcd(data: &[u8]);
            #[doc = " Parse an AMBER NetCDF trajectory binary (`.nc`) and return frame"]
            #[doc = " data."]
            NetCdf => parse_netcdf_file / parse_netcdf(data: &[u8]);
            #[doc = " Parse a LAMMPS dump trajectory (`.lammpstrj`) text and return"]
            #[doc = " frame data."]
            LammpsDump => parse_lammpstrj_file / parse_lammpstrj(text: &str);
        }
    };
}

/// Whether a format's parser reads text or raw bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Encoding {
    Text,
    Binary,
}

impl Encoding {
    /// `"text"` / `"binary"`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Encoding::Text => "text",
            Encoding::Binary => "binary",
        }
    }
}

/// Maps a binding argument type (`&str` / `&[u8]`) to its [`Encoding`], so the
/// tables above state each format's encoding exactly once — in its signature.
pub trait InputEncoding {
    const ENCODING: Encoding;
}

impl InputEncoding for &str {
    const ENCODING: Encoding = Encoding::Text;
}

impl InputEncoding for &[u8] {
    const ENCODING: Encoding = Encoding::Binary;
}

/// The file handed to a format's parser.
///
/// Either form is accepted for any format: a binary format reads text input as
/// its UTF-8 bytes, and a text format decodes bytes ([`decode_text`]).
pub enum FormatInput<'a> {
    Text(TextSource<'a>),
    Bytes(&'a [u8]),
}

impl<'a> From<&'a str> for FormatInput<'a> {
    fn from(text: &'a str) -> Self {
        FormatInput::Text(TextSource::Whole(text.into()))
    }
}

impl<'a> From<&'a [u8]> for FormatInput<'a> {
    fn from(data: &'a [u8]) -> Self {
        FormatInput::Bytes(data)
    }
}

impl<'a> FormatInput<'a> {
    fn source(self) -> TextSource<'a> {
        match self {
            FormatInput::Text(text) => text,
            FormatInput::Bytes(data) => TextSource::Whole(decode_text(data)),
        }
    }

    fn text(self) -> Result<Cow<'a, str>, String> {
        self.source().into_text()
    }

    fn bytes(self) -> Result<Cow<'a, [u8]>, String> {
        match self {
            FormatInput::Text(text) => Ok(match text.into_text()? {
                Cow::Borrowed(text) => Cow::Borrowed(text.as_bytes()),
                Cow::Owned(text) => Cow::Owned(text.into_bytes()),
            }),
            FormatInput::Bytes(data) => Ok(Cow::Borrowed(data)),
        }
    }
}

/// Normalise an extension for lookup: lowercase with a leading dot, so
/// `"PDB"`, `"pdb"`, and `".pdb"` all match.
fn normalize_extension(ext: &str) -> String {
    let lower = ext.to_ascii_lowercase();
    if lower.starts_with('.') {
        lower
    } else {
        format!(".{lower}")
    }
}

macro_rules! define_structure_formats {
    ($( $(#[doc = $doc:tt])* $variant:ident => $binding:ident($arg:ident: $ty:ty); )*) => {
        /// A structure format megane parses (topology + frame 0, optionally
        /// extra frames). Generated from [`for_each_structure_format!`].
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum StructureFormat {
            $( $(#[doc = $doc])* $variant, )*
        }

        impl StructureFormat {
            /// Every structure format, in table order.
            pub const ALL: &'static [StructureFormat] = &[$(StructureFormat::$variant),*];

            /// The exported `parse_*` function name on both hosts.
            pub const fn binding_name(self) -> &'static str {
                match self {
                    $( StructureFormat::$variant => stringify!($binding), )*
                }
            }

            /// Whether the binding takes the file as text or bytes.
            pub const fn encoding(self) -> Encoding {
                match self {
                    $( StructureFormat::$variant => <$ty as InputEncoding>::ENCODING, )*
                }
            }
        }
    };
}

for_each_structure_format!(define_structure_formats);

macro_rules! define_trajectory_formats {
    ($( $(#[doc = $doc:tt])* $variant:ident => $wasm:ident / $py:ident($arg:ident: $ty:ty); )*) => {
        /// A trajectory format (frames attached to a separately loaded
        /// topology). Generated from [`for_each_trajectory_format!`].
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum TrajectoryFormat {
            $( $(#[doc = $doc])* $variant, )*
        }

        impl TrajectoryFormat {
            /// Every trajectory format, in table order.
            pub const ALL: &'static [TrajectoryFormat] = &[$(TrajectoryFormat::$variant),*];

            /// The exported function name in the WASM binding.
            pub const fn wasm_binding_name(self) -> &'static str {
                match self {
                    $( TrajectoryFormat::$variant => stringify!($wasm), )*
                }
            }

            /// The exported function name in the Python binding.
            pub const fn python_binding_name(self) -> &'static str {
                match self {
                    $( TrajectoryFormat::$variant => stringify!($py), )*
                }
            }

            /// Whether the binding takes the file as text or bytes.
            pub const fn encoding(self) -> Encoding {
                match self {
                    $( TrajectoryFormat::$variant => <$ty as InputEncoding>::ENCODING, )*
                }
            }
        }
    };
}

for_each_trajectory_format!(define_trajectory_formats);

/// The extension a LAMMPS file named LAMMPS-style dispatches under: `".data"`
/// for `data.<name>` and for a numbered `<name>.data.<number>`, `".dump"` for
/// `dump.<name>`, `None` otherwise.
///
/// LAMMPS names files by what they are rather than by an extension —
/// `read_data data.peptide`, `write_data data.final`,
/// `dump 1 all atom 100 dump.melt` — so the file name's *first* word, not its
/// last, says which parser reads it. Sequential data files are also numbered
/// after the word (`write_data sample.data.${i}` → `sample.data.001`): a
/// `.data.` in the middle followed by a digit names LAMMPS data too. Only a
/// digit: a word there (`seed.data.ts`, `user.data.json`) is another
/// program's file. A name that also ends in a registered extension is that
/// format instead: LAMMPS's `dump xyz` style writes an XYZ file,
/// conventionally `dump.xyz`, `data.lammps` is already LAMMPS data by its
/// extension, and `sample.data.1.xyz` is XYZ.
///
/// Matching is case-insensitive on the basename (either path separator). This
/// is the canonical rule; `lammpsPrefixExt` in `src/parsers/fileNames.ts` and
/// `lammps_prefix_ext` in `python/megane/parsers/dispatch.py` mirror it, and all
/// three are tested against the one case table in
/// `tests/fixtures/lammps_prefix_names.json`.
pub fn lammps_prefix_extension(file_name: &str) -> Option<&'static str> {
    let base = file_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(file_name)
        .to_ascii_lowercase();
    let ext = match (base.strip_prefix("data."), base.strip_prefix("dump.")) {
        (Some(rest), _) if !rest.is_empty() => ".data",
        (_, Some(rest)) if !rest.is_empty() => ".dump",
        _ if has_numbered_data_infix(&base) => ".data",
        _ => return None,
    };
    let last = &base[base.rfind('.').unwrap_or(0)..];
    if StructureFormat::from_extension(last).is_some()
        || TrajectoryFormat::from_extension(last).is_some()
    {
        return None;
    }
    Some(ext)
}

/// Whether the lower-cased basename `base` has a `.data.` after at least one
/// character and followed by a digit (`sample.data.001`).
fn has_numbered_data_infix(base: &str) -> bool {
    base.as_bytes()
        .windows(7)
        .skip(1)
        .any(|w| w.starts_with(b".data.") && w[6].is_ascii_digit())
}

/// Parse a `.cif` file, auto-detecting mmCIF (PDBx/macromolecular) vs
/// small-molecule CIF and routing to the matching parser.
pub fn parse_cif_auto(text: &str) -> Result<ParsedStructure, String> {
    if crate::mmcif::is_mmcif(text) {
        crate::mmcif::parse(text)
    } else {
        crate::cif::parse(text)
    }
}

impl StructureFormat {
    /// The file extensions (lowercase, with the leading dot) a structure file of
    /// this format is opened by. Mirrors `STRUCTURE_EXTS` in
    /// `src/parsers/fileNames.ts` and `TEXT_PARSERS` / `BINARY_PARSERS` in
    /// `python/megane/parsers/dispatch.py` (the bindings' parity tests pin all
    /// three together). VASP's extensionless `POSCAR` / `CONTCAR` / `XDATCAR`
    /// names are matched by basename on each host and resolve to `.vasp`.
    pub const fn extensions(self) -> &'static [&'static str] {
        match self {
            StructureFormat::Pdb => &[".pdb"],
            StructureFormat::Gro => &[".gro"],
            StructureFormat::Xyz => &[".xyz", ".jxyz", ".extxyz"],
            StructureFormat::Xsf => &[".xsf", ".axsf"],
            StructureFormat::Cml => &[".cml"],
            StructureFormat::Vasp => &[".vasp"],
            StructureFormat::Molden => &[".molden"],
            StructureFormat::C3xml => &[".c3xml"],
            StructureFormat::Odydata => &[".xodydata", ".odydata"],
            StructureFormat::Magres => &[".magres"],
            StructureFormat::Gamess => &[".gamess"],
            StructureFormat::Phonon => &[".phonon"],
            StructureFormat::Mol => &[".mol", ".sdf"],
            StructureFormat::Mol2 => &[".mol2"],
            StructureFormat::Cif => &[".cif"],
            StructureFormat::Mmcif => &[".mmcif"],
            StructureFormat::LammpsData => &[".data", ".lammps"],
            StructureFormat::Prmtop => &[".prmtop"],
            StructureFormat::LammpsDump => &[".lammpstrj", ".dump", ".trj"],
            StructureFormat::AseTraj => &[".traj"],
        }
    }

    /// The structure format a file extension opens as (case-insensitive, with
    /// or without the leading dot), or `None` for an unknown extension.
    pub fn from_extension(ext: &str) -> Option<Self> {
        let ext = normalize_extension(ext);
        Self::ALL
            .iter()
            .copied()
            .find(|f| f.extensions().contains(&ext.as_str()))
    }

    /// Parse `input` as this format.
    pub fn parse(self, input: FormatInput<'_>) -> Result<ParsedStructure, String> {
        use crate::*;
        match self {
            StructureFormat::Pdb => pdb::parse_source(input.source()),
            StructureFormat::Gro => gro::parse(&input.text()?),
            StructureFormat::Xyz => xyz::parse_source(input.source()),
            StructureFormat::Xsf => xsf::parse(&input.text()?),
            StructureFormat::Cml => cml::parse(&input.text()?),
            StructureFormat::Vasp => vasp::parse(&input.text()?),
            StructureFormat::Molden => molden::parse(&input.text()?),
            StructureFormat::C3xml => c3xml::parse(&input.text()?),
            StructureFormat::Odydata => odydata::parse(&input.text()?),
            StructureFormat::Magres => magres::parse(&input.text()?),
            StructureFormat::Gamess => gamess::parse(&input.text()?),
            StructureFormat::Phonon => phonon::parse(&input.text()?),
            StructureFormat::Mol => mol::parse(&input.text()?),
            StructureFormat::Mol2 => mol2::parse(&input.text()?),
            StructureFormat::Cif => parse_cif_auto(&input.text()?),
            StructureFormat::Mmcif => mmcif::parse(&input.text()?),
            StructureFormat::LammpsData => lammps_data::parse(&input.text()?),
            StructureFormat::Prmtop => amber::parse_prmtop(&input.text()?),
            StructureFormat::LammpsDump => {
                lammpstrj::parse_lammpstrj_structure_source(input.source())
            }
            StructureFormat::AseTraj => traj::parse_traj(&input.bytes()?),
        }
    }
}

/// Parse `input` as structure format `format` (shorthand for
/// [`StructureFormat::parse`]).
pub fn parse_structure<'a>(
    format: StructureFormat,
    input: impl Into<FormatInput<'a>>,
) -> Result<ParsedStructure, String> {
    format.parse(input.into())
}

/// Parse the first frame of a multi-frame text file (`"xyz"`, `"pdb"` or
/// `"lammpstrj"`) before the rest of it is there. `data` holds the first
/// `head_len` bytes of the file and, behind them, the last ones of a PDB, which
/// has the CONECT records of its models there. Fails if the frame may not be all
/// in the first ones.
pub fn parse_frame0_prefix(
    kind: &str,
    mut data: Vec<u8>,
    head_len: usize,
    is_whole_file: bool,
) -> Result<ParsedStructure, String> {
    if !is_whole_file {
        // Bytes are missing in between: leave out the two lines they cut.
        let (head, tail) = data.split_at(head_len.min(data.len()));
        let is_break = |byte: &u8| *byte == b'\n';
        let from = head.iter().rposition(is_break).map_or(0, |at| at + 1);
        let to = tail
            .iter()
            .position(is_break)
            .map_or(data.len(), |at| head.len() + at + 1);
        data.drain(from..to);
    }
    let text = into_text(data);
    match kind {
        "xyz" => crate::xyz::parse_frame0(&text),
        "pdb" => crate::pdb::parse_frame0_prefix(&text, is_whole_file),
        "lammpstrj" => crate::lammpstrj::parse_frame0_prefix(&text, is_whole_file),
        _ => Err(format!("no first frame to parse in a {kind} file")),
    }
}

impl TrajectoryFormat {
    /// The file extensions (lowercase, with the leading dot) a trajectory of
    /// this format is attached by. Mirrors `TRAJECTORY_EXTS` in
    /// `src/parsers/fileNames.ts`.
    pub const fn extensions(self) -> &'static [&'static str] {
        match self {
            TrajectoryFormat::Xtc => &[".xtc"],
            TrajectoryFormat::Dcd => &[".dcd"],
            TrajectoryFormat::NetCdf => &[".nc"],
            TrajectoryFormat::LammpsDump => &[".lammpstrj", ".dump", ".trj"],
        }
    }

    /// The trajectory format a file extension attaches as (case-insensitive,
    /// with or without the leading dot), or `None` for an unknown extension.
    pub fn from_extension(ext: &str) -> Option<Self> {
        let ext = normalize_extension(ext);
        Self::ALL
            .iter()
            .copied()
            .find(|f| f.extensions().contains(&ext.as_str()))
    }

    /// Parse `input` as this format.
    pub fn parse(self, input: FormatInput<'_>) -> Result<TrajectoryData, String> {
        match self {
            TrajectoryFormat::Xtc => crate::xtc::parse_xtc(&input.bytes()?),
            TrajectoryFormat::Dcd => crate::dcd::parse_dcd(&input.bytes()?),
            TrajectoryFormat::NetCdf => crate::netcdf::parse_netcdf(&input.bytes()?),
            TrajectoryFormat::LammpsDump => {
                crate::lammpstrj::parse_lammpstrj_source(input.source())
            }
        }
    }
}

/// Parse `input` as trajectory format `format` (shorthand for
/// [`TrajectoryFormat::parse`]).
pub fn parse_trajectory<'a>(
    format: TrajectoryFormat,
    input: impl Into<FormatInput<'a>>,
) -> Result<TrajectoryData, String> {
    format.parse(input.into())
}

fn json_string_list(items: &[&str]) -> String {
    let quoted: Vec<String> = items.iter().map(|s| format!("\"{s}\"")).collect();
    format!("[{}]", quoted.join(","))
}

/// The registry as JSON, exposed by both bindings as `format_registry()` so
/// each host's tests can check its exports and extension tables against the
/// one source of truth:
///
/// ```json
/// {"structure":[{"binding":"parse_pdb","encoding":"text","extensions":[".pdb"]},…],
///  "trajectory":[{"wasm":"parse_xtc_file","python":"parse_xtc","encoding":"binary","extensions":[".xtc"]},…]}
/// ```
///
/// Every value is a fixed identifier or extension from the tables above, so no
/// JSON escaping is needed.
pub fn registry_json() -> String {
    let structure: Vec<String> = StructureFormat::ALL
        .iter()
        .map(|f| {
            format!(
                r#"{{"binding":"{}","encoding":"{}","extensions":{}}}"#,
                f.binding_name(),
                f.encoding().as_str(),
                json_string_list(f.extensions())
            )
        })
        .collect();
    let trajectory: Vec<String> = TrajectoryFormat::ALL
        .iter()
        .map(|f| {
            format!(
                r#"{{"wasm":"{}","python":"{}","encoding":"{}","extensions":{}}}"#,
                f.wasm_binding_name(),
                f.python_binding_name(),
                f.encoding().as_str(),
                json_string_list(f.extensions())
            )
        })
        .collect();
    format!(
        r#"{{"structure":[{}],"trajectory":[{}]}}"#,
        structure.join(","),
        trajectory.join(",")
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reader::assert_same_in_parts;
    use std::collections::HashSet;

    macro_rules! fixture {
        ($name:literal) => {
            include_str!(concat!("../../../tests/fixtures/", $name))
        };
    }
    macro_rules! fixture_bytes {
        ($name:literal) => {
            include_bytes!(concat!("../../../tests/fixtures/", $name))
        };
    }

    #[test]
    fn frame0_is_parsed_from_the_ends_of_a_file() {
        let atom = |serial: usize, x: f32| {
            format!("ATOM  {serial:>5}  C   LIG A   1    {x:>8.3}   0.000   0.000  1.00  0.00           C\n")
        };
        let model = |n| format!("MODEL {n}\n{}{}ENDMDL\n", atom(1, 0.0), atom(2, 9.0));
        let pdb = format!(
            "{}{}{}CONECT    1    2\nEND\n",
            model(1),
            model(2),
            model(3)
        );
        let parse = |kind: &str, head: &str, tail: &str, is_whole_file| {
            let data = [head, tail].concat().into_bytes();
            parse_frame0_prefix(kind, data, head.len(), is_whole_file)
        };

        // Cut inside an atom of model 2 and one of model 3.
        let cut = pdb.len() - 90;
        let head_len = model(1).len() + 40;
        let got = parse("pdb", &pdb[..head_len], &pdb[cut..], false).unwrap();
        let whole = crate::pdb::parse_frame0(&pdb).unwrap();
        assert_eq!(got.positions, whole.positions);
        assert_eq!((&got.bonds, got.n_file_bonds), (&whole.bonds, 1));
        assert!(got.warnings.is_empty());
        // Without the end the bond is not known, and without its end model 1 is not.
        let got = parse("pdb", &pdb[..head_len], "", false).unwrap();
        assert_eq!(got.n_file_bonds, 0);
        assert!(parse("pdb", &pdb[..60], "", false).is_err());

        // A frame that ends at the last line break before the cut, or after it.
        let xyz = "2\n\nC 0 0 0\nC 1 0 0\n2\n\nC 0 0 0\nC 2 0 0\n";
        assert_eq!(parse("xyz", &xyz[..22], "", false).unwrap().n_atoms, 2);
        assert!(parse("xyz", &xyz[..18], "", false).is_err());
        // The last line of a whole file needs no line break.
        assert_eq!(parse("xyz", &xyz[..19], "", true).unwrap().n_atoms, 2);

        let frame = |x: f32| {
            format!("ITEM: TIMESTEP\n0\nITEM: NUMBER OF ATOMS\n1\nITEM: BOX BOUNDS pp pp pp\n0 9\n0 9\n0 9\nITEM: ATOMS id type x y z\n1 1 {x} 0 0\n")
        };
        let dump = [frame(1.0), frame(2.0)].concat();
        let one = frame(1.0).len();
        for (end, is_whole_file) in [(one + 15, false), (one, true), (dump.len(), true)] {
            let got = parse("lammpstrj", &dump[..end], "", is_whole_file).unwrap();
            assert_eq!(got.positions, [1.0, 0.0, 0.0]);
            assert!(got.frame_positions_flat.is_empty());
        }
        assert!(parse("lammpstrj", &dump[..one], "", false).is_err());

        assert!(parse("gro", "", "", true).is_err());
    }

    #[test]
    fn binding_names_are_unique_and_prefixed() {
        let names: HashSet<_> = StructureFormat::ALL
            .iter()
            .map(|f| f.binding_name())
            .collect();
        assert_eq!(names.len(), StructureFormat::ALL.len());
        assert!(names.iter().all(|n| n.starts_with("parse_")));
        assert!(names.contains("parse_pdb"));
        assert!(names.contains("parse_lammpstrj_structure"));

        let wasm: HashSet<_> = TrajectoryFormat::ALL
            .iter()
            .map(|f| f.wasm_binding_name())
            .collect();
        let py: HashSet<_> = TrajectoryFormat::ALL
            .iter()
            .map(|f| f.python_binding_name())
            .collect();
        assert_eq!(wasm.len(), TrajectoryFormat::ALL.len());
        assert_eq!(py.len(), TrajectoryFormat::ALL.len());
        assert_eq!(TrajectoryFormat::Xtc.wasm_binding_name(), "parse_xtc_file");
        assert_eq!(TrajectoryFormat::Xtc.python_binding_name(), "parse_xtc");
        // No trajectory binding may shadow a structure binding on either host.
        assert!(wasm.is_disjoint(&names));
        assert!(py.is_disjoint(&names));
    }

    #[test]
    fn encodings_follow_the_binding_signature() {
        for f in StructureFormat::ALL {
            let expected = if *f == StructureFormat::AseTraj {
                Encoding::Binary
            } else {
                Encoding::Text
            };
            assert_eq!(f.encoding(), expected, "{f:?}");
        }
        assert_eq!(TrajectoryFormat::Xtc.encoding(), Encoding::Binary);
        assert_eq!(TrajectoryFormat::Dcd.encoding(), Encoding::Binary);
        assert_eq!(TrajectoryFormat::NetCdf.encoding(), Encoding::Binary);
        assert_eq!(TrajectoryFormat::LammpsDump.encoding(), Encoding::Text);
        assert_eq!(Encoding::Text.as_str(), "text");
        assert_eq!(Encoding::Binary.as_str(), "binary");
    }

    #[test]
    fn every_extension_round_trips_to_its_format() {
        let mut seen = HashSet::new();
        for f in StructureFormat::ALL {
            assert!(!f.extensions().is_empty(), "{f:?}");
            for ext in f.extensions() {
                assert!(seen.insert(*ext), "duplicate structure extension {ext}");
                assert_eq!(StructureFormat::from_extension(ext), Some(*f));
            }
        }
        let mut seen = HashSet::new();
        for f in TrajectoryFormat::ALL {
            for ext in f.extensions() {
                assert!(seen.insert(*ext), "duplicate trajectory extension {ext}");
                assert_eq!(TrajectoryFormat::from_extension(ext), Some(*f));
            }
        }
    }

    #[test]
    fn from_extension_normalizes_case_and_dot() {
        assert_eq!(
            StructureFormat::from_extension("PDB"),
            Some(StructureFormat::Pdb)
        );
        assert_eq!(
            StructureFormat::from_extension(".SDF"),
            Some(StructureFormat::Mol)
        );
        assert_eq!(
            StructureFormat::from_extension("cif"),
            Some(StructureFormat::Cif)
        );
        assert_eq!(StructureFormat::from_extension(".xtc"), None);
        assert_eq!(StructureFormat::from_extension(""), None);
        assert_eq!(
            TrajectoryFormat::from_extension("NC"),
            Some(TrajectoryFormat::NetCdf)
        );
        assert_eq!(
            TrajectoryFormat::from_extension(".dump"),
            Some(TrajectoryFormat::LammpsDump)
        );
        assert_eq!(TrajectoryFormat::from_extension(".pdb"), None);
    }

    /// Each table entry dispatches to the same parser the bindings used to call
    /// directly: compare against the per-module entry point on a fixture.
    #[test]
    fn structure_dispatch_matches_the_module_parsers() {
        use crate::*;
        let cases: Vec<(StructureFormat, &str, Result<ParsedStructure, String>)> = vec![
            (
                StructureFormat::Pdb,
                fixture!("1crn.pdb"),
                parser::parse(fixture!("1crn.pdb")),
            ),
            (
                StructureFormat::Gro,
                fixture!("water.gro"),
                gro::parse(fixture!("water.gro")),
            ),
            (
                StructureFormat::Xyz,
                fixture!("si_diamond.xyz"),
                xyz::parse(fixture!("si_diamond.xyz")),
            ),
            (
                StructureFormat::Xsf,
                fixture!("si_diamond.xsf"),
                xsf::parse(fixture!("si_diamond.xsf")),
            ),
            (
                StructureFormat::Cml,
                fixture!("ethanol.cml"),
                cml::parse(fixture!("ethanol.cml")),
            ),
            (
                StructureFormat::Vasp,
                fixture!("POSCAR_si_diamond"),
                vasp::parse(fixture!("POSCAR_si_diamond")),
            ),
            (
                StructureFormat::Molden,
                fixture!("water.molden"),
                molden::parse(fixture!("water.molden")),
            ),
            (
                StructureFormat::C3xml,
                fixture!("benzene_chem3d.c3xml"),
                c3xml::parse(fixture!("benzene_chem3d.c3xml")),
            ),
            (
                StructureFormat::Odydata,
                fixture!("ethanol.xodydata"),
                odydata::parse(fixture!("ethanol.xodydata")),
            ),
            (
                StructureFormat::Magres,
                fixture!("si_nmr.magres"),
                magres::parse(fixture!("si_nmr.magres")),
            ),
            (
                StructureFormat::Gamess,
                fixture!("water_opt.gamess"),
                gamess::parse(fixture!("water_opt.gamess")),
            ),
            (
                StructureFormat::Phonon,
                fixture!("si_gamma.phonon"),
                phonon::parse(fixture!("si_gamma.phonon")),
            ),
            (
                StructureFormat::Mol,
                fixture!("methane.mol"),
                mol::parse(fixture!("methane.mol")),
            ),
            (
                StructureFormat::Mol2,
                fixture!("methanol.mol2"),
                mol2::parse(fixture!("methanol.mol2")),
            ),
            (
                StructureFormat::Cif,
                fixture!("nacl.cif"),
                cif::parse(fixture!("nacl.cif")),
            ),
            (
                StructureFormat::Mmcif,
                fixture!("1ala.mmcif"),
                mmcif::parse(fixture!("1ala.mmcif")),
            ),
            (
                StructureFormat::LammpsData,
                fixture!("water.lammps"),
                lammps_data::parse(fixture!("water.lammps")),
            ),
            (
                StructureFormat::LammpsDump,
                fixture!("water.lammpstrj"),
                lammpstrj::parse_lammpstrj_structure(fixture!("water.lammpstrj")),
            ),
            // No prmtop fixture ships; an empty file exercises the dispatch arm
            // and must fail exactly like the direct call.
            (StructureFormat::Prmtop, "", amber::parse_prmtop("")),
        ];
        let covered: HashSet<_> = cases.iter().map(|(f, _, _)| *f).collect();
        for f in StructureFormat::ALL {
            assert!(
                covered.contains(f) || *f == StructureFormat::AseTraj,
                "{f:?} has no dispatch test case"
            );
        }
        for (format, text, direct) in cases {
            assert_same_in_parts(text, |source| format.parse(FormatInput::Text(source)));
            let via_registry = parse_structure(format, text);
            match (via_registry, direct) {
                (Ok(a), Ok(b)) => {
                    assert_eq!(a.n_atoms, b.n_atoms, "{format:?}");
                    assert_eq!(a.positions, b.positions, "{format:?}");
                    assert_eq!(a.bonds, b.bonds, "{format:?}");
                    assert!(a.n_atoms > 0, "{format:?}");
                }
                (Err(a), Err(b)) => assert_eq!(a, b, "{format:?}"),
                (a, b) => panic!(
                    "{format:?}: registry {:?} vs direct {:?}",
                    a.is_ok(),
                    b.is_ok()
                ),
            }
        }
    }

    #[test]
    fn ase_traj_accepts_bytes_or_text() {
        let bytes: &[u8] = fixture_bytes!("water.traj");
        let s = parse_structure(StructureFormat::AseTraj, bytes).unwrap();
        assert_eq!(s.n_atoms, crate::traj::parse_traj(bytes).unwrap().n_atoms);
        // Text input reaches a binary parser as its UTF-8 bytes.
        assert_eq!(
            parse_structure(StructureFormat::AseTraj, "not a traj")
                .err()
                .unwrap(),
            crate::traj::parse_traj(b"not a traj").err().unwrap()
        );
    }

    #[test]
    fn text_formats_decode_bytes_like_a_browser() {
        let gro = fixture!("water.gro");
        let from_bytes = parse_structure(StructureFormat::Gro, gro.as_bytes()).unwrap();
        assert_eq!(from_bytes.n_atoms, crate::gro::parse(gro).unwrap().n_atoms);

        // A byte-order mark, and a comment with an `Å` in Latin-1.
        let xyz = b"\xEF\xBB\xBF2\ncell 10 \xC5\nC 0 0 0\nO 0 0 1.2\n";
        let parsed = parse_structure(StructureFormat::Xyz, &xyz[..]).unwrap();
        assert_eq!(parsed.positions, [0.0, 0.0, 0.0, 0.0, 0.0, 1.2]);
    }

    #[test]
    fn cif_auto_detects_mmcif() {
        let mm = fixture!("1ala.mmcif");
        let small = fixture!("nacl.cif");
        assert_eq!(
            parse_cif_auto(mm).unwrap().n_atoms,
            crate::mmcif::parse(mm).unwrap().n_atoms
        );
        assert_eq!(
            parse_cif_auto(small).unwrap().n_atoms,
            crate::cif::parse(small).unwrap().n_atoms
        );
        // `.cif` routes through the detector, so an mmCIF body under the
        // small-molecule extension still gets the macromolecular parser.
        assert_eq!(
            parse_structure(StructureFormat::Cif, mm).unwrap().n_atoms,
            crate::mmcif::parse(mm).unwrap().n_atoms
        );
    }

    #[test]
    fn trajectory_dispatch_matches_the_module_parsers() {
        let xtc: &[u8] = fixture_bytes!("1crn_vibration.xtc");
        let dcd: &[u8] = fixture_bytes!("water.dcd");
        let nc: &[u8] = fixture_bytes!("water.nc");
        let dump = fixture!("water.lammpstrj");
        let cases = [
            (
                parse_trajectory(TrajectoryFormat::Xtc, xtc),
                crate::xtc::parse_xtc(xtc),
            ),
            (
                parse_trajectory(TrajectoryFormat::Dcd, dcd),
                crate::dcd::parse_dcd(dcd),
            ),
            (
                parse_trajectory(TrajectoryFormat::NetCdf, nc),
                crate::netcdf::parse_netcdf(nc),
            ),
            (
                parse_trajectory(TrajectoryFormat::LammpsDump, dump),
                crate::lammpstrj::parse_lammpstrj(dump),
            ),
        ];
        for (via_registry, direct) in cases {
            let (a, b) = (via_registry.unwrap(), direct.unwrap());
            assert!(a.n_frames > 0);
            assert_eq!(a.n_atoms, b.n_atoms);
            assert_eq!(a.n_frames, b.n_frames);
            assert_eq!(a.frame_positions_flat, b.frame_positions_flat);
        }
    }

    #[test]
    fn registry_json_lists_every_format() {
        let json = registry_json();
        assert!(json.starts_with(
            r#"{"structure":[{"binding":"parse_pdb","encoding":"text","extensions":[".pdb"]}"#
        ));
        assert!(
            json.contains(r#"{"binding":"parse_traj","encoding":"binary","extensions":[".traj"]}"#)
        );
        assert!(json.contains(
            r#"{"wasm":"parse_lammpstrj_file","python":"parse_lammpstrj","encoding":"text","extensions":[".lammpstrj",".dump",".trj"]}"#
        ));
        assert!(json.ends_with("]}"));
        for f in StructureFormat::ALL {
            assert!(json.contains(&format!("\"{}\"", f.binding_name())), "{f:?}");
        }
        assert_eq!(
            json.matches("\"binding\":").count(),
            StructureFormat::ALL.len()
        );
        assert_eq!(
            json.matches("\"wasm\":").count(),
            TrajectoryFormat::ALL.len()
        );
    }

    #[test]
    fn lammps_prefix_extension_follows_the_shared_case_table() {
        let table: serde_json::Value =
            serde_json::from_str(fixture!("lammps_prefix_names.json")).unwrap();
        let cases = table["cases"].as_array().unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            assert_eq!(
                lammps_prefix_extension(name),
                case["ext"].as_str(),
                "{name}"
            );
        }
    }

    #[test]
    fn lammps_prefix_extension_names_a_registered_format() {
        // Each extension the rule returns is a format the registry parses, so
        // a prefix name always dispatches somewhere.
        for name in ["data.peptide", "dump.melt"] {
            let ext = lammps_prefix_extension(name).unwrap();
            assert!(StructureFormat::from_extension(ext).is_some(), "{ext}");
        }
        assert_eq!(
            StructureFormat::from_extension(".data"),
            Some(StructureFormat::LammpsData)
        );
        assert_eq!(
            TrajectoryFormat::from_extension(".dump"),
            Some(TrajectoryFormat::LammpsDump)
        );
    }
}
