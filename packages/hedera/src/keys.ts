// Hedera Key decoding without the SDK: the mirror node returns complex keys as protobuf hex
// ("ProtobufEncoded"), single keys as typed hex. We decode both into a small tree so the
// treasury's threshold key can be compared with the board's public keys.
//
// proto (services/basic_types.proto):
//   message Key { oneof key { ContractID contractID = 1; bytes ed25519 = 2; bytes RSA_3072 = 3;
//     bytes ECDSA_384 = 4; ThresholdKey thresholdKey = 5; KeyList keyList = 6;
//     bytes ECDSA_secp256k1 = 7; ContractID delegatable_contract_id = 8; } }
//   message ThresholdKey { uint32 threshold = 1; KeyList keys = 2; }
//   message KeyList { repeated Key keys = 1; }

export type KeyNode =
  | { type: "ecdsa_secp256k1"; hex: string }
  | { type: "ed25519"; hex: string }
  | { type: "threshold"; threshold: number; keys: KeyNode[] }
  | { type: "list"; keys: KeyNode[] }
  | { type: "contract"; num: bigint }
  | { type: "delegatable_contract"; num: bigint }
  | { type: "unsupported"; field: number };

class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}
  done() {
    return this.pos >= this.buf.length;
  }
  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (this.pos >= this.buf.length) throw new Error("protobuf: truncated varint");
      const b = this.buf[this.pos++]!;
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 63n) throw new Error("protobuf: varint too long");
    }
  }
  bytes(): Uint8Array {
    const len = Number(this.varint());
    if (this.pos + len > this.buf.length) throw new Error("protobuf: truncated bytes");
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }
  skip(wire: number) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.bytes();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`protobuf: unsupported wire type ${wire}`);
  }
}

const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");

function decodeContractNum(bytes: Uint8Array): bigint {
  // ContractID { shardNum = 1; realmNum = 2; contractNum = 3 | evm_address = 4 }
  const r = new Reader(bytes);
  let num = 0n;
  while (!r.done()) {
    const tag = Number(r.varint());
    if (tag >> 3 === 3 && (tag & 7) === 0) num = r.varint();
    else r.skip(tag & 7);
  }
  return num;
}

function decodeKeyList(bytes: Uint8Array): KeyNode[] {
  const r = new Reader(bytes);
  const keys: KeyNode[] = [];
  while (!r.done()) {
    const tag = Number(r.varint());
    if (tag >> 3 === 1 && (tag & 7) === 2) keys.push(decodeKey(r.bytes()));
    else r.skip(tag & 7);
  }
  return keys;
}

/** Decode a protobuf-encoded Hedera `Key`. */
export function decodeKey(bytes: Uint8Array): KeyNode {
  const r = new Reader(bytes);
  if (r.done()) throw new Error("protobuf: empty key");
  const tag = Number(r.varint());
  const field = tag >> 3;
  const wire = tag & 7;
  if (wire !== 2) throw new Error(`protobuf: key field ${field} has wire type ${wire}`);
  const body = r.bytes();
  switch (field) {
    case 1:
      return { type: "contract", num: decodeContractNum(body) };
    case 2:
      return { type: "ed25519", hex: toHex(body) };
    case 5: {
      const t = new Reader(body);
      let threshold = 0;
      let keys: KeyNode[] = [];
      while (!t.done()) {
        const tt = Number(t.varint());
        if (tt >> 3 === 1 && (tt & 7) === 0) threshold = Number(t.varint());
        else if (tt >> 3 === 2 && (tt & 7) === 2) keys = decodeKeyList(t.bytes());
        else t.skip(tt & 7);
      }
      return { type: "threshold", threshold, keys };
    }
    case 6:
      return { type: "list", keys: decodeKeyList(body) };
    case 7:
      return { type: "ecdsa_secp256k1", hex: toHex(body) };
    case 8:
      return { type: "delegatable_contract", num: decodeContractNum(body) };
    default:
      return { type: "unsupported", field };
  }
}

