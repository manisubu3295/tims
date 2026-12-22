// Exact arithmetic for money: a fraction of two whole numbers (BigInt). Nothing is ever a floating-point number,
// so 1/3 of a day's wage is exactly that until a formula or a component rounds it.

export class DivisionByZero extends Error { constructor() { super("division_by_zero"); } }

const gcd = (a: bigint, b: bigint): bigint => { if (a < 0n) a = -a; while (b) [a, b] = [b, a % b]; return a; };

export class Num {
  private constructor(readonly n: bigint, readonly d: bigint) {}
  static readonly ZERO = new Num(0n, 1n);
  static readonly ONE = new Num(1n, 1n);

  static frac(n: bigint, d: bigint): Num {
    if (d === 0n) throw new DivisionByZero();
    if (d < 0n) { n = -n; d = -d; }
    const g = gcd(n, d) || 1n;
    return new Num(n / g, d / g);
  }
  /** From decimal text ("12.50") or a safe whole number. Fractional JS numbers are refused: they are already inexact. */
  static of(v: string | number | bigint | Num): Num {
    if (v instanceof Num) return v;
    if (typeof v === "bigint") return new Num(v, 1n);
    if (typeof v === "number") {
      if (!Number.isSafeInteger(v)) throw new TypeError("use decimal text, not a floating-point number");
      return new Num(BigInt(v), 1n);
    }
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(v.trim());
    if (!m) throw new TypeError(`not a decimal number: ${v.slice(0, 40)}`);
    const f = m[3] ?? "";
    const n = BigInt(m[2]! + f);
    return Num.frac(m[1] ? -n : n, 10n ** BigInt(f.length));
  }
  add(o: Num) { return Num.frac(this.n * o.d + o.n * this.d, this.d * o.d); }
  sub(o: Num) { return Num.frac(this.n * o.d - o.n * this.d, this.d * o.d); }
  mul(o: Num) { return Num.frac(this.n * o.n, this.d * o.d); }
  div(o: Num) { return Num.frac(this.n * o.d, this.d * o.n); }
  neg() { return new Num(-this.n, this.d); }
  cmp(o: Num): -1 | 0 | 1 { const x = this.n * o.d - o.n * this.d; return x < 0n ? -1 : x > 0n ? 1 : 0; }
  isZero() { return this.n === 0n; }
  isNegative() { return this.n < 0n; }

  /** half: 0.5 goes away from zero, as wage registers do; up / down: towards plus / minus infinity. */
  round(places = 0, mode: "half" | "up" | "down" = "half"): Num {
    const k = 10n ** BigInt(Math.abs(places));
    const n = places >= 0 ? this.n * k : this.n, d = places >= 0 ? this.d : this.d * k;
    let q = n / d; const r = n % d;                                  // q is towards zero
    if (r !== 0n) {
      const neg = n < 0n;
      if (mode === "half") { if ((r < 0n ? -r : r) * 2n >= d) q += neg ? -1n : 1n; }
      else if (mode === "up") { if (!neg) q += 1n; }
      else if (neg) q -= 1n;
    }
    return places >= 0 ? Num.frac(q, k) : new Num(q * k, 1n);
  }
  /** Fixed decimals, for storage and money: "1234.50". */
  fixed(places = 2): string {
    const r = this.round(places), k = 10n ** BigInt(places);
    const n = (r.n * k) / r.d, a = (n < 0n ? -n : n).toString().padStart(places + 1, "0");
    return (n < 0n ? "-" : "") + (places ? `${a.slice(0, -places)}.${a.slice(-places)}` : a);
  }
  /** For showing a value used in a formula: up to 6 decimals, no trailing zeros. */
  toString(): string { return this.fixed(6).replace(/\.?0+$/, ""); }
}
export const sum = (xs: Num[]) => xs.reduce((a, b) => a.add(b), Num.ZERO);
