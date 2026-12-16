/**
 * Slack routing isolation (MOCKED HTTP — no message is sent anywhere).
 */
import { describe, expect, it } from "vitest";
import { loadConfig, type AccountConfig } from "../../src/config/env";
import { SlackRouter } from "../../src/notifications/router";
import { formatters, regionFlag } from "../../src/notifications/format";
import type { HttpDeps } from "../../src/utils/http";

const HOOK_US = "https://hooks.slack.com/services/T0/BUS/us-secret";
const HOOK_IN = "https://hooks.slack.com/services/T0/BIN/in-secret";

const cfg = loadConfig({
  TOKEN_ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32))),
  SLACK_US_WEBHOOK_URL: HOOK_US,
  PSN_US_REGION: "US",
  PSN_US_LOCALE: "en-US",
  PSN_US_CURRENCY: "USD",
  SLACK_IN_WEBHOOK_URL: HOOK_IN,
  PSN_IN_REGION: "IN",
  PSN_IN_LOCALE: "en-IN",
  PSN_IN_CURRENCY: "INR",
});
const us = cfg.accounts.find((a) => a.key === "us") as AccountConfig;
const india = cfg.accounts.find((a) => a.key === "in") as AccountConfig;

function capture(): HttpDeps & { posts: { url: string; body: string }[] } {
  const posts: { url: string; body: string }[] = [];
  return {
    posts,
    fetch: ((url: string, init: RequestInit) => {
      posts.push({ url, body: typeof init.body === "string" ? init.body : "" });
      return Promise.resolve(new Response("ok", { status: 200 }));
    }) as typeof fetch,
    sleep: () => Promise.resolve(),
    random: () => 0,
  };
}

describe("SlackRouter", () => {
  it("US notifications go only to the US webhook", async () => {
    const http = capture();
    const router = new SlackRouter(cfg.accounts, http);
    await router.deliver({ accountKey: "us", eventKey: "e1", message: { text: "us-event" } });
    expect(http.posts).toHaveLength(1);
    expect(http.posts[0]?.url).toBe(HOOK_US);
    expect(http.posts.some((p) => p.url === HOOK_IN)).toBe(false);
  });

  it("India notifications go only to the India webhook", async () => {
    const http = capture();
    const router = new SlackRouter(cfg.accounts, http);
    await router.deliver({ accountKey: "in", eventKey: "e1", message: { text: "in-event" } });
    expect(http.posts.map((p) => p.url)).toEqual([HOOK_IN]);
  });

  it("interleaved deliveries never cross channels", async () => {
    const http = capture();
    const router = new SlackRouter(cfg.accounts, http);
    for (let i = 0; i < 10; i++) {
      const key = i % 2 === 0 ? "us" : "in";
      await router.deliver({
        accountKey: key,
        eventKey: `e${i}`,
        message: { text: `${key}-${i}` },
      });
    }
    for (const p of http.posts) {
      const text = (JSON.parse(p.body) as { text: string }).text;
      expect(p.url).toBe(text.startsWith("us-") ? HOOK_US : HOOK_IN);
    }
  });

  it("an account without a webhook is not delivered and never falls back to another channel", async () => {
    const http = capture();
    const router = new SlackRouter([us, { ...india, slackWebhookUrl: undefined }], http);
    const res = await router.deliver({ accountKey: "in", eventKey: "e", message: { text: "x" } });
    expect(res).toMatchObject({ ok: false, retryable: false, reason: "no_webhook_for_account" });
    expect(http.posts).toHaveLength(0);
  });

  it("unknown accounts are never delivered", async () => {
    const http = capture();
    const res = await new SlackRouter(cfg.accounts, http).deliver({
      accountKey: "jp",
      eventKey: "e",
      message: { text: "x" },
    });
    expect(res.ok).toBe(false);
    expect(http.posts).toHaveLength(0);
  });

  it("refuses accounts that share a webhook", () => {
    expect(() => new SlackRouter([us, { ...india, slackWebhookUrl: HOOK_US }])).toThrow(
      /shares a Slack webhook/,
    );
  });
});

describe("regional identifiers in notifications", () => {
  it("builds flag emoji from region codes", () => {
    expect(regionFlag("US")).toBe("🇺🇸");
    expect(regionFlag("IN")).toBe("🇮🇳");
  });

  it("puts the region in the header and the push fallback text", () => {
    const ctx = { account: india, timeZone: "Asia/Karachi" };
    const msg = formatters.friendOnline(ctx, {
      player: "Ketly",
      platform: "PS5",
      at: new Date("2026-12-16T14:30:00Z"),
    });
    expect(msg.text.startsWith("[IN]")).toBe(true);
    const header = msg.blocks?.[0] as unknown as { text: { text: string } };
    expect(header.text.text).toBe("🟢 Friend Online · 🇮🇳 IN");
    expect(JSON.stringify(msg.blocks)).toContain("7:30 PM PKT");
  });

  it("hides message previews when disabled", () => {
    const msg = formatters.message(
      { account: us, timeZone: "Asia/Karachi" },
      { from: "Ketly", body: "secret plans", showPreview: false },
    );
    expect(JSON.stringify(msg)).not.toContain("secret plans");
  });

  it("escapes Slack control characters in user-provided text", () => {
    const msg = formatters.friendPlaying(
      { account: us, timeZone: "UTC" },
      { player: "<!channel>", game: "A&B" },
    );
    const body = JSON.stringify(msg.blocks);
    expect(body).not.toContain("<!channel>");
    expect(body).toContain("&lt;!channel&gt;");
  });
});
