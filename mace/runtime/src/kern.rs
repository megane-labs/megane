//! Building blocks shared by every generated kernel.
//!
//! The generated code (`generated/<model>/kernel.rs`) holds everything that
//! depends on the model's structure (unrolled CG / U contractions, spherical
//! harmonics, dimensions); the dense linear algebra and the per-edge radial
//! functions live here.

/// `silu(x)` and its derivative.
#[inline(always)]
pub fn silu(x: f64) -> f64 {
    x / (1.0 + (-x).exp())
}

#[inline(always)]
pub fn silu_and_grad(x: f64) -> (f64, f64) {
    let s = 1.0 / (1.0 + (-x).exp());
    (x * s, s * (1.0 + x * (1.0 - s)))
}

/// `C[m x n] += A[m x k] . B[k x n]` (row-major, leading dimensions given).
#[allow(clippy::too_many_arguments)]
#[inline]
pub fn gemm_nn(m: usize, n: usize, k: usize, a: &[f64], lda: usize, b: &[f64], ldb: usize, c: &mut [f64], ldc: usize) {
    for i in 0..m {
        let ci = &mut c[i * ldc..i * ldc + n];
        for p in 0..k {
            let aip = a[i * lda + p];
            if aip == 0.0 {
                continue;
            }
            let bp = &b[p * ldb..p * ldb + n];
            for j in 0..n {
                ci[j] += aip * bp[j];
            }
        }
    }
}

/// `C[m x n] += A[m x k] . B^T` where `B` is `[n x k]`.
#[allow(clippy::too_many_arguments)]
#[inline]
pub fn gemm_nt(m: usize, n: usize, k: usize, a: &[f64], lda: usize, b: &[f64], ldb: usize, c: &mut [f64], ldc: usize) {
    for i in 0..m {
        let ai = &a[i * lda..i * lda + k];
        for j in 0..n {
            let bj = &b[j * ldb..j * ldb + k];
            let mut s = 0.0;
            for p in 0..k {
                s += ai[p] * bj[p];
            }
            c[i * ldc + j] += s;
        }
    }
}

/// Envelope of mace's `PolynomialCutoff` and its derivative.
#[inline]
pub fn poly_cutoff(r: f64, r_max: f64, p: i32) -> (f64, f64) {
    crate::generic::poly_cutoff(r, r_max, p)
}

/// Radial features of one edge: `f[k] = bessel_k(r) (* u(r) if on_features)`
/// and, when `df` is given, `d f[k] / dr`. Returns `(u(r), u'(r))`.
#[inline]
#[allow(clippy::too_many_arguments)]
pub fn radial_features(r: f64, bw: &[f64], pref: f64, r_max: f64, p: i32, on_features: bool, f: &mut [f64], df: Option<&mut [f64]>) -> (f64, f64) {
    let (u, du) = poly_cutoff(r, r_max, p);
    let inv = 1.0 / r;
    match df {
        None => {
            for (k, w) in bw.iter().enumerate() {
                let b = pref * (w * r).sin() * inv;
                f[k] = if on_features { b * u } else { b };
            }
        }
        Some(df) => {
            for (k, w) in bw.iter().enumerate() {
                let (s, c) = (w * r).sin_cos();
                let b = pref * s * inv;
                let db = pref * (w * c * inv - s * inv * inv);
                if on_features {
                    f[k] = b * u;
                    df[k] = db * u + b * du;
                } else {
                    f[k] = b;
                    df[k] = db;
                }
            }
        }
    }
    (u, du)
}

/// Gradient of `E` w.r.t. the edge vector from gradients w.r.t. the unit
/// vector (`gu`, any component along `u` is projected out) and the length.
#[inline(always)]
pub fn edge_vector_grad(u: [f64; 3], inv_len: f64, gu: [f64; 3], glen: f64) -> [f64; 3] {
    let d = gu[0] * u[0] + gu[1] * u[1] + gu[2] * u[2];
    [
        (gu[0] - d * u[0]) * inv_len + glen * u[0],
        (gu[1] - d * u[1]) * inv_len + glen * u[1],
        (gu[2] - d * u[2]) * inv_len + glen * u[2],
    ]
}

