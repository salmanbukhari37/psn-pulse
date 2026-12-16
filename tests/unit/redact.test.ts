import { afterEach, describe, expect, it } from "vitest";
import {
  clearRegisteredSecrets,
  redact,
  redactValue,
  registerSecret,
  SafeError,
} from "../../src/security/redact";

afterEach(() => {
  clearRegisteredSecrets();
});

describe("redact", () => {
  it("scrubs registered secret values anywhere", () => {
    registerSecret("supersecretnpssovalue1234567890");
    expect(redact("cookie npsso=supersecretnpssovalue1234567890; x")).not.toContain("supersecret");
  });

  it("scrubs Slack webhook URLs", () => {
    const out = redact("posting to https://hooks.slack.com/services/T000/B000/XXXXXXXX failed");
    expect(out).not.toContain("T000/B000");
    expect(out).toContain("[REDACTED]");
  });

  it("scrubs bearer tokens, JWTs and OAuth codes", () => {
    expect(redact("Authorization: Bearer abcdefghijklmnop")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(redact("token eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2lnbmF0dXJlX3h4")).not.toContain("eyJ");
    expect(redact("redirect://x?code=v3.ABCDEF&cid=1")).toBe("redirect://x?code=[REDACTED]&cid=1");
  });

  it("scrubs sensitive key/value pairs", () => {
    expect(redact('{"refresh_token":"abc123456789"}')).not.toContain("abc123456789");
    expect(redact("npsso=abcdefghijkl")).toBe("npsso=[REDACTED]");
  });

  it("redacts sensitive object keys structurally", () => {
    expect(redactValue({ accessToken: "x", nested: { webhookUrl: "y", ok: 1 } })).toEqual({
      accessToken: "[REDACTED]",
      nested: { webhookUrl: "[REDACTED]", ok: 1 },
    });
  });

  it("SafeError messages are redacted at construction", () => {
    registerSecret("my-very-secret-token");
    expect(new SafeError("failed with my-very-secret-token").message).toBe(
      "failed with [REDACTED]",
    );
  });
});
