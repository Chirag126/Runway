// ABI fragments for the ENSv2 contracts on Sepolia, from ensdomains/contracts-v2 @ 07e55a05 (the commit
// docs.ens.domains/learn/deployments points to). Only what the Runway scripts call.

const eacErrors = [
  { type: "error", name: "EACUnauthorizedAccountRoles", inputs: [{ name: "resource", type: "uint256" }, { name: "roleBitmap", type: "uint256" }, { name: "account", type: "address" }] },
  { type: "error", name: "EACCannotGrantRoles", inputs: [{ name: "resource", type: "uint256" }, { name: "roleBitmap", type: "uint256" }, { name: "account", type: "address" }] },
  { type: "error", name: "EACCannotRevokeRoles", inputs: [{ name: "resource", type: "uint256" }, { name: "roleBitmap", type: "uint256" }, { name: "account", type: "address" }] },
] as const;

const grantTuple = { name: "grants", type: "tuple[]", components: [{ name: "account", type: "address" }, { name: "roleBitmap", type: "uint256" }] } as const;

export const REGISTRY_ABI = [
  ...eacErrors,
  {
    type: "function",
    name: "getState",
    stateMutability: "view",
    inputs: [{ name: "anyId", type: "uint256" }],
    outputs: [
      {
        name: "state",
        type: "tuple",
        components: [
          { name: "status", type: "uint8" },
          { name: "expiry", type: "uint64" },
          { name: "latestOwner", type: "address" },
          { name: "tokenId", type: "uint256" },
          { name: "resource", type: "uint256" },
        ],
      },
    ],
  },
  { type: "function", name: "getResolver", stateMutability: "view", inputs: [{ name: "label", type: "string" }], outputs: [{ type: "address" }] },
  { type: "function", name: "getSubregistry", stateMutability: "view", inputs: [{ name: "label", type: "string" }], outputs: [{ type: "address" }] },
  { type: "function", name: "findOwner", stateMutability: "view", inputs: [{ name: "label", type: "string" }], outputs: [{ type: "address" }] },
  { type: "function", name: "getParent", stateMutability: "view", inputs: [], outputs: [{ name: "parent", type: "address" }, { name: "label", type: "string" }] },
  { type: "function", name: "hasRoles", stateMutability: "view", inputs: [{ name: "anyId", type: "uint256" }, { name: "roleBitmap", type: "uint256" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "hasRootRoles", stateMutability: "view", inputs: [{ name: "roleBitmap", type: "uint256" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "setResolver", stateMutability: "nonpayable", inputs: [{ name: "anyId", type: "uint256" }, { name: "resolver", type: "address" }], outputs: [] },
  { type: "function", name: "setSubregistry", stateMutability: "nonpayable", inputs: [{ name: "anyId", type: "uint256" }, { name: "registry", type: "address" }], outputs: [] },
  { type: "function", name: "setParent", stateMutability: "nonpayable", inputs: [{ name: "parent", type: "address" }, { name: "label", type: "string" }], outputs: [] },
  {
    type: "function",
    name: "register",
    stateMutability: "nonpayable",
    inputs: [
      { name: "label", type: "string" },
      { name: "owner", type: "address" },
      { name: "registry", type: "address" },
      { name: "resolver", type: "address" },
      { name: "roleBitmap", type: "uint256" },
      { name: "expiry", type: "uint64" },
    ],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "safeTransferFrom",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "id", type: "uint256" },
      { name: "amount", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
    outputs: [],
  },
  { type: "function", name: "initialize", stateMutability: "nonpayable", inputs: [grantTuple], outputs: [] },
] as const;

export const RESOLVER_ABI = [
  ...eacErrors,
  { type: "function", name: "initialize", stateMutability: "nonpayable", inputs: [grantTuple, { name: "calls", type: "bytes[]" }], outputs: [] },
  { type: "function", name: "setText", stateMutability: "nonpayable", inputs: [{ name: "name", type: "bytes" }, { name: "key", type: "string" }, { name: "value", type: "string" }], outputs: [] },
  { type: "function", name: "setData", stateMutability: "nonpayable", inputs: [{ name: "name", type: "bytes" }, { name: "key", type: "string" }, { name: "value", type: "bytes" }], outputs: [] },
  { type: "function", name: "setAddress", stateMutability: "nonpayable", inputs: [{ name: "name", type: "bytes" }, { name: "coinType", type: "uint256" }, { name: "addressBytes", type: "bytes" }], outputs: [] },
  { type: "function", name: "grantSetterRoles", stateMutability: "nonpayable", inputs: [{ name: "setter", type: "bytes" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "multicall", stateMutability: "nonpayable", inputs: [{ name: "calls", type: "bytes[]" }], outputs: [{ name: "results", type: "bytes[]" }] },
  { type: "function", name: "resolve", stateMutability: "view", inputs: [{ name: "name", type: "bytes" }, { name: "data", type: "bytes" }], outputs: [{ type: "bytes" }] },
  { type: "function", name: "hasRoles", stateMutability: "view", inputs: [{ name: "resource", type: "uint256" }, { name: "roleBitmap", type: "uint256" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "hasRootRoles", stateMutability: "view", inputs: [{ name: "roleBitmap", type: "uint256" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
] as const;

/** Resolver profile selectors used inside resolve(name, data); the node argument is ignored by ENSv2. */
export const PROFILE_ABI = [
  { type: "function", name: "text", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }, { name: "key", type: "string" }], outputs: [{ type: "string" }] },
  { type: "function", name: "addr", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }, { name: "coinType", type: "uint256" }], outputs: [{ type: "bytes" }] },
] as const;

export const FACTORY_ABI = [
  { type: "function", name: "deployProxy", stateMutability: "nonpayable", inputs: [{ name: "implementation", type: "address" }, { name: "salt", type: "uint256" }, { name: "data", type: "bytes" }], outputs: [{ name: "proxy", type: "address" }] },
  { type: "function", name: "predictProxyAddress", stateMutability: "view", inputs: [{ name: "deployer", type: "address" }, { name: "salt", type: "uint256" }], outputs: [{ name: "proxy", type: "address" }] },
] as const;
