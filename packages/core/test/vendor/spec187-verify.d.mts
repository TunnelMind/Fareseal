// Types for the vendored spec 187 reference verifier (spec187-verify.mjs,
// byte-identical to tunnelmind-spec master ccf6f153
// specs/187-fareseal-paid-receipt-1/contracts/verify.mjs). Test-only.
export const V: string;
export const CTY: string;
export const SUB: string;
export const LABELS: Readonly<{
  request: string;
  payer: string;
  settlement: string;
  response: string;
}>;
export function commitment(
  label: string,
  salt: Uint8Array,
  value: Uint8Array,
): string;
export function hashId(bytes: Uint8Array): string;
export function verifyPaidStatement(
  statement: Uint8Array,
  trustedKeys: {
    kid: string;
    iss: string;
    cty: string;
    alg: string;
    public_key: string;
  }[],
):
  | {
      ok: true;
      iss: string;
      kid: string;
      sub: string;
      payload: Record<string, unknown> & {
        identity: Record<string, unknown>;
        payment: Record<string, unknown>;
        response: { status: number; commitment?: string };
        request_commitment: string;
        quote: Record<string, unknown>;
      };
      leaf_hash: string;
    }
  | { ok: false; code: string };
