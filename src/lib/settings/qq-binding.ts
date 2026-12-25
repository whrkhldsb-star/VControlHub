/**
 * Finds out how QQ calls a person: the openid somebody has for a bot is shown nowhere, and only comes with what they
 * send it. The bot listens at QQ's gateway until a message holds the code the settings page shows.
 */
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isRecord } from "@/lib/type-guards";
import { QQ_API, qqAuthorization, requestJson, sendQqMessage, type QqBot } from "./push-transport";
import { getPlatformName } from "./platform-defaults";
import { MASKED_VALUE } from "./schema";
import { getSetting } from "./service";

/** Single chats and groups: the events with what a person sends the bot. */
const CHAT_EVENTS = 1 << 25;
const HELLO = 10, IDENTIFY = 2, HEARTBEAT = 1, INVALID_SESSION = 9;

function gatewayAddress(value: unknown): string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (url?.protocol !== "wss:" || !/(?:^|\.)qq\.com$/.test(url.hostname)) throw new Error("QQ: no gateway address");
  return url.href;
}

/** The sender's openid, or null when nobody sent the code before `signal` ended the wait. */
export async function findQqSender(bot: QqBot, code: string, signal: AbortSignal, connect = (url: string) => new WebSocket(url)): Promise<string | null> {
  const token = await qqAuthorization(bot);
  const { answer } = await requestJson(`${QQ_API}/gateway`, { headers: { Authorization: token } });
  if (signal.aborted) return null;
  const socket = connect(gatewayAddress(answer.url));
  let heartbeat: NodeJS.Timeout | undefined;
  try {
    return await new Promise<string | null>((resolve, reject) => {
      let sequence: number | null = null;
      signal.addEventListener("abort", () => resolve(null), { once: true });
      socket.addEventListener("error", () => reject(new Error("QQ: the connection to the gateway failed")));
      socket.addEventListener("close", (event) => reject(new Error(`QQ: the gateway closed the connection (${event.code})`)));
      socket.addEventListener("message", (event) => {
        const frame: unknown = JSON.parse(String(event.data));
        if (!isRecord(frame)) return;
        if (typeof frame.s === "number") sequence = frame.s;
        const data = isRecord(frame.d) ? frame.d : {};
        if (frame.op === HELLO) {
          socket.send(JSON.stringify({ op: IDENTIFY, d: { token, intents: CHAT_EVENTS, shard: [0, 1], properties: {} } }));
          heartbeat = setInterval(() => socket.send(JSON.stringify({ op: HEARTBEAT, d: sequence })), Number(data.heartbeat_interval) || 40_000);
        } else if (frame.op === INVALID_SESSION) {
          reject(new Error("QQ: the gateway refused the bot"));
        } else if (frame.t === "C2C_MESSAGE_CREATE" && String(data.content).includes(code)) {
          const sender = isRecord(data.author) ? data.author.user_openid : null;
          if (typeof sender === "string" && sender) resolve(sender);
        }
      });
    });
  } finally {
    clearInterval(heartbeat);
    socket.close();
  }
}

/** Shorter than what proxies in front of the hub allow one request. */
const WAIT_MS = 50_000;

/** Waits for the page's code and tells its sender that they are linked. Null: nobody sent it this time. */
export async function linkQqAccount(input: QqBot & { code: string }, signal: AbortSignal): Promise<string | null> {
  const bot = { appId: input.appId, appSecret: input.appSecret === MASKED_VALUE ? await getSetting("qq.appSecret") : input.appSecret.trim() };
  try {
    const openId = await findQqSender(bot, input.code, AbortSignal.any([signal, AbortSignal.timeout(WAIT_MS)]));
    // The answer in the chat is a courtesy: the account is found whether or not it arrives.
    if (openId) await sendQqMessage(bot, openId, { title: t("backend.settings.qqLinked", { app: await getPlatformName() }), text: "" }).catch(() => undefined);
    return openId;
  } catch (error) {
    throw new BusinessError(t("backend.settings.qqLinkFailed", { reason: error instanceof Error ? error.message : String(error) }));
  }
}
