//! Descriptor types emitted by the code generator.
//!
//! A generated model module defines one `static MODEL: ModelDesc` (shapes,
//! path tables, offsets) and a weight blob of little-endian `f64`. Every
//! `*_off` field is an offset (in `f64` elements) into that blob.

/// One irreps block `mul x (l, p)`; features are stored `[mul][2l+1]`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Irrep {
    pub mul: usize,
    pub l: usize,
    pub p: i8,
}

impl Irrep {
    pub const fn d(&self) -> usize {
        2 * self.l + 1
    }
    pub const fn dim(&self) -> usize {
        self.mul * self.d()
    }
}

pub fn irreps_dim(irreps: &[Irrep]) -> usize {
    irreps.iter().map(|i| i.dim()).sum()
}

pub fn irreps_offsets(irreps: &[Irrep]) -> Vec<usize> {
    let mut off = 0;
    irreps
        .iter()
        .map(|i| {
            let o = off;
            off += i.dim();
            o
        })
        .collect()
}

/// Input block `a` -> output block `b` through `W[mul_a][mul_b]`
/// (`[n_elem][mul_a][mul_b]` when the map is per element).
#[derive(Clone, Copy, Debug)]
pub struct LinPath {
    pub a: usize,
    pub b: usize,
    pub w_off: usize,
}

#[derive(Debug)]
pub struct BlockLinear {
    pub irreps_in: &'static [Irrep],
    pub irreps_out: &'static [Irrep],
    pub paths: &'static [LinPath],
    pub per_element: bool,
}

/// `out[u][k] = w[w_off + u] * sum_ij cg[i][j][k] x1[u][i] x2[j]`.
#[derive(Clone, Copy, Debug)]
pub struct TpPath {
    pub i1: usize,
    pub i2: usize,
    pub io: usize,
    pub cg_off: usize,
    pub w_off: usize,
}

#[derive(Debug)]
pub struct ConvTp {
    pub irreps_in1: &'static [Irrep],
    pub irreps_in2: &'static [Irrep],
    pub irreps_out: &'static [Irrep],
    pub paths: &'static [TpPath],
    pub weight_numel: usize,
}

/// `x -> s*act(x W0) -> ... -> x W_last`; `w_off[i]` is `[dims[i]][dims[i+1]]`.
#[derive(Debug)]
pub struct Mlp {
    pub dims: &'static [usize],
    pub w_off: &'static [usize],
    pub act_scale: f64,
}

/// One output irrep `L` of the symmetric contraction.
/// `u_off[nu-1]`: `[2L+1][n_ell^nu][n_params[nu-1]]`,
/// `w_off[nu-1]`: `[n_elem][n_params[nu-1]][K]`.
#[derive(Debug)]
pub struct Contraction {
    pub l: usize,
    pub correlation: usize,
    pub n_params: &'static [usize],
    pub u_off: &'static [usize],
    pub w_off: &'static [usize],
}

#[derive(Debug)]
pub struct Layer {
    pub residual: bool,
    pub irreps_in: &'static [Irrep],
    pub linear_up: BlockLinear,
    pub tp: ConvTp,
    pub radial: Mlp,
    pub linear: BlockLinear,
    pub avg_num_neighbors: f64,
    pub skip: BlockLinear,
    pub target_irreps: &'static [Irrep],
    pub n_ell: usize,
    pub contractions: &'static [Contraction],
    pub product_linear: BlockLinear,
    pub use_sc: bool,
    pub hidden_out: &'static [Irrep],
}

#[derive(Debug)]
pub struct Readout {
    pub linear1: BlockLinear,
    pub act_scale: f64,
    pub linear2: Option<BlockLinear>,
}

/// `Y[comp] += coef * x^a y^b z^c` of the normalised edge vector.
#[derive(Clone, Copy, Debug)]
pub struct ShTerm {
    pub comp: usize,
    pub coef: f64,
    pub pow: [u8; 3],
}

#[derive(Debug)]
pub struct ModelDesc {
    pub name: &'static str,
    pub scale_shift: bool,
    pub z_table: &'static [u32],
    pub e0_off: usize,
    pub r_max: f64,
    pub n_bessel: usize,
    pub bessel_off: usize,
    pub bessel_prefactor: f64,
    pub cutoff_p: i32,
    pub cutoff_on_features: bool,
    pub sh_lmax: usize,
    pub sh_terms: &'static [ShTerm],
    pub n_feat0: usize,
    pub embedding_off: usize,
    pub layers: &'static [Layer],
    pub readouts: &'static [Readout],
    pub scale: f64,
    pub shift: f64,
    /// Number of `f64` in the weight blob (checked at load).
    pub n_weights: usize,
    /// SHA-256 of the torch state dict the blob was extracted from.
    pub source_sha256: &'static str,
}

impl ModelDesc {
    pub fn n_elem(&self) -> usize {
        self.z_table.len()
    }
    pub fn n_sh(&self) -> usize {
        (self.sh_lmax + 1) * (self.sh_lmax + 1)
    }
    pub fn species_of(&self, z: u32) -> Option<usize> {
        self.z_table.iter().position(|&t| t == z)
    }
}

/// View an `include_bytes!` blob as `&[f64]`.
///
/// The generated code wraps the bytes in a 64-byte aligned static, so the
/// cast is sound; length and endianness are checked here.
pub fn weights_from_bytes(bytes: &'static [u8], n: usize) -> &'static [f64] {
    #[cfg(not(target_endian = "little"))]
    compile_error!("weight blobs are little-endian");
    assert_eq!(bytes.len(), n * 8, "weight blob has the wrong size");
    assert_eq!(bytes.as_ptr() as usize % 8, 0, "weight blob is not aligned");
    // SAFETY: length checked, alignment checked, every bit pattern is a valid f64.
    unsafe { std::slice::from_raw_parts(bytes.as_ptr() as *const f64, n) }
}

/// 64-byte aligned wrapper so `include_bytes!` data can be read as `f64`.
#[repr(C, align(64))]
pub struct Aligned<B: ?Sized> {
    pub bytes: B,
}
