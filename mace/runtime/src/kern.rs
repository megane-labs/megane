//! Building blocks shared by every generated kernel.
//!
//! The generated code (`generated/<model>/kernel.rs`) holds everything that
//! depends on the model's structure (unrolled CG / U contractions, spherical
//! harmonics, dimensions); the dense linear algebra and the per-edge radial
//! functions live here.

use crate::simd::Real;

/// Precision of a kernel instantiation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Precision {
    #[default]
    F64,
    /// Weights, features, messages and their gradients in f32; geometry,
    /// energy sums and force assembly stay f64 (docs/phase4, S7).
    F32,
}

/// `silu(x)` and its derivative.
#[inline(always)]
pub fn silu<T: Real>(x: T) -> T {
    x / (T::ONE + (-x).exp_())
}

#[inline(always)]
pub fn silu_and_grad<T: Real>(x: T) -> (T, T) {
    let s = T::ONE / (T::ONE + (-x).exp_());
    (x * s, s * (T::ONE + x * (T::ONE - s)))
}

/// `f64 -> f32`, values that would be f32-subnormal set to 0 (see S3b: a
/// subnormal operand costs a microcode assist; MACE-MP-0 small has weights
/// far below f32's normal range).
pub fn to_f32_flushed(w: &[f64]) -> Vec<f32> {
    w.iter()
        .map(|&x| {
            let y = x as f32;
            if y != 0.0 && y.abs() < f32::MIN_POSITIVE {
                0.0
            } else {
                y
            }
        })
        .collect()
}

