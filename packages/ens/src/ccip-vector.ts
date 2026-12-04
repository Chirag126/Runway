// Builds the cross-language CCIP-Read vector (packages/ens/test-vectors/ccip.json): a gateway answer signed in
// TypeScript that contracts/test/RunwayOffchainResolver.t.sol must accept on-chain, plus a wrong-signer and an
// expired answer it must refuse. ccip.test.ts checks the committed file equals what this produces.
import { dnsEncode, keccak256, namehash } from "@runway/core";
import { toBytes, toHex, type Hex } from "./abi.js";
import { abiEncode, addressOfPrivateKey, encodeResponse, encodeTextResult, SELECTORS, signatureHash } from "./ccip.js";
import { signHashForTests } from "./ccip-test-signer.js";

export const VECTOR_TARGET = "0x00000000000000000000000000000000c0ffee01" as Hex;
export const VECTOR_NAME = "live.runwayagent.eth";
export const VECTOR_KEY = keccak256("runway ccip test signer") as Hex;
export const VECTOR_WRONG_KEY = keccak256("runway ccip wrong signer") as Hex;

export function textRequest(name: string, key: string): Hex {
  const inner = new Uint8Array([...toBytes(SELECTORS.text), ...abiEncode([{ t: "word", v: toBytes(namehash(name)) }, { t: "bytes", v: new TextEncoder().encode(key) }])]);
  return toHex(new Uint8Array([...toBytes(SELECTORS.resolve), ...abiEncode([{ t: "bytes", v: toBytes(dnsEncode(name)) }, { t: "bytes", v: inner }])]));
}

export function buildVector() {
  const request = textRequest(VECTOR_NAME, "runway");
  const result = encodeTextResult("0.012 months (stressed 0.008), plan 0.0.11729685 active");
  const expires = 1_900_000_000n;
  const sign = (key: Hex, exp: bigint) => {
    const hash = signatureHash(VECTOR_TARGET, exp, request, result);
    return { hash, sig: signHashForTests(hash, key), response: encodeResponse(result, exp, signHashForTests(hash, key)) };
  };
  const good = sign(VECTOR_KEY, expires);
  const wrong = sign(VECTOR_WRONG_KEY, expires);
  const old = sign(VECTOR_KEY, 1_700_000_000n);
  return {
    description: "CCIP-Read answer signed in TypeScript (packages/ens/src/ccip.ts); RunwayOffchainResolver must accept 'response' and refuse 'wrongSignerResponse' and 'expiredResponse' at 'now'.",
    target: VECTOR_TARGET,
    name: VECTOR_NAME,
    signer: addressOfPrivateKey(VECTOR_KEY),
    wrongSigner: addressOfPrivateKey(VECTOR_WRONG_KEY),
    now: 1_800_000_000,
    expires: Number(expires),
    request,
    result: toHex(result),
    hash: good.hash,
    sig: good.sig,
    response: good.response,
    wrongSignerResponse: wrong.response,
    expiredResponse: old.response,
  };
}
