//! Explicit SIMD (`std::arch`) with run-time dispatch, in f64 and f32.
//!
//! Every generated kernel is expanded once per (instruction set, precision):
//! `Scalar`, `Avx2`, `Avx512` for f64 and `ScalarF32`, `Avx2F32`, `Avx512F32`
//! for f32. The functions of each copy carry the matching
//! `#[target_feature]`; [`detect`] picks the best instruction set the CPU
//! supports (overridable with `MACE_RS_ISA=scalar|avx2|avx512`).
//!
//! `V` is one hardware vector of the element type `F`; `C` is a fixed chunk
//! of [`crate::kern::CHUNK`] = 8 lanes used by the symmetric contraction
//! (f64: one zmm or two ymm; f32: one ymm).

#![allow(clippy::missing_safety_doc)]

use crate::kern::CHUNK;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IsaKind {
    Scalar,
    Avx2,
    Avx512,
}

impl IsaKind {
    pub fn name(self) -> &'static str {
        match self {
            IsaKind::Scalar => "scalar",
            IsaKind::Avx2 => "avx2",
            IsaKind::Avx512 => "avx512",
        }
    }
}

/// Best instruction set available (cached), unless `MACE_RS_ISA` says otherwise.
pub fn detect() -> IsaKind {
    use std::sync::OnceLock;
    static ISA: OnceLock<IsaKind> = OnceLock::new();
    *ISA.get_or_init(|| {
        let best = best_available();
        match std::env::var("MACE_RS_ISA").ok().as_deref() {
            Some("scalar") => IsaKind::Scalar,
            Some("avx2") if best != IsaKind::Scalar => IsaKind::Avx2,
            Some("avx512") if best == IsaKind::Avx512 => IsaKind::Avx512,
            _ => best,
        }
    })
}

#[cfg(target_arch = "x86_64")]
fn best_available() -> IsaKind {
    if is_x86_feature_detected!("avx512f")
        && is_x86_feature_detected!("avx512dq")
        && is_x86_feature_detected!("fma")
    {
        IsaKind::Avx512
    } else if is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") {
        IsaKind::Avx2
    } else {
        IsaKind::Scalar
    }
}

#[cfg(not(target_arch = "x86_64"))]
fn best_available() -> IsaKind {
    IsaKind::Scalar
}

/// Element type of a kernel instantiation (f64 or f32).
pub trait Real:
    Copy
    + Default
    + PartialEq
    + PartialOrd
    + Send
    + Sync
    + 'static
    + std::fmt::Debug
    + std::ops::Add<Output = Self>
    + std::ops::Sub<Output = Self>
    + std::ops::Mul<Output = Self>
    + std::ops::Div<Output = Self>
    + std::ops::Neg<Output = Self>
    + std::ops::AddAssign
    + std::ops::SubAssign
    + std::ops::MulAssign
    + std::iter::Sum
{
    const ZERO: Self;
    const ONE: Self;
    fn from_f64(x: f64) -> Self;
    fn to_f64(self) -> f64;
    fn exp_(self) -> Self;
}

impl Real for f64 {
    const ZERO: f64 = 0.0;
    const ONE: f64 = 1.0;
    #[inline(always)]
    fn from_f64(x: f64) -> f64 {
        x
    }
    #[inline(always)]
    fn to_f64(self) -> f64 {
        self
    }
    #[inline(always)]
    fn exp_(self) -> f64 {
        self.exp()
    }
}

impl Real for f32 {
    const ZERO: f32 = 0.0;
    const ONE: f32 = 1.0;
    #[inline(always)]
    fn from_f64(x: f64) -> f32 {
        x as f32
    }
    #[inline(always)]
    fn to_f64(self) -> f64 {
        self as f64
    }
    #[inline(always)]
    fn exp_(self) -> f32 {
        self.exp()
    }
}

// exp(x) = 2^n e^r, n = round(x / ln 2), |r| <= ln2/2; e^r by its Taylor
// series (f64: degree 13, truncation < 5e-18; f32: degree 7, < 6e-9).
// Clamping keeps 2^n finite and normal (silu only needs e^x saturating).
#[cfg(target_arch = "x86_64")]
const EXP_LO: f64 = -708.0;
#[cfg(target_arch = "x86_64")]
const EXP_HI: f64 = 709.0;
#[cfg(target_arch = "x86_64")]
#[allow(clippy::excessive_precision)]
const LN2_HI: f64 = 6.931_471_803_691_238_164_90e-01;
#[cfg(target_arch = "x86_64")]
#[allow(clippy::excessive_precision)]
const LN2_LO: f64 = 1.908_214_929_270_587_700_02e-10;
#[cfg(target_arch = "x86_64")]
const EXP_POLY: [f64; 14] = [
    1.0 / 6_227_020_800.0,
    1.0 / 479_001_600.0,
    1.0 / 39_916_800.0,
    1.0 / 3_628_800.0,
    1.0 / 362_880.0,
    1.0 / 40_320.0,
    1.0 / 5_040.0,
    1.0 / 720.0,
    1.0 / 120.0,
    1.0 / 24.0,
    1.0 / 6.0,
    0.5,
    1.0,
    1.0,
];
#[cfg(target_arch = "x86_64")]
const EXP_LO_F: f32 = -87.0;
#[cfg(target_arch = "x86_64")]
const EXP_HI_F: f32 = 88.0;
#[cfg(target_arch = "x86_64")]
#[allow(clippy::excessive_precision)] // exactly representable: 355/512
const LN2_HI_F: f32 = 0.693_359_375;
#[cfg(target_arch = "x86_64")]
#[allow(clippy::excessive_precision)]
const LN2_LO_F: f32 = -2.121_944_4e-4;
#[cfg(target_arch = "x86_64")]
const EXP_POLY_F: [f32; 8] = [
    1.0 / 5040.0,
    1.0 / 720.0,
    1.0 / 120.0,
    1.0 / 24.0,
    1.0 / 6.0,
    0.5,
    1.0,
    1.0,
];