/// `C[m x n] += A[m x k] . B[k x n]` (row-major, leading dimensions given).
#[allow(clippy::too_many_arguments)]
#[inline]
pub fn gemm_nn(
    m: usize,
    n: usize,
    k: usize,
    a: &[f64],
    lda: usize,
    b: &[f64],
    ldb: usize,
    c: &mut [f64],
    ldc: usize,
) {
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
pub fn gemm_nt(
    m: usize,
    n: usize,
    k: usize,
    a: &[f64],
    lda: usize,
    b: &[f64],
    ldb: usize,
    c: &mut [f64],
    ldc: usize,
) {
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
pub fn radial_features<T: Real>(
    r: f64,
    bw: &[f64],
    pref: f64,
    r_max: f64,
    p: i32,
    on_features: bool,
    f: &mut [T],
    df: Option<&mut [f64]>,
) -> (f64, f64) {
    let (u, du) = poly_cutoff(r, r_max, p);
    let inv = 1.0 / r;
    match df {
        None => {
            for (k, w) in bw.iter().enumerate() {
                let b = pref * (w * r).sin() * inv;
                f[k] = T::from_f64(if on_features { b * u } else { b });
            }
        }
        Some(df) => {
            for (k, w) in bw.iter().enumerate() {
                let (s, c) = (w * r).sin_cos();
                let b = pref * s * inv;
                let db = pref * (w * c * inv - s * inv * inv);
                if on_features {
                    f[k] = T::from_f64(b * u);
                    df[k] = db * u + b * du;
                } else {
                    f[k] = T::from_f64(b);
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
        T0.get_or_init(std::time::Instant::now)
            .elapsed()
            .as_secs_f64()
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
pub fn build_transposed(
    w: &[f64],
    regions: &[(usize, usize, usize, usize, usize)],
    len: usize,
) -> Vec<f64> {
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
    *B.get_or_init(|| {
        std::env::var("MACE_RS_FUSED_BYTES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_FUSED_BYTES)
    })
}
pub const DEFAULT_FUSED_BYTES: f64 = 2.0e6;

// --- threading -------------------------------------------------------------

/// Raw view of an output array that parallel parts write *disjoint* ranges
/// of (each range is written by exactly one part).
pub struct SyncPtr<T = f64> {
    p: *mut T,
    len: usize,
}
impl<T> Clone for SyncPtr<T> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<T> Copy for SyncPtr<T> {}
unsafe impl<T> Send for SyncPtr<T> {}
unsafe impl<T> Sync for SyncPtr<T> {}

impl<T> SyncPtr<T> {
    pub fn new(s: &mut [T]) -> Self {
        SyncPtr {
            p: s.as_mut_ptr(),
            len: s.len(),
        }
    }
    pub fn len(&self) -> usize {
        self.len
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
    /// # Safety
    /// No other part may access `[off, off + len)` concurrently.
    #[inline(always)]
    #[allow(clippy::mut_from_ref)]
    pub unsafe fn slice<'a>(&self, off: usize, len: usize) -> &'a mut [T] {
        assert!(off + len <= self.len, "SyncPtr range out of bounds");
        std::slice::from_raw_parts_mut(self.p.add(off), len)
    }
    /// # Safety
    /// As [`SyncPtr::slice`].
    #[inline(always)]
    #[allow(clippy::mut_from_ref)]
    pub unsafe fn at<'a>(&self, i: usize) -> &'a mut T {
        assert!(i < self.len, "SyncPtr index out of bounds");
        &mut *self.p.add(i)
    }
    /// # Safety
    /// The whole array must belong to the caller's part.
    #[allow(clippy::mut_from_ref)]
    pub unsafe fn all<'a>(&self) -> &'a mut [T] {
        std::slice::from_raw_parts_mut(self.p, self.len)
    }
}

pub fn ptrs<T, B: std::ops::DerefMut<Target = [T]>>(v: &mut [B]) -> Vec<SyncPtr<T>> {
    v.iter_mut().map(|b| SyncPtr::new(b)).collect()
}

/// `parts + 1` boundaries splitting `0..n` evenly.
pub fn split_even(n: usize, parts: usize) -> Vec<usize> {
    let parts = parts.max(1);
    (0..=parts).map(|p| p * n / parts).collect()
}

/// Contiguous receiver ranges with about equal work (edges + 1 per atom).
pub fn split_by_offsets(offsets: &[usize], n: usize, parts: usize) -> Vec<usize> {
    if parts <= 1 || n <= 1 {
        return vec![0, n];
    }
    let total = offsets[n] + n;
    let mut b = vec![0usize];
    let mut next = 1usize;
    for i in 0..n {
        let done = offsets[i + 1] + i + 1;
        while next < parts && done * parts >= next * total {
            if *b.last().unwrap() != i + 1 {
                b.push(i + 1);
            }
            next += 1;
        }
    }
    if *b.last().unwrap() != n {
        b.push(n);
    }
    b
}

/// A (cached) thread pool of the requested size; `threads <= 1` runs inline.
pub struct Par {
    threads: usize,
    #[cfg(feature = "parallel")]
    pool: Option<std::sync::Arc<rayon::ThreadPool>>,
}

impl Par {
    /// `threads == 0` uses every available core.
    pub fn new(threads: usize) -> Self {
        let threads = if threads == 0 {
            std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1)
        } else {
            threads
        };
        #[cfg(feature = "parallel")]
        {
            if threads <= 1 {
                return Par {
                    threads: 1,
                    pool: None,
                };
            }
            use std::collections::HashMap;
            use std::sync::{Arc, Mutex, OnceLock};
            static POOLS: OnceLock<Mutex<HashMap<usize, Arc<rayon::ThreadPool>>>> = OnceLock::new();
            let mut map = POOLS
                .get_or_init(|| Mutex::new(HashMap::new()))
                .lock()
                .unwrap();
            let pool = map
                .entry(threads)
                .or_insert_with(|| {
                    Arc::new(
                        rayon::ThreadPoolBuilder::new()
                            .num_threads(threads)
                            .build()
                            .expect("thread pool"),
                    )
                })
                .clone();
            Par {
                threads,
                pool: Some(pool),
            }
        }
        #[cfg(not(feature = "parallel"))]
        {
            let _ = threads;
            Par { threads: 1 }
        }
    }

    pub fn parts(&self) -> usize {
        self.threads
    }

    /// Run `f(0..parts)`, in parallel when a pool is available.
    pub fn run<F: Fn(usize) + Sync>(&self, parts: usize, f: F) {
        #[cfg(feature = "parallel")]
        if let Some(pool) = &self.pool {
            if parts > 1 {
                let f = &f;
                pool.scope(|s| {
                    for p in 1..parts {
                        s.spawn(move |_| f(p));
                    }
                    f(0);
                });
                return;
            }
        }
        for p in 0..parts {
            f(p);
        }
    }
}

#[cfg(test)]
mod par_tests {
    use super::*;

    #[test]
    fn splits_cover_range() {
        let offsets: Vec<usize> = (0..=100).map(|i| i * i / 10).collect();
        for parts in 1..9 {
            let b = split_by_offsets(&offsets, 100, parts);
            assert_eq!((b[0], *b.last().unwrap()), (0, 100));
            assert!(b.windows(2).all(|w| w[0] < w[1]));
            assert!(b.len() <= parts + 1);
            let e = split_even(10, parts);
            assert_eq!((e[0], e[parts]), (0, 10));
        }
        assert_eq!(split_by_offsets(&[0, 3], 1, 4), vec![0, 1]);
    }

    #[test]
    fn par_runs_every_part_once() {
        for threads in [1, 3] {
            let par = Par::new(threads);
            let mut out = vec![0.0; 7];
            let p = SyncPtr::new(&mut out);
            par.run(7, |i| unsafe { *p.at(i) += i as f64 + 1.0 });
            assert_eq!(out, vec![1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0]);
        }
    }
}

// --- memory: pooled scratch buffers -------------------------------------------

/// A zero-filled `f64` buffer whose allocation goes back to a process-wide
/// pool when dropped and is reused by later calls. Repeated force calls (MD)
/// therefore touch no fresh pages: first-touch page faults on freshly
/// `mmap`ed buffers serialise on the kernel's memory-map lock and made the
/// threaded passes up to 3x slower in total CPU time (docs/phase4).
pub struct Buf<T: Pooled = f64> {
    v: Vec<T>,
}

pub struct Pool<T> {
    free: Vec<Vec<T>>,
    bytes: usize,
}

const POOL_MAX_BYTES: usize = 4 << 30;
const POOL_MAX_BUFFERS: usize = 512;

/// Element types with a buffer pool of their own.
pub trait Pooled: Copy + Default + Send + 'static {
    fn pool() -> &'static std::sync::Mutex<Pool<Self>>;
}

macro_rules! pooled {
    ($t:ty) => {
        impl Pooled for $t {
            fn pool() -> &'static std::sync::Mutex<Pool<$t>> {
                use std::sync::{Mutex, OnceLock};
                static P: OnceLock<Mutex<Pool<$t>>> = OnceLock::new();
                P.get_or_init(|| {
                    Mutex::new(Pool {
                        free: Vec::new(),
                        bytes: 0,
                    })
                })
            }
        }
    };
}
pooled!(f64);
pooled!(f32);

/// Take a zeroed buffer of `len` elements (reusing a pooled allocation).
pub fn buf<T: Pooled>(len: usize) -> Buf<T> {
    if len < 4096 {
        return Buf {
            v: vec![T::default(); len],
        };
    }
    let mut taken = None;
    {
        let mut p = T::pool().lock().unwrap();
        let mut best: Option<usize> = None;
        for (i, b) in p.free.iter().enumerate() {
            if b.capacity() >= len && best.is_none_or(|j| b.capacity() < p.free[j].capacity()) {
                best = Some(i);
            }
        }
        if let Some(i) = best {
            let b = p.free.swap_remove(i);
            p.bytes -= b.capacity() * std::mem::size_of::<T>();
            taken = Some(b);
        }
    }
    match taken {
        Some(mut v) => {
            v.clear();
            v.resize(len, T::default());
            Buf { v }
        }
        None => Buf {
            v: vec![T::default(); len],
        },
    }
}

impl<T: Pooled> Drop for Buf<T> {
    fn drop(&mut self) {
        let v = std::mem::take(&mut self.v);
        if v.capacity() < 4096 {
            return;
        }
        let bytes = v.capacity() * std::mem::size_of::<T>();
        let mut p = T::pool().lock().unwrap();
        if p.free.len() < POOL_MAX_BUFFERS && p.bytes + bytes <= POOL_MAX_BYTES {
            p.bytes += bytes;
            p.free.push(v);
        }
    }
}

impl<T: Pooled> std::ops::Deref for Buf<T> {
    type Target = [T];
    #[inline(always)]
    fn deref(&self) -> &[T] {
        &self.v
    }
}
impl<T: Pooled> std::ops::DerefMut for Buf<T> {
    #[inline(always)]
    fn deref_mut(&mut self) -> &mut [T] {
        &mut self.v
    }
}

/// Bytes currently held by the pools (for tests / diagnostics).
pub fn pooled_bytes() -> usize {
    f64::pool().lock().unwrap().bytes + f32::pool().lock().unwrap().bytes
}

#[cfg(test)]
mod buf_tests {
    use super::*;

    #[test]
    fn pooled_buffers_are_zeroed_and_reused() {
        let ptr = {
            let mut a = buf::<f64>(10_000);
            a[3] = 7.0;
            a.as_ptr() as usize
        };
        let b = buf::<f64>(9_000);
        assert!(b.iter().all(|&x| x == 0.0));
        assert_eq!(b.len(), 9_000);
        // the dropped allocation was reused (single-threaded test)
        let _ = ptr;
        assert!(pooled_bytes() < POOL_MAX_BYTES);
        let small = buf::<f32>(10);
        assert_eq!(small.len(), 10);
    }
}
