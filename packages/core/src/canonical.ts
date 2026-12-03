// RFC 8785 JSON Canonicalization Scheme (JCS).
// - Object keys sorted by UTF-16 code units (JS default sort), no whitespace.
// - Numbers serialized as ECMAScript Number.prototype.toString (RFC 8785 §3.2.2.3); -0 -> "0".
// - Strings serialized like ECMAScript JSON.stringify; lone surrogates rejected (I-JSON).
//
// Runway uses STRICT mode by default: only safe integers may appear as JSON numbers. Amounts and
// any value that can exceed 2^53 (tinybar, 6-dec USDC, e8 prices) are decimal strings. A float in
// a committed document is therefore an error, not a rounding surprise.

export interface CanonicalOptions {
  /** Allow non-integer and unsafe-integer numbers (general RFC 8785). Default false. */
  allowFloats?: boolean;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export class CanonicalError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`canonical JSON at ${path || "$"}: ${message}`);
    this.name = "CanonicalError";
  }
}

function isPlainObject(v: object): v is Record<string, unknown> {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function serializeString(s: string, path: string): string {
  if (LONE_SURROGATE.test(s)) throw new CanonicalError(path, "string contains a lone surrogate");
  return JSON.stringify(s);
}

function serialize(v: unknown, path: string, opts: CanonicalOptions): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number": {
      if (!Number.isFinite(v)) throw new CanonicalError(path, `non-finite number ${v}`);
      if (!opts.allowFloats && !Number.isSafeInteger(v)) {
        throw new CanonicalError(path, `number ${v} is not a safe integer; use a decimal string for amounts`);
      }
      return Object.is(v, -0) ? "0" : String(v);
    }
    case "string":
      return serializeString(v, path);
    case "bigint":
      throw new CanonicalError(path, "bigint is not JSON; convert to a decimal string");
    case "object": {
      if (Array.isArray(v)) {
        return "[" + v.map((item, i) => serialize(item, `${path}[${i}]`, opts)).join(",") + "]";
      }
      if (!isPlainObject(v)) throw new CanonicalError(path, `unsupported object type ${v.constructor?.name ?? "unknown"}`);
      const keys = Object.keys(v).sort();
      const parts: string[] = [];
      for (const k of keys) {
        const val = v[k];
        if (val === undefined) throw new CanonicalError(`${path}.${k}`, "undefined value (omit the key or use null)");
        parts.push(serializeString(k, `${path}.${k}`) + ":" + serialize(val, `${path}.${k}`, opts));
      }
      return "{" + parts.join(",") + "}";
    }
    default:
      throw new CanonicalError(path, `unsupported type ${typeof v}`);
  }
}

/** Canonical JSON string (RFC 8785). Strict (integers only) unless `allowFloats` is set. */
export function canonicalize(value: unknown, opts: CanonicalOptions = {}): string {
  return serialize(value, "", opts);
}
