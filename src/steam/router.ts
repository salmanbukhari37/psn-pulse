/**
 * Channel routing for Steam Pulse: wishlist | deals | free → its own webhook.
 * Mirrors the strict PSN router: no default or fallback webhook exists, so a
 * missing webhook means "not delivered" (the outbox retries, then marks dead),
 * and a Steam message can never reach a PSN webhook.
 */
import { SlackWebhook, type SlackDeliveryResult } from "../integrations/slack/webhook";
import type { AccountNotification } from "../notifications/router";
import type { HttpDeps } from "../utils/http";
import type { SteamChannel, SteamConfig } from "./config";

export class SteamRouter {
  private readonly hooks = new Map<string, SlackWebhook>();

  constructor(webhooks: SteamConfig["webhooks"], http?: HttpDeps) {
    const urls = new Set<string>();
    for (const [channel, url] of Object.entries(webhooks)) {
      if (urls.has(url)) throw new Error(`Steam channel "${channel}" shares a Slack webhook`);
      urls.add(url);
      this.hooks.set(channel, new SlackWebhook(url, http));
    }
  }

  hasRoute(channel: SteamChannel): boolean {
    return this.hooks.has(channel);
  }

  /** `accountKey` is the Steam channel name (the outbox column is generic). */
  deliver(n: AccountNotification): Promise<SlackDeliveryResult> {
    const hook = this.hooks.get(n.accountKey);
    if (!hook) {
      return Promise.resolve({ ok: false, retryable: false, reason: "no_webhook_for_channel" });
    }
    return hook.send(n.message);
  }
}
