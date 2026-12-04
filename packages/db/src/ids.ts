import { monotonicFactory } from "ulid";

/**
 * Prefixed opaque identifiers (docs/techstack.md #14): `<prefix>_<ULID>`.
 * ULIDs sort by creation time, which keeps cursor pagination stable.
 */
export const ID_PREFIXES = {
  user: "usr",
  identity: "idn",
  session: "ses",
  organization: "org",
  project: "proj",
  task: "task",
  event: "evt",
  activity: "act",
  audit: "aud",
  request: "req",
  document: "doc",
  agent: "agt",
  run: "run",
  claim: "clm",
  dependency: "dep",
  message: "msg",
  changeset: "chs",
  snapshot: "snp",
  chat: "cht",
  invitation: "inv",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

const nextUlid = monotonicFactory();

export function newId(kind: IdKind): string {
  return `${ID_PREFIXES[kind]}_${nextUlid()}`;
}

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** True when `value` is a well-formed id of the given kind (used to validate client-supplied ids). */
export function isId(kind: IdKind, value: string): boolean {
  const prefix = `${ID_PREFIXES[kind]}_`;
  return value.startsWith(prefix) && ULID_RE.test(value.slice(prefix.length));
}
