/**
 * Strict per-account Slack routing. An account's notifications can only ever be
 * sent to that account's own webhook. There is deliberately no default,
 * fallback, or broadcast webhook: a missing webhook means "not delivered".
 */
import type { AccountConfig } from "../config/env";
import type { HttpDeps } from "../utils/http";
import {
  deliverWithImageFallback,
  SlackWebhook,
  type SlackDeliveryResult,
  type SlackMessage,
} from "../integrations/slack/webhook";

export interface AccountNotification {
  accountKey: string;
  eventKey: string;
  message: SlackMessage;
}

export class SlackRouter {
  private readonly hooks = new Map<string, SlackWebhook>();

  constructor(accounts: readonly AccountConfig[], http?: HttpDeps) {
    const urls = new Set<string>();
    for (const a of accounts) {
      if (!a.slackWebhookUrl) continue;
      if (urls.has(a.slackWebhookUrl)) {
        throw new Error(`Account "${a.key}" shares a Slack webhook with another account`);
      }
      urls.add(a.slackWebhookUrl);
      this.hooks.set(a.key, new SlackWebhook(a.slackWebhookUrl, http));
    }
  }

  hasRoute(accountKey: string): boolean {
    return this.hooks.has(accountKey);
  }

  deliver(n: AccountNotification): Promise<SlackDeliveryResult> {
    const hook = this.hooks.get(n.accountKey);
    if (!hook) {
      return Promise.resolve({ ok: false, retryable: false, reason: "no_webhook_for_account" });
    }
    return deliverWithImageFallback(hook, n.message);
  }
}