pub trait Isa: Copy + 'static {
    type F: Real;
    type V: Copy;
    type C: Copy;
    const W: usize;
    unsafe fn zero() -> Self::V;
    unsafe fn splat(x: Self::F) -> Self::V;
    unsafe fn load(p: *const Self::F) -> Self::V;
    unsafe fn store(p: *mut Self::F, v: Self::V);
    unsafe fn add(a: Self::V, b: Self::V) -> Self::V;
    unsafe fn mul(a: Self::V, b: Self::V) -> Self::V;
    /// `a * b + c`
    unsafe fn fma(a: Self::V, b: Self::V, c: Self::V) -> Self::V;
    unsafe fn hsum(v: Self::V) -> Self::F;
    /// `e^x`, ~1 ulp of `F` (libm on the scalar paths).
    unsafe fn exp(x: Self::V) -> Self::V;
    unsafe fn div(a: Self::V, b: Self::V) -> Self::V;

    unsafe fn czero() -> Self::C;
    unsafe fn cload(p: *const Self::F) -> Self::C;
    unsafe fn cstore(p: *mut Self::F, v: Self::C);
    unsafe fn cmul(a: Self::C, b: Self::C) -> Self::C;
    unsafe fn cadd(a: Self::C, b: Self::C) -> Self::C;
    /// `acc + a * x` with a scalar `a`
    unsafe fn caxpy(acc: Self::C, a: Self::F, x: Self::C) -> Self::C;
    /// `acc + p * q`
    unsafe fn cfma(acc: Self::C, p: Self::C, q: Self::C) -> Self::C;

    /// `C[m x n] += A[m x k] . B[k x n]`, row-major with leading dimensions.
    #[allow(clippy::too_many_arguments)]
    unsafe fn gemm(
        m: usize,
        n: usize,
        k: usize,
        a: *const Self::F,
        lda: usize,
        b: *const Self::F,
        ldb: usize,
        c: *mut Self::F,
        ldc: usize,
    );
}

/// `post = s * silu(pre)` elementwise.
#[inline(always)]
pub unsafe fn silu_scaled<I: Isa>(pre: &[I::F], post: &mut [I::F], s: I::F) {
    let n = pre.len().min(post.len());
    let (one, sv, m1) = (I::splat(I::F::ONE), I::splat(s), I::splat(-I::F::ONE));
    let mut i = 0;
    while i + I::W <= n {
        let x = I::load(pre.as_ptr().add(i));
        let e = I::exp(I::mul(x, m1));
        I::store(
            post.as_mut_ptr().add(i),
            I::mul(sv, I::div(x, I::add(one, e))),
        );
        i += I::W;
    }
    while i < n {
        post[i] = s * crate::kern::silu(pre[i]);
        i += 1;
    }
}

/// `gz = ga * s * silu'(pre)` elementwise.
#[inline(always)]
pub unsafe fn silu_grad_scaled<I: Isa>(pre: &[I::F], ga: &[I::F], gz: &mut [I::F], s: I::F) {
    let n = pre.len().min(ga.len()).min(gz.len());
    let (one, sv, m1) = (I::splat(I::F::ONE), I::splat(s), I::splat(-I::F::ONE));
    let mut i = 0;
    while i + I::W <= n {
        let x = I::load(pre.as_ptr().add(i));
        let sig = I::div(one, I::add(one, I::exp(I::mul(x, m1))));
        // s' = sig (1 + x (1 - sig))
        let d = I::mul(sig, I::fma(x, I::add(one, I::mul(sig, m1)), one));
        I::store(
            gz.as_mut_ptr().add(i),
            I::mul(I::mul(sv, d), I::load(ga.as_ptr().add(i))),
        );
        i += I::W;
    }
    while i < n {
        let (_, g) = crate::kern::silu_and_grad(pre[i]);
        gz[i] = ga[i] * s * g;
        i += 1;
    }
}

/// `y += a * x` over a slice.
#[inline(always)]
pub unsafe fn axpy<I: Isa>(y: &mut [I::F], a: I::F, x: &[I::F]) {
    let n = y.len().min(x.len());
    let av = I::splat(a);
    let mut i = 0;
    while i + I::W <= n {
        let p = y.as_mut_ptr().add(i);
        I::store(p, I::fma(av, I::load(x.as_ptr().add(i)), I::load(p)));
        i += I::W;
    }
    while i < n {
        y[i] += a * x[i];
        i += 1;
    }
}

/// `sum_i a[i] b[i]`.
#[inline(always)]
pub unsafe fn dot<I: Isa>(a: &[I::F], b: &[I::F]) -> I::F {
    let n = a.len().min(b.len());
    let mut acc = I::zero();
    let mut i = 0;
    while i + I::W <= n {
        acc = I::fma(I::load(a.as_ptr().add(i)), I::load(b.as_ptr().add(i)), acc);
        i += I::W;
    }
    let mut s = I::hsum(acc);
    while i < n {
        s += a[i] * b[i];
        i += 1;
    }
    s
}

// ---------------------------------------------------------------------------
// Register-blocked GEMM shared by the vector ISAs: MR rows x (2 vectors).

