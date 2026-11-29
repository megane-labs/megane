#include <xmmintrin.h>
/* flush-to-zero (bit 15) + denormals-are-zero (bit 6) in this thread's MXCSR;
   threads created afterwards (the OpenMP pool) inherit it */
void set_ftz_daz(void) { _mm_setcsr(_mm_getcsr() | 0x8040); }
unsigned get_mxcsr(void) { return _mm_getcsr(); }