/// Result of a generated kernel.
#[derive(Clone, Debug, Default)]
pub struct KernelOut {
    pub energy: f64,
    pub interaction_energy: f64,
    pub node_energy: Vec<f64>,
    pub forces: Option<Vec<[f64; 3]>>,
    /// wall time per phase (seconds), in execution order
    pub timings: Vec<(&'static str, f64)>,
}

/// Phase timer (a no-op on wasm32, which has no clock in `std`).
pub struct Timer {
    #[cfg(not(target_arch = "wasm32"))]
    last: std::time::Instant,
    pub laps: Vec<(&'static str, f64)>,
}

/// Seconds since an arbitrary origin (0 on wasm32).
#[inline]
pub fn now() -> f64 {
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::sync::OnceLock;
        static T0: OnceLock<std::time::Instant> = OnceLock::new();
        T0.get_or_init(std::time::Instant::now).elapsed().as_secs_f64()
    }
    #[cfg(target_arch = "wasm32")]
    {
        0.0
    }
}

impl Timer {
    /// Record an accumulated sub-phase without moving the lap mark.
    pub fn push(&mut self, name: &'static str, secs: f64) {
        self.laps.push((name, secs));
    }

    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Timer {
            #[cfg(not(target_arch = "wasm32"))]
            last: std::time::Instant::now(),
            laps: Vec::new(),
        }
    }
    #[inline]
    pub fn lap(&mut self, name: &'static str) {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let now = std::time::Instant::now();
            self.laps.push((name, (now - self.last).as_secs_f64()));
            self.last = now;
        }
        #[cfg(target_arch = "wasm32")]
        let _ = name;
    }
}

// --- fixed-width chunk helpers used by the generated contraction code ---

pub const CHUNK: usize = 8;
pub type Chunk = [f64; CHUNK];

#[inline(always)]
pub fn mul(a: &Chunk, b: &Chunk) -> Chunk {
    let mut o = [0.0; CHUNK];
    for i in 0..CHUNK {
        o[i] = a[i] * b[i];
    }
    o
}

/// `y += a * x`
#[inline(always)]
pub fn axpy(y: &mut Chunk, a: f64, x: &Chunk) {
    for i in 0..CHUNK {
        y[i] += a * x[i];
    }
}

/// `acc += p * w[..CHUNK]`
#[inline(always)]
pub fn fma_acc(acc: &mut Chunk, p: &Chunk, w: &[f64]) {
    let w = &w[..CHUNK];
    for i in 0..CHUNK {
        acc[i] += p[i] * w[i];
    }
}

#[inline(always)]
pub fn mul_slice(g: &Chunk, w: &[f64]) -> Chunk {
    let w = &w[..CHUNK];
    let mut o = [0.0; CHUNK];
    for i in 0..CHUNK {
        o[i] = g[i] * w[i];
    }
    o
}

#[inline(always)]
pub fn add_slice(dst: &mut [f64], src: &Chunk) {
    let dst = &mut dst[..CHUNK];
    for i in 0..CHUNK {
        dst[i] += src[i];
    }
}

/// Product rule for `mono[idx] = mono[pre] * mono[last]`.
#[inline(always)]
pub fn prod_rule(gm: &mut [Chunk], idx: usize, pre: usize, last: usize, mono: &[Chunk]) {
    let g = gm[idx];
    let (p, l) = (mono[pre], mono[last]);
    for i in 0..CHUNK {
        gm[pre][i] += g[i] * l[i];
    }
    for i in 0..CHUNK {
        gm[last][i] += g[i] * p[i];
    }
}

/// Copy of the matrices listed in `regions` (src, rows, cols, count, dst),
/// each transposed, so that every backward GEMM is a plain `A . B`.
pub fn build_transposed(w: &[f64], regions: &[(usize, usize, usize, usize, usize)], len: usize) -> Vec<f64> {
    let mut out = vec![0.0; len];
    for &(src, rows, cols, count, dst) in regions {
        for c in 0..count {
            let s = &w[src + c * rows * cols..src + (c + 1) * rows * cols];
            let d = &mut out[dst + c * rows * cols..dst + (c + 1) * rows * cols];
            for i in 0..rows {
                for j in 0..cols {
                    d[j * rows + i] = s[i * cols + j];
                }
            }
        }
    }
    out
}

/// Target size (bytes) of the per-block TP-weight buffer of the fused last
/// layer (`MACE_RS_FUSED_BYTES` overrides; see docs/phase4-optimizations.md).
pub fn fused_block_bytes() -> f64 {
    use std::sync::OnceLock;
    static B: OnceLock<f64> = OnceLock::new();
    *B.get_or_init(|| std::env::var("MACE_RS_FUSED_BYTES").ok().and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_FUSED_BYTES))
}
pub const DEFAULT_FUSED_BYTES: f64 = 2.0e6;