#[inline(always)]
#[allow(clippy::too_many_arguments)]
unsafe fn gemm_blocked<I: Isa, const MR: usize>(
    m: usize,
    n: usize,
    k: usize,
    a: *const I::F,
    lda: usize,
    b: *const I::F,
    ldb: usize,
    c: *mut I::F,
    ldc: usize,
) {
    let w = I::W;
    let nr = 2 * w;
    let mut j = 0;
    while j + nr <= n {
        let mut i = 0;
        while i + MR <= m {
            let mut acc = [[I::zero(); 2]; MR];
            for p in 0..k {
                let bp = b.add(p * ldb + j);
                let b0 = I::load(bp);
                let b1 = I::load(bp.add(w));
                for r in 0..MR {
                    let av = I::splat(*a.add((i + r) * lda + p));
                    acc[r][0] = I::fma(av, b0, acc[r][0]);
                    acc[r][1] = I::fma(av, b1, acc[r][1]);
                }
            }
            for r in 0..MR {
                let cp = c.add((i + r) * ldc + j);
                I::store(cp, I::add(I::load(cp), acc[r][0]));
                I::store(cp.add(w), I::add(I::load(cp.add(w)), acc[r][1]));
            }
            i += MR;
        }
        while i < m {
            let (mut a0, mut a1) = (I::zero(), I::zero());
            for p in 0..k {
                let bp = b.add(p * ldb + j);
                let av = I::splat(*a.add(i * lda + p));
                a0 = I::fma(av, I::load(bp), a0);
                a1 = I::fma(av, I::load(bp.add(w)), a1);
            }
            let cp = c.add(i * ldc + j);
            I::store(cp, I::add(I::load(cp), a0));
            I::store(cp.add(w), I::add(I::load(cp.add(w)), a1));
            i += 1;
        }
        j += nr;
    }
    while j + w <= n {
        for i in 0..m {
            let mut a0 = I::zero();
            for p in 0..k {
                a0 = I::fma(
                    I::splat(*a.add(i * lda + p)),
                    I::load(b.add(p * ldb + j)),
                    a0,
                );
            }
            let cp = c.add(i * ldc + j);
            I::store(cp, I::add(I::load(cp), a0));
        }
        j += w;
    }
    if j < n {
        for i in 0..m {
            for jj in j..n {
                let mut s = I::F::ZERO;
                for p in 0..k {
                    s += *a.add(i * lda + p) * *b.add(p * ldb + jj);
                }
                *c.add(i * ldc + jj) += s;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Scalar (portable fallback, f64 and f32)

macro_rules! scalar_isa {
    ($name:ident, $t:ty) => {
        #[derive(Clone, Copy)]
        pub struct $name;

        impl Isa for $name {
            type F = $t;
            type V = $t;
            type C = [$t; CHUNK];
            const W: usize = 1;
            #[inline(always)]
            unsafe fn zero() -> $t {
                0.0
            }
            #[inline(always)]
            unsafe fn splat(x: $t) -> $t {
                x
            }
            #[inline(always)]
            unsafe fn load(p: *const $t) -> $t {
                *p
            }
            #[inline(always)]
            unsafe fn store(p: *mut $t, v: $t) {
                *p = v
            }
            #[inline(always)]
            unsafe fn add(a: $t, b: $t) -> $t {
                a + b
            }
            #[inline(always)]
            unsafe fn mul(a: $t, b: $t) -> $t {
                a * b
            }
            #[inline(always)]
            unsafe fn fma(a: $t, b: $t, c: $t) -> $t {
                a * b + c
            }
            #[inline(always)]
            unsafe fn hsum(v: $t) -> $t {
                v
            }
            #[inline(always)]
            unsafe fn exp(x: $t) -> $t {
                x.exp()
            }
            #[inline(always)]
            unsafe fn div(a: $t, b: $t) -> $t {
                a / b
            }
            #[inline(always)]
            unsafe fn czero() -> Self::C {
                [0.0; CHUNK]
            }
            #[inline(always)]
            unsafe fn cload(p: *const $t) -> Self::C {
                *(p as *const [$t; CHUNK])
            }
            #[inline(always)]
            unsafe fn cstore(p: *mut $t, v: Self::C) {
                *(p as *mut [$t; CHUNK]) = v
            }
            #[inline(always)]
            unsafe fn cmul(a: Self::C, b: Self::C) -> Self::C {
                let mut o = [0.0; CHUNK];
                for i in 0..CHUNK {
                    o[i] = a[i] * b[i];
                }
                o
            }
            #[inline(always)]
            unsafe fn cadd(a: Self::C, b: Self::C) -> Self::C {
                let mut o = [0.0; CHUNK];
                for i in 0..CHUNK {
                    o[i] = a[i] + b[i];
                }
                o
            }
            #[inline(always)]
            unsafe fn caxpy(acc: Self::C, a: $t, x: Self::C) -> Self::C {
                let mut o = acc;
                for i in 0..CHUNK {
                    o[i] += a * x[i];
                }
                o
            }
            #[inline(always)]
            unsafe fn cfma(acc: Self::C, p: Self::C, q: Self::C) -> Self::C {
                let mut o = acc;
                for i in 0..CHUNK {
                    o[i] += p[i] * q[i];
                }
                o
            }
            #[inline(always)]
            unsafe fn gemm(
                m: usize,
                n: usize,
                k: usize,
                a: *const $t,
                lda: usize,
                b: *const $t,
                ldb: usize,
                c: *mut $t,
                ldc: usize,
            ) {
                for i in 0..m {
                    for p in 0..k {
                        let aip = *a.add(i * lda + p);
                        for j in 0..n {
                            *c.add(i * ldc + j) += aip * *b.add(p * ldb + j);
                        }
                    }
                }
            }
        }
    };
}

scalar_isa!(Scalar, f64);
scalar_isa!(ScalarF32, f32);

// ---------------------------------------------------------------------------
// x86-64: AVX2 + FMA and AVX-512, each in f64 and f32

#[cfg(target_arch = "x86_64")]
pub use x86::{Avx2, Avx2F32, Avx512, Avx512F32};

#[cfg(target_arch = "x86_64")]
mod x86 {
    use super::*;
    use std::arch::x86_64::*;

    #[inline(always)]
    unsafe fn hsum256_ps(v: __m256) -> f32 {
        let lo = _mm256_castps256_ps128(v);
        let hi = _mm256_extractf128_ps(v, 1);
        let s = _mm_add_ps(lo, hi);
        let s = _mm_add_ps(s, _mm_movehl_ps(s, s));
        let s = _mm_add_ss(s, _mm_shuffle_ps(s, s, 1));
        _mm_cvtss_f32(s)
    }

    #[inline(always)]
    unsafe fn exp256_ps(x: __m256) -> __m256 {
        let x = _mm256_min_ps(
            _mm256_max_ps(x, _mm256_set1_ps(EXP_LO_F)),
            _mm256_set1_ps(EXP_HI_F),
        );
        let n = _mm256_round_ps(
            _mm256_mul_ps(x, _mm256_set1_ps(std::f32::consts::LOG2_E)),
            _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC,
        );
        let mut r = _mm256_fnmadd_ps(n, _mm256_set1_ps(LN2_HI_F), x);
        r = _mm256_fnmadd_ps(n, _mm256_set1_ps(LN2_LO_F), r);
        let mut p = _mm256_set1_ps(EXP_POLY_F[0]);
        for &c in &EXP_POLY_F[1..] {
            p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(c));
        }
        let bits = _mm256_slli_epi32(
            _mm256_add_epi32(_mm256_cvtps_epi32(n), _mm256_set1_epi32(127)),
            23,
        );
        _mm256_mul_ps(p, _mm256_castsi256_ps(bits))
    }

    // ----- AVX2, f64
    #[derive(Clone, Copy)]
    pub struct Avx2;

    impl Isa for Avx2 {
        type F = f64;
        type V = __m256d;
        type C = [__m256d; 2];
        const W: usize = 4;
        #[inline(always)]
        unsafe fn zero() -> __m256d {
            _mm256_setzero_pd()
        }
        #[inline(always)]
        unsafe fn splat(x: f64) -> __m256d {
            _mm256_set1_pd(x)
        }
        #[inline(always)]
        unsafe fn load(p: *const f64) -> __m256d {
            _mm256_loadu_pd(p)
        }
        #[inline(always)]
        unsafe fn store(p: *mut f64, v: __m256d) {
            _mm256_storeu_pd(p, v)
        }
        #[inline(always)]
        unsafe fn add(a: __m256d, b: __m256d) -> __m256d {
            _mm256_add_pd(a, b)
        }
        #[inline(always)]
        unsafe fn mul(a: __m256d, b: __m256d) -> __m256d {
            _mm256_mul_pd(a, b)
        }
        #[inline(always)]
        unsafe fn fma(a: __m256d, b: __m256d, c: __m256d) -> __m256d {
            _mm256_fmadd_pd(a, b, c)
        }
        #[inline(always)]
        unsafe fn hsum(v: __m256d) -> f64 {
            let lo = _mm256_castpd256_pd128(v);
            let hi = _mm256_extractf128_pd(v, 1);
            let s = _mm_add_pd(lo, hi);
            _mm_cvtsd_f64(_mm_add_sd(s, _mm_unpackhi_pd(s, s)))
        }
        #[inline(always)]
        unsafe fn exp(x: __m256d) -> __m256d {
            let x = _mm256_min_pd(
                _mm256_max_pd(x, _mm256_set1_pd(EXP_LO)),
                _mm256_set1_pd(EXP_HI),
            );
            let n = _mm256_round_pd(
                _mm256_mul_pd(x, _mm256_set1_pd(std::f64::consts::LOG2_E)),
                _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC,
            );
            let mut r = _mm256_fnmadd_pd(n, _mm256_set1_pd(LN2_HI), x);
            r = _mm256_fnmadd_pd(n, _mm256_set1_pd(LN2_LO), r);
            let mut p = _mm256_set1_pd(EXP_POLY[0]);
            for &c in &EXP_POLY[1..] {
                p = _mm256_fmadd_pd(p, r, _mm256_set1_pd(c));
            }
            let ni = _mm256_cvtepi32_epi64(_mm256_cvtpd_epi32(n));
            let bits = _mm256_slli_epi64(_mm256_add_epi64(ni, _mm256_set1_epi64x(1023)), 52);
            _mm256_mul_pd(p, _mm256_castsi256_pd(bits))
        }
        #[inline(always)]
        unsafe fn div(a: __m256d, b: __m256d) -> __m256d {
            _mm256_div_pd(a, b)
        }
        #[inline(always)]
        unsafe fn czero() -> Self::C {
            [_mm256_setzero_pd(); 2]
        }
        #[inline(always)]
        unsafe fn cload(p: *const f64) -> Self::C {
            [_mm256_loadu_pd(p), _mm256_loadu_pd(p.add(4))]
        }
        #[inline(always)]
        unsafe fn cstore(p: *mut f64, v: Self::C) {
            _mm256_storeu_pd(p, v[0]);
            _mm256_storeu_pd(p.add(4), v[1]);
        }
        #[inline(always)]
        unsafe fn cmul(a: Self::C, b: Self::C) -> Self::C {
            [_mm256_mul_pd(a[0], b[0]), _mm256_mul_pd(a[1], b[1])]
        }
        #[inline(always)]
        unsafe fn cadd(a: Self::C, b: Self::C) -> Self::C {
            [_mm256_add_pd(a[0], b[0]), _mm256_add_pd(a[1], b[1])]
        }
        #[inline(always)]
        unsafe fn caxpy(acc: Self::C, a: f64, x: Self::C) -> Self::C {
            let av = _mm256_set1_pd(a);
            [
                _mm256_fmadd_pd(av, x[0], acc[0]),
                _mm256_fmadd_pd(av, x[1], acc[1]),
            ]
        }
        #[inline(always)]
        unsafe fn cfma(acc: Self::C, p: Self::C, q: Self::C) -> Self::C {
            [
                _mm256_fmadd_pd(p[0], q[0], acc[0]),
                _mm256_fmadd_pd(p[1], q[1], acc[1]),
            ]
        }
        #[inline(always)]
        unsafe fn gemm(
            m: usize,
            n: usize,
            k: usize,
            a: *const f64,
            lda: usize,
            b: *const f64,
            ldb: usize,
            c: *mut f64,
            ldc: usize,
        ) {
            gemm_blocked::<Self, 4>(m, n, k, a, lda, b, ldb, c, ldc)
        }
    }

    // ----- AVX-512, f64
    #[derive(Clone, Copy)]
    pub struct Avx512;

    impl Isa for Avx512 {
        type F = f64;
        type V = __m512d;
        type C = __m512d;
        const W: usize = 8;
        #[inline(always)]
        unsafe fn zero() -> __m512d {
            _mm512_setzero_pd()
        }
        #[inline(always)]
        unsafe fn splat(x: f64) -> __m512d {
            _mm512_set1_pd(x)
        }
        #[inline(always)]
        unsafe fn load(p: *const f64) -> __m512d {
            _mm512_loadu_pd(p)
        }
        #[inline(always)]
        unsafe fn store(p: *mut f64, v: __m512d) {
            _mm512_storeu_pd(p, v)
        }
        #[inline(always)]
        unsafe fn add(a: __m512d, b: __m512d) -> __m512d {
            _mm512_add_pd(a, b)
        }
        #[inline(always)]
        unsafe fn mul(a: __m512d, b: __m512d) -> __m512d {
            _mm512_mul_pd(a, b)
        }
        #[inline(always)]
        unsafe fn fma(a: __m512d, b: __m512d, c: __m512d) -> __m512d {
            _mm512_fmadd_pd(a, b, c)
        }
        #[inline(always)]
        unsafe fn hsum(v: __m512d) -> f64 {
            _mm512_reduce_add_pd(v)
        }
        #[inline(always)]
        unsafe fn exp(x: __m512d) -> __m512d {
            let x = _mm512_min_pd(
                _mm512_max_pd(x, _mm512_set1_pd(EXP_LO)),
                _mm512_set1_pd(EXP_HI),
            );
            let n = _mm512_roundscale_pd::<{ _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC }>(
                _mm512_mul_pd(x, _mm512_set1_pd(std::f64::consts::LOG2_E)),
            );
            let mut r = _mm512_fnmadd_pd(n, _mm512_set1_pd(LN2_HI), x);
            r = _mm512_fnmadd_pd(n, _mm512_set1_pd(LN2_LO), r);
            let mut p = _mm512_set1_pd(EXP_POLY[0]);
            for &c in &EXP_POLY[1..] {
                p = _mm512_fmadd_pd(p, r, _mm512_set1_pd(c));
            }
            _mm512_scalef_pd(p, n)
        }
        #[inline(always)]
        unsafe fn div(a: __m512d, b: __m512d) -> __m512d {
            _mm512_div_pd(a, b)
        }
        #[inline(always)]
        unsafe fn czero() -> __m512d {
            _mm512_setzero_pd()
        }
        #[inline(always)]
        unsafe fn cload(p: *const f64) -> __m512d {
            _mm512_loadu_pd(p)
        }
        #[inline(always)]
        unsafe fn cstore(p: *mut f64, v: __m512d) {
            _mm512_storeu_pd(p, v)
        }
        #[inline(always)]
        unsafe fn cmul(a: __m512d, b: __m512d) -> __m512d {
            _mm512_mul_pd(a, b)
        }
        #[inline(always)]
        unsafe fn cadd(a: __m512d, b: __m512d) -> __m512d {
            _mm512_add_pd(a, b)
        }
        #[inline(always)]
        unsafe fn caxpy(acc: __m512d, a: f64, x: __m512d) -> __m512d {
            _mm512_fmadd_pd(_mm512_set1_pd(a), x, acc)
        }
        #[inline(always)]
        unsafe fn cfma(acc: __m512d, p: __m512d, q: __m512d) -> __m512d {
            _mm512_fmadd_pd(p, q, acc)
        }
        #[inline(always)]
        unsafe fn gemm(
            m: usize,
            n: usize,
            k: usize,
            a: *const f64,
            lda: usize,
            b: *const f64,
            ldb: usize,
            c: *mut f64,
            ldc: usize,
        ) {
            gemm_blocked::<Self, 8>(m, n, k, a, lda, b, ldb, c, ldc)
        }
    }

    // ----- AVX2, f32 (8 lanes; the contraction chunk is one ymm)
    #[derive(Clone, Copy)]
    pub struct Avx2F32;

    impl Isa for Avx2F32 {
        type F = f32;
        type V = __m256;
        type C = __m256;
        const W: usize = 8;
        #[inline(always)]
        unsafe fn zero() -> __m256 {
            _mm256_setzero_ps()
        }
        #[inline(always)]
        unsafe fn splat(x: f32) -> __m256 {
            _mm256_set1_ps(x)
        }
        #[inline(always)]
        unsafe fn load(p: *const f32) -> __m256 {
            _mm256_loadu_ps(p)
        }
        #[inline(always)]
        unsafe fn store(p: *mut f32, v: __m256) {
            _mm256_storeu_ps(p, v)
        }
        #[inline(always)]
        unsafe fn add(a: __m256, b: __m256) -> __m256 {
            _mm256_add_ps(a, b)
        }
        #[inline(always)]
        unsafe fn mul(a: __m256, b: __m256) -> __m256 {
            _mm256_mul_ps(a, b)
        }
        #[inline(always)]
        unsafe fn fma(a: __m256, b: __m256, c: __m256) -> __m256 {
            _mm256_fmadd_ps(a, b, c)
        }
        #[inline(always)]
        unsafe fn hsum(v: __m256) -> f32 {
            hsum256_ps(v)
        }
        #[inline(always)]
        unsafe fn exp(x: __m256) -> __m256 {
            exp256_ps(x)
        }
        #[inline(always)]
        unsafe fn div(a: __m256, b: __m256) -> __m256 {
            _mm256_div_ps(a, b)
        }
        #[inline(always)]
        unsafe fn czero() -> __m256 {
            _mm256_setzero_ps()
        }
        #[inline(always)]
        unsafe fn cload(p: *const f32) -> __m256 {
            _mm256_loadu_ps(p)
        }
        #[inline(always)]
        unsafe fn cstore(p: *mut f32, v: __m256) {
            _mm256_storeu_ps(p, v)
        }
        #[inline(always)]
        unsafe fn cmul(a: __m256, b: __m256) -> __m256 {
            _mm256_mul_ps(a, b)
        }
        #[inline(always)]
        unsafe fn cadd(a: __m256, b: __m256) -> __m256 {
            _mm256_add_ps(a, b)
        }
        #[inline(always)]
        unsafe fn caxpy(acc: __m256, a: f32, x: __m256) -> __m256 {
            _mm256_fmadd_ps(_mm256_set1_ps(a), x, acc)
        }
        #[inline(always)]
        unsafe fn cfma(acc: __m256, p: __m256, q: __m256) -> __m256 {
            _mm256_fmadd_ps(p, q, acc)
        }
        #[inline(always)]
        unsafe fn gemm(
            m: usize,
            n: usize,
            k: usize,
            a: *const f32,
            lda: usize,
            b: *const f32,
            ldb: usize,
            c: *mut f32,
            ldc: usize,
        ) {
            gemm_blocked::<Self, 4>(m, n, k, a, lda, b, ldb, c, ldc)
        }
    }

    // ----- AVX-512, f32 (16 lanes; the contraction chunk is one ymm)
    #[derive(Clone, Copy)]
    pub struct Avx512F32;

    impl Isa for Avx512F32 {
        type F = f32;
        type V = __m512;
        type C = __m256;
        const W: usize = 16;
        #[inline(always)]
        unsafe fn zero() -> __m512 {
            _mm512_setzero_ps()
        }
        #[inline(always)]
        unsafe fn splat(x: f32) -> __m512 {
            _mm512_set1_ps(x)
        }
        #[inline(always)]
        unsafe fn load(p: *const f32) -> __m512 {
            _mm512_loadu_ps(p)
        }
        #[inline(always)]
        unsafe fn store(p: *mut f32, v: __m512) {
            _mm512_storeu_ps(p, v)
        }
        #[inline(always)]
        unsafe fn add(a: __m512, b: __m512) -> __m512 {
            _mm512_add_ps(a, b)
        }
        #[inline(always)]
        unsafe fn mul(a: __m512, b: __m512) -> __m512 {
            _mm512_mul_ps(a, b)
        }
        #[inline(always)]
        unsafe fn fma(a: __m512, b: __m512, c: __m512) -> __m512 {
            _mm512_fmadd_ps(a, b, c)
        }
        #[inline(always)]
        unsafe fn hsum(v: __m512) -> f32 {
            _mm512_reduce_add_ps(v)
        }
        #[inline(always)]
        unsafe fn exp(x: __m512) -> __m512 {
            let x = _mm512_min_ps(
                _mm512_max_ps(x, _mm512_set1_ps(EXP_LO_F)),
                _mm512_set1_ps(EXP_HI_F),
            );
            let n = _mm512_roundscale_ps::<{ _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC }>(
                _mm512_mul_ps(x, _mm512_set1_ps(std::f32::consts::LOG2_E)),
            );
            let mut r = _mm512_fnmadd_ps(n, _mm512_set1_ps(LN2_HI_F), x);
            r = _mm512_fnmadd_ps(n, _mm512_set1_ps(LN2_LO_F), r);
            let mut p = _mm512_set1_ps(EXP_POLY_F[0]);
            for &c in &EXP_POLY_F[1..] {
                p = _mm512_fmadd_ps(p, r, _mm512_set1_ps(c));
            }
            _mm512_scalef_ps(p, n)
        }
        #[inline(always)]
        unsafe fn div(a: __m512, b: __m512) -> __m512 {
            _mm512_div_ps(a, b)
        }
        #[inline(always)]
        unsafe fn czero() -> __m256 {
            _mm256_setzero_ps()
        }
        #[inline(always)]
        unsafe fn cload(p: *const f32) -> __m256 {
            _mm256_loadu_ps(p)
        }
        #[inline(always)]
        unsafe fn cstore(p: *mut f32, v: __m256) {
            _mm256_storeu_ps(p, v)
        }
        #[inline(always)]
        unsafe fn cmul(a: __m256, b: __m256) -> __m256 {
            _mm256_mul_ps(a, b)
        }
        #[inline(always)]
        unsafe fn cadd(a: __m256, b: __m256) -> __m256 {
            _mm256_add_ps(a, b)
        }
        #[inline(always)]
        unsafe fn caxpy(acc: __m256, a: f32, x: __m256) -> __m256 {
            _mm256_fmadd_ps(_mm256_set1_ps(a), x, acc)
        }
        #[inline(always)]
        unsafe fn cfma(acc: __m256, p: __m256, q: __m256) -> __m256 {
            _mm256_fmadd_ps(p, q, acc)
        }
        #[inline(always)]
        unsafe fn gemm(
            m: usize,
            n: usize,
            k: usize,
            a: *const f32,
            lda: usize,
            b: *const f32,
            ldb: usize,
            c: *mut f32,
            ldc: usize,
        ) {
            gemm_blocked::<Self, 8>(m, n, k, a, lda, b, ldb, c, ldc)
        }
    }
}

/// Safe GEMM wrapper with bounds checks (the generated code calls this).
#[inline(always)]
#[allow(clippy::too_many_arguments)]
pub unsafe fn gemm<I: Isa>(
    m: usize,
    n: usize,
    k: usize,
    a: &[I::F],
    lda: usize,
    b: &[I::F],
    ldb: usize,
    c: &mut [I::F],
    ldc: usize,
) {
    if m == 0 || n == 0 || k == 0 {
        return;
    }
    assert!(
        a.len() >= (m - 1) * lda + k
            && b.len() >= (k - 1) * ldb + n
            && c.len() >= (m - 1) * ldc + n,
        "gemm bounds"
    );
    I::gemm(
        m,
        n,
        k,
        a.as_ptr(),
        lda,
        b.as_ptr(),
        ldb,
        c.as_mut_ptr(),
        ldc,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check<I: Isa, R: Isa<F = I::F>>(m: usize, n: usize, k: usize) {
        let a: Vec<I::F> = (0..m * k)
            .map(|x| I::F::from_f64(((x * 7919) % 13) as f64 - 6.0))
            .collect();
        let b: Vec<I::F> = (0..k * n)
            .map(|x| I::F::from_f64(((x * 104729) % 11) as f64 * 0.5 - 2.0))
            .collect();
        let mut c = vec![I::F::ONE; m * n];
        let mut r = c.clone();
        unsafe { gemm::<I>(m, n, k, &a, k, &b, n, &mut c, n) };
        unsafe { gemm::<R>(m, n, k, &a, k, &b, n, &mut r, n) };
        assert_eq!(c, r, "{m}x{n}x{k}");
    }

    const SHAPES: &[(usize, usize, usize)] = &[
        (1, 1, 1),
        (3, 5, 7),
        (9, 16, 10),
        (17, 33, 64),
        (8, 1280, 64),
        (40, 64, 512),
        (5, 10, 64),
    ];

    #[test]
    fn gemm_variants_agree() {
        for &(m, n, k) in SHAPES {
            check::<Scalar, Scalar>(m, n, k);
            check::<ScalarF32, ScalarF32>(m, n, k);
        }
        #[cfg(target_arch = "x86_64")]
        unsafe {
            #[target_feature(enable = "avx2,fma")]
            unsafe fn a2() {
                for &(m, n, k) in SHAPES {
                    check::<Avx2, Scalar>(m, n, k);
                    check::<Avx2F32, ScalarF32>(m, n, k);
                }
            }
            #[target_feature(enable = "avx512f,avx512dq,avx2,fma")]
            unsafe fn a5() {
                for &(m, n, k) in SHAPES {
                    check::<Avx512, Scalar>(m, n, k);
                    check::<Avx512F32, ScalarF32>(m, n, k);
                }
            }
            if is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") {
                a2();
            }
            if is_x86_feature_detected!("avx512f") && is_x86_feature_detected!("avx512dq") {
                a5();
            }
        }
    }

    unsafe fn exp_err<I: Isa>() -> f64 {
        let mut worst: f64 = 0.0;
        let mut x = -40.0;
        while x < 40.0 {
            let v = [I::F::from_f64(x); 16];
            let mut o = [I::F::ZERO; 16];
            I::store(o.as_mut_ptr(), I::exp(I::load(v.as_ptr())));
            let r = v[0].to_f64().exp();
            worst = worst.max(((o[0].to_f64() - r) / r).abs());
            x += 0.000_731;
        }
        worst
    }

    #[test]
    fn vector_exp_is_accurate() {
        unsafe {
            assert!(exp_err::<Scalar>() == 0.0);
            assert!(exp_err::<ScalarF32>() < 2e-7);
        }
        #[cfg(target_arch = "x86_64")]
        {
            #[target_feature(enable = "avx2,fma")]
            unsafe fn a2() -> (f64, f64) {
                (exp_err::<Avx2>(), exp_err::<Avx2F32>())
            }
            #[target_feature(enable = "avx512f,avx512dq,avx2,fma")]
            unsafe fn a5() -> (f64, f64) {
                (exp_err::<Avx512>(), exp_err::<Avx512F32>())
            }
            if is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") {
                let (e, f) = unsafe { a2() };
                assert!(e < 1e-15 && f < 4e-7, "avx2 exp rel err {e} / f32 {f}");
            }
            if is_x86_feature_detected!("avx512f") {
                let (e, f) = unsafe { a5() };
                assert!(e < 1e-15 && f < 4e-7, "avx512 exp rel err {e} / f32 {f}");
            }
        }
    }
}

// ---------------------------------------------------------------------------
// wasm32 SIMD128 (compile-time feature: build with -C target-feature=+simd128)

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
pub use wasm::{Wasm128, Wasm128F32};

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod wasm {
    use super::*;
    use core::arch::wasm32::*;

    /// f64x2 vectors; the 8-lane contraction chunk is four of them.
    #[derive(Clone, Copy)]
    pub struct Wasm128;

    impl Isa for Wasm128 {
        type F = f64;
        type V = v128;
        type C = [v128; 4];
        const W: usize = 2;
        #[inline(always)]
        unsafe fn zero() -> v128 {
            f64x2_splat(0.0)
        }
        #[inline(always)]
        unsafe fn splat(x: f64) -> v128 {
            f64x2_splat(x)
        }
        #[inline(always)]
        unsafe fn load(p: *const f64) -> v128 {
            v128_load(p as *const v128)
        }
        #[inline(always)]
        unsafe fn store(p: *mut f64, v: v128) {
            v128_store(p as *mut v128, v)
        }
        #[inline(always)]
        unsafe fn add(a: v128, b: v128) -> v128 {
            f64x2_add(a, b)
        }
        #[inline(always)]
        unsafe fn mul(a: v128, b: v128) -> v128 {
            f64x2_mul(a, b)
        }
        #[inline(always)]
        unsafe fn fma(a: v128, b: v128, c: v128) -> v128 {
            f64x2_add(f64x2_mul(a, b), c)
        }
        #[inline(always)]
        unsafe fn hsum(v: v128) -> f64 {
            f64x2_extract_lane::<0>(v) + f64x2_extract_lane::<1>(v)
        }
        #[inline(always)]
        unsafe fn exp(x: v128) -> v128 {
            f64x2(
                f64x2_extract_lane::<0>(x).exp(),
                f64x2_extract_lane::<1>(x).exp(),
            )
        }
        #[inline(always)]
        unsafe fn div(a: v128, b: v128) -> v128 {
            f64x2_div(a, b)
        }
        #[inline(always)]
        unsafe fn czero() -> Self::C {
            [f64x2_splat(0.0); 4]
        }
        #[inline(always)]
        unsafe fn cload(p: *const f64) -> Self::C {
            [
                Self::load(p),
                Self::load(p.add(2)),
                Self::load(p.add(4)),
                Self::load(p.add(6)),
            ]
        }
        #[inline(always)]
        unsafe fn cstore(p: *mut f64, v: Self::C) {
            for i in 0..4 {
                Self::store(p.add(2 * i), v[i]);
            }
        }
        #[inline(always)]
        unsafe fn cmul(a: Self::C, b: Self::C) -> Self::C {
            [
                f64x2_mul(a[0], b[0]),
                f64x2_mul(a[1], b[1]),
                f64x2_mul(a[2], b[2]),
                f64x2_mul(a[3], b[3]),
            ]
        }
        #[inline(always)]
        unsafe fn cadd(a: Self::C, b: Self::C) -> Self::C {
            [
                f64x2_add(a[0], b[0]),
                f64x2_add(a[1], b[1]),
                f64x2_add(a[2], b[2]),
                f64x2_add(a[3], b[3]),
            ]
        }
        #[inline(always)]
        unsafe fn caxpy(acc: Self::C, a: f64, x: Self::C) -> Self::C {
            let av = f64x2_splat(a);
            [
                Self::fma(av, x[0], acc[0]),
                Self::fma(av, x[1], acc[1]),
                Self::fma(av, x[2], acc[2]),
                Self::fma(av, x[3], acc[3]),
            ]
        }
        #[inline(always)]
        unsafe fn cfma(acc: Self::C, p: Self::C, q: Self::C) -> Self::C {
            [
                Self::fma(p[0], q[0], acc[0]),
                Self::fma(p[1], q[1], acc[1]),
                Self::fma(p[2], q[2], acc[2]),
                Self::fma(p[3], q[3], acc[3]),
            ]
        }
        #[inline(always)]
        unsafe fn gemm(
            m: usize,
            n: usize,
            k: usize,
            a: *const f64,
            lda: usize,
            b: *const f64,
            ldb: usize,
            c: *mut f64,
            ldc: usize,
        ) {
            gemm_blocked::<Self, 4>(m, n, k, a, lda, b, ldb, c, ldc)
        }
    }

    /// f32x4 vectors; the 8-lane contraction chunk is two of them.
    #[derive(Clone, Copy)]
    pub struct Wasm128F32;

    impl Isa for Wasm128F32 {
        type F = f32;
        type V = v128;
        type C = [v128; 2];
        const W: usize = 4;
        #[inline(always)]
        unsafe fn zero() -> v128 {
            f32x4_splat(0.0)
        }
        #[inline(always)]
        unsafe fn splat(x: f32) -> v128 {
            f32x4_splat(x)
        }
        #[inline(always)]
        unsafe fn load(p: *const f32) -> v128 {
            v128_load(p as *const v128)
        }
        #[inline(always)]
        unsafe fn store(p: *mut f32, v: v128) {
            v128_store(p as *mut v128, v)
        }
        #[inline(always)]
        unsafe fn add(a: v128, b: v128) -> v128 {
            f32x4_add(a, b)
        }
        #[inline(always)]
        unsafe fn mul(a: v128, b: v128) -> v128 {
            f32x4_mul(a, b)
        }
        #[inline(always)]
        unsafe fn fma(a: v128, b: v128, c: v128) -> v128 {
            f32x4_add(f32x4_mul(a, b), c)
        }
        #[inline(always)]
        unsafe fn hsum(v: v128) -> f32 {
            f32x4_extract_lane::<0>(v)
                + f32x4_extract_lane::<1>(v)
                + f32x4_extract_lane::<2>(v)
                + f32x4_extract_lane::<3>(v)
        }
        #[inline(always)]
        unsafe fn exp(x: v128) -> v128 {
            f32x4(
                f32x4_extract_lane::<0>(x).exp(),
                f32x4_extract_lane::<1>(x).exp(),
                f32x4_extract_lane::<2>(x).exp(),
                f32x4_extract_lane::<3>(x).exp(),
            )
        }
        #[inline(always)]
        unsafe fn div(a: v128, b: v128) -> v128 {
            f32x4_div(a, b)
        }
        #[inline(always)]
        unsafe fn czero() -> Self::C {
            [f32x4_splat(0.0); 2]
        }
        #[inline(always)]
        unsafe fn cload(p: *const f32) -> Self::C {
            [Self::load(p), Self::load(p.add(4))]
        }
        #[inline(always)]
        unsafe fn cstore(p: *mut f32, v: Self::C) {
            Self::store(p, v[0]);
            Self::store(p.add(4), v[1]);
        }
        #[inline(always)]
        unsafe fn cmul(a: Self::C, b: Self::C) -> Self::C {
            [f32x4_mul(a[0], b[0]), f32x4_mul(a[1], b[1])]
        }
        #[inline(always)]
        unsafe fn cadd(a: Self::C, b: Self::C) -> Self::C {
            [f32x4_add(a[0], b[0]), f32x4_add(a[1], b[1])]
        }
        #[inline(always)]
        unsafe fn caxpy(acc: Self::C, a: f32, x: Self::C) -> Self::C {
            let av = f32x4_splat(a);
            [Self::fma(av, x[0], acc[0]), Self::fma(av, x[1], acc[1])]
        }
        #[inline(always)]
        unsafe fn cfma(acc: Self::C, p: Self::C, q: Self::C) -> Self::C {
            [Self::fma(p[0], q[0], acc[0]), Self::fma(p[1], q[1], acc[1])]
        }
        #[inline(always)]
        unsafe fn gemm(
            m: usize,
            n: usize,
            k: usize,
            a: *const f32,
            lda: usize,
            b: *const f32,
            ldb: usize,
            c: *mut f32,
            ldc: usize,
        ) {
            gemm_blocked::<Self, 4>(m, n, k, a, lda, b, ldb, c, ldc)
        }
    }
}
