/**
 * Slack Incoming Webhook delivery.
 * https://api.slack.com/messaging/webhooks — responds "ok" on success; errors are
 * plain-text codes such as invalid_payload, no_service, channel_not_found.
 * Slack allows roughly one message per second per webhook; 429 carries Retry-After.
 */
import {
  defaultHttpDeps,
  fetchWithRetry,
  HttpError,
  NetworkError,
  type HttpDeps,
} from "../../utils/http";
import { registerSecret, SafeError } from "../../security/redact";

export interface SlackBlock {
  type: string;
  [key: string]: unknown;
}

export interface SlackMessage {
  /** Fallback text: shown in the iPhone push notification and in clients without blocks. */
  text: string;
  blocks?: SlackBlock[];
  unfurl_links?: boolean;
  unfurl_media?: boolean;
}

export type SlackDeliveryResult =
  { ok: true } | { ok: false; retryable: boolean; reason: string; retryAfterMs?: number };

const PERMANENT_REASONS = new Set([
  "invalid_payload",
  "invalid_token",
  "no_service",
  "no_service_id",
  "no_team",
  "team_disabled",
  "channel_not_found",
  "channel_is_archived",
  "action_prohibited",
  "posting_to_general_channel_denied",
  "too_many_attachments",
  "no_text",
]);

export class SlackWebhook {
  private readonly http: HttpDeps;

  constructor(
    private readonly url: string,
    http?: HttpDeps,
  ) {
    if (!/^https:\/\/hooks\.slack\.com\//.test(url)) {
      throw new SafeError("Slack webhook URL must start with https://hooks.slack.com/");
    }
    registerSecret(url);
    this.http = http ?? defaultHttpDeps();
  }

  async send(message: SlackMessage): Promise<SlackDeliveryResult> {
    let res: Response;
    try {
      res = await fetchWithRetry(
        this.url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ unfurl_links: false, unfurl_media: false, ...message }),
        },
        { maxAttempts: 2, timeoutMs: 10_000, maxRetryAfterMs: 5_000 },
        this.http,
      );
    } catch (err) {
      if (err instanceof HttpError) {
        return {
          ok: false,
          retryable: true,
          reason: `http_${err.status}`,
          ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
        };
      }
      if (err instanceof NetworkError) return { ok: false, retryable: true, reason: "network" };
      throw err;
    }

    const body = (await res.text()).trim().slice(0, 100);
    if (res.ok) return { ok: true };
    const reason = /^[a-z_]+$/.test(body) ? body : `http_${res.status}`;
    return { ok: false, retryable: !PERMANENT_REASONS.has(reason) && res.status >= 500, reason };
  }
}

const isImage = (b: unknown): boolean => (b as SlackBlock | undefined)?.type === "image";

/**
 * Slack rejects a whole message when it cannot load an image. Losing the picture is
 * better than losing the notification, so retry once without images.
 */
export async function deliverWithImageFallback(
  hook: SlackWebhook,
  message: SlackMessage,
): Promise<SlackDeliveryResult> {
  const result = await hook.send(message);
  if (
    result.ok ||
    result.retryable ||
    !message.blocks?.some((b) => isImage(b) || isImage(b.accessory))
  ) {
    return result;
  }
  const blocks = message.blocks
    .filter((b) => !isImage(b))
    .map((b) => (isImage(b.accessory) ? { ...b, accessory: undefined } : b));
  return hook.send({ ...message, blocks });
}
