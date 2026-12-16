import { describe, expect, it } from "vitest";
import { checkAccountRegion, decodeJwtClaims } from "../../src/auth/jwt-claims";

const b64url = (o: object) =>
  btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jwt = (claims: object) => `${b64url({ alg: "RS256" })}.${b64url(claims)}.sig`;

describe("JWT region check", () => {
  it("decodes claims", () => {
    expect(decodeJwtClaims(jwt({ legal_country: "IN" }))).toEqual({ legal_country: "IN" });
    expect(decodeJwtClaims("not-a-jwt")).toBeNull();
  });

  it("matches the configured region", () => {
    expect(checkAccountRegion(jwt({ legal_country: "US" }), "US")).toEqual({
      status: "match",
      legalCountry: "US",
    });
  });

  it("detects an NPSSO configured under the wrong account", () => {
    expect(checkAccountRegion(jwt({ legal_country: "US" }), "IN")).toEqual({
      status: "mismatch",
      legalCountry: "US",
      configured: "IN",
    });
  });

  it("is unknown when the claim is missing", () => {
    expect(checkAccountRegion(jwt({}), "US")).toEqual({ status: "unknown" });
  });
});
