//! Explicit SIMD (`std::arch`) with run-time dispatch.
//!
//! Every generated kernel is expanded once per instruction set (`Scalar`,
//! `Avx2`, `Avx512`); the functions of each copy carry the matching
//! `#[target_feature]`, and [`detect`] picks the best one the CPU supports
//! (overridable with `MACE_RS_ISA=scalar|avx2|avx512` for A/B runs).
//!
//! `V` is one hardware vector of `f64`; `C` is a fixed chunk of
//! [`crate::kern::CHUNK`] = 8 lanes (one AVX-512 register, two AVX2
//! registers), used by the symmetric contraction.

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
    if is_x86_feature_detected!("avx512f") && is_x86_feature_detected!("avx512dq") && is_x86_feature_detected!("fma") {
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

// exp(x) = 2^n e^r, n = round(x / ln 2), |r| <= ln2/2; e^r by its Taylor
// series to degree 13 (truncation < 5e-18 relative). Clamping keeps 2^n
// finite and normal (silu only needs e^x saturating to 0 / huge).
const EXP_LO: f64 = -708.0;
const EXP_HI: f64 = 709.0;
const LN2_HI: f64 = 6.931_471_803_691_238_164_90e-01;
const LN2_LO: f64 = 1.908_214_929_270_587_700_02e-10;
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

/// `post = s * silu(pre)` elementwise.
#[inline(always)]
pub unsafe fn silu_scaled<I: Isa>(pre: &[f64], post: &mut [f64], s: f64) {
    let n = pre.len().min(post.len());
    let (one, sv) = (I::splat(1.0), I::splat(s));
    let mut i = 0;
    while i + I::W <= n {
        let x = I::load(pre.as_ptr().add(i));
        let e = I::exp(I::mul(x, I::splat(-1.0)));
        I::store(post.as_mut_ptr().add(i), I::mul(sv, I::div(x, I::add(one, e))));
        i += I::W;
    }
    while i < n {
        post[i] = s * crate::kern::silu(pre[i]);
        i += 1;
    }
}

/// `gz = ga * s * silu'(pre)` elementwise.
#[inline(always)]
pub unsafe fn silu_grad_scaled<I: Isa>(pre: &[f64], ga: &[f64], gz: &mut [f64], s: f64) {
    let n = pre.len().min(ga.len()).min(gz.len());
    let (one, sv) = (I::splat(1.0), I::splat(s));
    let mut i = 0;
    while i + I::W <= n {
        let x = I::load(pre.as_ptr().add(i));
        let sig = I::div(one, I::add(one, I::exp(I::mul(x, I::splat(-1.0)))));
        // s' = sig (1 + x (1 - sig))
        let d = I::mul(sig, I::fma(x, I::add(one, I::mul(sig, I::splat(-1.0))), one));
        I::store(gz.as_mut_ptr().add(i), I::mul(I::mul(sv, d), I::load(ga.as_ptr().add(i))));
        i += I::W;
    }
    while i < n {
        let (_, g) = crate::kern::silu_and_grad(pre[i]);
        gz[i] = ga[i] * s * g;
        i += 1;
    }
}

pub trait Isa: Copy + 'static {
    type V: Copy;
    type C: Copy;
    const W: usize;
    unsafe fn zero() -> Self::V;
    unsafe fn splat(x: f64) -> Self::V;
    unsafe fn load(p: *const f64) -> Self::V;
    unsafe fn store(p: *mut f64, v: Self::V);
    unsafe fn add(a: Self::V, b: Self::V) -> Self::V;
    unsafe fn mul(a: Self::V, b: Self::V) -> Self::V;
    /// `a * b + c`
    unsafe fn fma(a: Self::V, b: Self::V, c: Self::V) -> Self::V;
    unsafe fn hsum(v: Self::V) -> f64;
    /// `e^x`, accurate to ~1 ulp (libm on the scalar path).
    unsafe fn exp(x: Self::V) -> Self::V;
    unsafe fn div(a: Self::V, b: Self::V) -> Self::V;

    unsafe fn czero() -> Self::C;
    unsafe fn cload(p: *const f64) -> Self::C;
    unsafe fn cstore(p: *mut f64, v: Self::C);
    unsafe fn cmul(a: Self::C, b: Self::C) -> Self::C;
    unsafe fn cadd(a: Self::C, b: Self::C) -> Self::C;
    /// `acc + a * x` with a scalar `a`
    unsafe fn caxpy(acc: Self::C, a: f64, x: Self::C) -> Self::C;
    /// `acc + p * q`
    unsafe fn cfma(acc: Self::C, p: Self::C, q: Self::C) -> Self::C;

    /// `C[m x n] += A[m x k] . B[k x n]`, row-major with leading dimensions.
    #[allow(clippy::too_many_arguments)]
    unsafe fn gemm(m: usize, n: usize, k: usize, a: *const f64, lda: usize, b: *const f64, ldb: usize, c: *mut f64, ldc: usize);
}