// ---- encoding (used by tests and for building expected keys) ----

function varintBytes(n: bigint | number): number[] {
  let v = BigInt(n);
  const out: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return out;
}

function lenDelimited(field: number, body: Uint8Array): number[] {
  return [...varintBytes((field << 3) | 2), ...varintBytes(body.length), ...body];
}

export function encodeKey(node: KeyNode): Uint8Array {
  switch (node.type) {
    case "ecdsa_secp256k1":
      return Uint8Array.from(lenDelimited(7, Buffer.from(node.hex, "hex")));
    case "ed25519":
      return Uint8Array.from(lenDelimited(2, Buffer.from(node.hex, "hex")));
    case "list":
      return Uint8Array.from(lenDelimited(6, encodeKeyList(node.keys)));
    case "threshold": {
      const body = [...varintBytes(1 << 3), ...varintBytes(node.threshold), ...lenDelimited(2, encodeKeyList(node.keys))];
      return Uint8Array.from(lenDelimited(5, Uint8Array.from(body)));
    }
    default:
      throw new Error(`encodeKey: ${node.type} not supported`);
  }
}

function encodeKeyList(keys: KeyNode[]): Uint8Array {
  return Uint8Array.from(keys.flatMap((k) => lenDelimited(1, encodeKey(k))));
}

/** Mirror node key JSON: `{ _type: "ECDSA_SECP256K1" | "ED25519" | "ProtobufEncoded", key: hex }`. */
export interface MirrorKey {
  _type: string;
  key: string;
}

export function mirrorKeyToNode(k: MirrorKey | null | undefined): KeyNode | null {
  if (!k) return null;
  const hex = k.key.replace(/^0x/, "").toLowerCase();
  if (k._type === "ECDSA_SECP256K1") return { type: "ecdsa_secp256k1", hex };
  if (k._type === "ED25519") return { type: "ed25519", hex };
  if (k._type === "ProtobufEncoded") return decodeKey(Buffer.from(hex, "hex"));
  throw new Error(`unknown mirror key type ${k._type}`);
}

export function describeKey(node: KeyNode | null): string {
  if (!node) return "none";
  switch (node.type) {
    case "ecdsa_secp256k1":
      return `ECDSA(${node.hex.slice(0, 10)}…)`;
    case "ed25519":
      return `ED25519(${node.hex.slice(0, 10)}…)`;
    case "threshold":
      return `${node.threshold}-of-${node.keys.length}[${node.keys.map(describeKey).join(", ")}]`;
    case "list":
      return `all-of-${node.keys.length}[${node.keys.map(describeKey).join(", ")}]`;
    case "contract":
    case "delegatable_contract":
      return `${node.type}(0.0.${node.num})`;
    default:
      return `unsupported(field ${node.field})`;
  }
}

/**
 * Is `actual` exactly a flat `threshold`-of-N key whose members are the given ECDSA public keys
 * (order-insensitive, compressed hex)?
 */
export function isThresholdOf(actual: KeyNode | null, threshold: number, memberHex: string[]): { ok: boolean; reason: string } {
  if (!actual) return { ok: false, reason: "no key" };
  if (actual.type !== "threshold") return { ok: false, reason: `key is ${actual.type}, expected threshold` };
  if (actual.threshold !== threshold) return { ok: false, reason: `threshold ${actual.threshold}, expected ${threshold}` };
  const members = actual.keys.map((k) => (k.type === "ecdsa_secp256k1" ? k.hex.toLowerCase() : `non-ecdsa:${k.type}`));
  const expected = memberHex.map((h) => h.replace(/^0x/, "").toLowerCase());
  const missing = expected.filter((e) => !members.includes(e));
  const extra = members.filter((m) => !expected.includes(m));
  if (missing.length || extra.length || members.length !== expected.length) {
    return { ok: false, reason: `members differ (missing ${missing.length}, extra ${extra.length})` };
  }
  return { ok: true, reason: `${threshold}-of-${members.length}, members match` };
}