// ---------------------------------------------------------------------------
// Register-blocked GEMM shared by the vector ISAs: MR rows x (2 vectors).

#[inline(always)]
#[allow(clippy::too_many_arguments)]
unsafe fn gemm_blocked<I: Isa, const MR: usize>(m: usize, n: usize, k: usize, a: *const f64, lda: usize, b: *const f64, ldb: usize, c: *mut f64, ldc: usize) {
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
                a0 = I::fma(I::splat(*a.add(i * lda + p)), I::load(b.add(p * ldb + j)), a0);
            }
            let cp = c.add(i * ldc + j);
            I::store(cp, I::add(I::load(cp), a0));
        }
        j += w;
    }
    if j < n {
        for i in 0..m {
            for jj in j..n {
                let mut s = 0.0;
                for p in 0..k {
                    s += *a.add(i * lda + p) * *b.add(p * ldb + jj);
                }
                *c.add(i * ldc + jj) += s;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Scalar

#[derive(Clone, Copy)]
pub struct Scalar;

impl Isa for Scalar {
    type V = f64;
    type C = [f64; CHUNK];
    const W: usize = 1;
    #[inline(always)]
    unsafe fn zero() -> f64 {
        0.0
    }
    #[inline(always)]
    unsafe fn splat(x: f64) -> f64 {
        x
    }
    #[inline(always)]
    unsafe fn load(p: *const f64) -> f64 {
        *p
    }
    #[inline(always)]
    unsafe fn store(p: *mut f64, v: f64) {
        *p = v
    }
    #[inline(always)]
    unsafe fn add(a: f64, b: f64) -> f64 {
        a + b
    }
    #[inline(always)]
    unsafe fn mul(a: f64, b: f64) -> f64 {
        a * b
    }
    #[inline(always)]
    unsafe fn fma(a: f64, b: f64, c: f64) -> f64 {
        a * b + c
    }
    #[inline(always)]
    unsafe fn hsum(v: f64) -> f64 {
        v
    }
    #[inline(always)]
    unsafe fn exp(x: f64) -> f64 {
        x.exp()
    }
    #[inline(always)]
    unsafe fn div(a: f64, b: f64) -> f64 {
        a / b
    }
    #[inline(always)]
    unsafe fn czero() -> Self::C {
        [0.0; CHUNK]
    }
    #[inline(always)]
    unsafe fn cload(p: *const f64) -> Self::C {
        *(p as *const [f64; CHUNK])
    }
    #[inline(always)]
    unsafe fn cstore(p: *mut f64, v: Self::C) {
        *(p as *mut [f64; CHUNK]) = v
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
    unsafe fn caxpy(acc: Self::C, a: f64, x: Self::C) -> Self::C {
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
    unsafe fn gemm(m: usize, n: usize, k: usize, a: *const f64, lda: usize, b: *const f64, ldb: usize, c: *mut f64, ldc: usize) {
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

// ---------------------------------------------------------------------------
// AVX2 + FMA

#[cfg(target_arch = "x86_64")]
pub use x86::{Avx2, Avx512};

#[cfg(target_arch = "x86_64")]
mod x86 {
    use super::*;
    use std::arch::x86_64::*;

    #[derive(Clone, Copy)]
    pub struct Avx2;

    impl Isa for Avx2 {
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
            let x = _mm256_min_pd(_mm256_max_pd(x, _mm256_set1_pd(EXP_LO)), _mm256_set1_pd(EXP_HI));
            let n = _mm256_round_pd(_mm256_mul_pd(x, _mm256_set1_pd(std::f64::consts::LOG2_E)), _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC);
            let mut r = _mm256_fnmadd_pd(n, _mm256_set1_pd(LN2_HI), x);
            r = _mm256_fnmadd_pd(n, _mm256_set1_pd(LN2_LO), r);
            let mut p = _mm256_set1_pd(EXP_POLY[0]);
            for &c in &EXP_POLY[1..] {
                p = _mm256_fmadd_pd(p, r, _mm256_set1_pd(c));
            }
            // 2^n by building the exponent bits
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
            [_mm256_fmadd_pd(av, x[0], acc[0]), _mm256_fmadd_pd(av, x[1], acc[1])]
        }
        #[inline(always)]
        unsafe fn cfma(acc: Self::C, p: Self::C, q: Self::C) -> Self::C {
            [_mm256_fmadd_pd(p[0], q[0], acc[0]), _mm256_fmadd_pd(p[1], q[1], acc[1])]
        }
        #[inline(always)]
        unsafe fn gemm(m: usize, n: usize, k: usize, a: *const f64, lda: usize, b: *const f64, ldb: usize, c: *mut f64, ldc: usize) {
            gemm_blocked::<Self, 4>(m, n, k, a, lda, b, ldb, c, ldc)
        }
    }

    #[derive(Clone, Copy)]
    pub struct Avx512;

    impl Isa for Avx512 {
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
            let x = _mm512_min_pd(_mm512_max_pd(x, _mm512_set1_pd(EXP_LO)), _mm512_set1_pd(EXP_HI));
            let n = _mm512_roundscale_pd::<{ _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC }>(_mm512_mul_pd(x, _mm512_set1_pd(std::f64::consts::LOG2_E)));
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
        unsafe fn gemm(m: usize, n: usize, k: usize, a: *const f64, lda: usize, b: *const f64, ldb: usize, c: *mut f64, ldc: usize) {
            gemm_blocked::<Self, 8>(m, n, k, a, lda, b, ldb, c, ldc)
        }
    }
}

/// Safe GEMM wrapper with bounds checks (the generated code calls this).
#[inline(always)]
#[allow(clippy::too_many_arguments)]
pub unsafe fn gemm<I: Isa>(m: usize, n: usize, k: usize, a: &[f64], lda: usize, b: &[f64], ldb: usize, c: &mut [f64], ldc: usize) {
    if m == 0 || n == 0 || k == 0 {
        return;
    }
    debug_assert!(a.len() >= (m - 1) * lda + k);
    debug_assert!(b.len() >= (k - 1) * ldb + n);
    debug_assert!(c.len() >= (m - 1) * ldc + n);
    assert!(a.len() >= (m - 1) * lda + k && b.len() >= (k - 1) * ldb + n && c.len() >= (m - 1) * ldc + n, "gemm bounds");
    I::gemm(m, n, k, a.as_ptr(), lda, b.as_ptr(), ldb, c.as_mut_ptr(), ldc)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check<I: Isa>(m: usize, n: usize, k: usize) {
        let a: Vec<f64> = (0..m * k).map(|x| ((x * 7919) % 13) as f64 - 6.0).collect();
        let b: Vec<f64> = (0..k * n).map(|x| ((x * 104729) % 11) as f64 * 0.5 - 2.0).collect();
        let mut c = vec![1.0; m * n];
        let mut r = c.clone();
        unsafe { gemm::<I>(m, n, k, &a, k, &b, n, &mut c, n) };
        unsafe { gemm::<Scalar>(m, n, k, &a, k, &b, n, &mut r, n) };
        assert_eq!(c, r, "{m}x{n}x{k}");
    }

    unsafe fn exp_err<I: Isa>() -> f64 {
        let mut worst: f64 = 0.0;
        let mut x = -40.0;
        while x < 40.0 {
            let v = [x; 8];
            let mut o = [0.0; 8];
            I::store(o.as_mut_ptr(), I::exp(I::load(v.as_ptr())));
            let r = x.exp();
            worst = worst.max(((o[0] - r) / r).abs());
            x += 0.000_731;
        }
        worst
    }

    #[test]
    fn vector_exp_is_accurate() {
        unsafe {
            assert!(exp_err::<Scalar>() == 0.0);
        }
        #[cfg(target_arch = "x86_64")]
        {
            #[target_feature(enable = "avx2,fma")]
            unsafe fn a2() -> f64 {
                exp_err::<Avx2>()
            }
            #[target_feature(enable = "avx512f,avx512dq,avx2,fma")]
            unsafe fn a5() -> f64 {
                exp_err::<Avx512>()
            }
            if is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") {
                let e = unsafe { a2() };
                assert!(e < 1e-15, "avx2 exp rel err {e}");
            }
            if is_x86_feature_detected!("avx512f") {
                let e = unsafe { a5() };
                assert!(e < 1e-15, "avx512 exp rel err {e}");
            }
        }
    }

    #[test]
    fn gemm_variants_agree() {
        for &(m, n, k) in &[(1, 1, 1), (3, 5, 7), (9, 16, 10), (17, 33, 64), (8, 1280, 64), (40, 64, 512), (5, 10, 64)] {
            check::<Scalar>(m, n, k);
            #[cfg(target_arch = "x86_64")]
            {
                if is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") {
                    check_feature_avx2(m, n, k);
                }
                if is_x86_feature_detected!("avx512f") {
                    check_feature_avx512(m, n, k);
                }
            }
        }
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2,fma")]
    unsafe fn check_avx2_inner(m: usize, n: usize, k: usize) {
        check::<Avx2>(m, n, k)
    }
    #[cfg(target_arch = "x86_64")]
    fn check_feature_avx2(m: usize, n: usize, k: usize) {
        unsafe { check_avx2_inner(m, n, k) }
    }
    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx512f,avx512dq,avx2,fma")]
    unsafe fn check_avx512_inner(m: usize, n: usize, k: usize) {
        check::<Avx512>(m, n, k)
    }
    #[cfg(target_arch = "x86_64")]
    fn check_feature_avx512(m: usize, n: usize, k: usize) {
        unsafe { check_avx512_inner(m, n, k) }
    }
}

/// `y += a * x` over a slice.
#[inline(always)]
pub unsafe fn axpy<I: Isa>(y: &mut [f64], a: f64, x: &[f64]) {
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
pub unsafe fn dot<I: Isa>(a: &[f64], b: &[f64]) -> f64 {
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
