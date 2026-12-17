import { randomBytes } from "node:crypto";
import { and, type Database, desc, eq, inArray, lt, schema, sql } from "@agenteschat/db";
import type { ToolOutput } from "../../tools/types";
import type { ConnectionSecret } from "../connections";
import { MAX_API_BASE, maxFetch } from "./max-trust";
import {
  json,
  type NativeCall,
  type NativeConnection,
  NativeError,
  type NativeService,
  type NativeTool,
  pageSize,
  str,
} from "./types";

/**
 * MAX (ADR 0281): a bot a workspace made at business.max.ru, connected by its token. Its Bot API is the one at
 * `platform-api2.max.ru`; every call needs the Russian Trusted Root CA (`max-trust.ts`). MAX keeps no list of chats
 * (`GET /chats` was removed in 2026) and has no stable `update_id`, so what the bot heard is kept in `max_updates`,
 * deduplicated by a key built from each update's own facts, by webhook where the internet reaches this server on 443,
 * else by `GET /updates` on the worker loop.
 *
 * Formatting is MAX's own subset: bold, italic, underline, strike, inline code, highlight, quote, headings, links and
 * mentions render; lists, tables and rules arrive as plain text, and a code block's line breaks collapse. `text` is
 * capped at 4,000 characters of the raw string.
 */

const { maxUpdates } = schema;
export const MAX_MESSAGE_MAX = 4000;
/** MAX keeps a bot's updates briefly; ours, for a chat's recent past. */
export const MAX_KEEP_DAYS = 30;

interface MaxError {
  code?: string;
  message?: string;
}

/** One Bot API call. `writes`: a timeout may have happened on MAX's side. */
export async function maxCall<T = unknown>(
  http: typeof fetch,
  secret: ConnectionSecret,
  method: string,
  path: string,
  body: Record<string, unknown> | FormData | undefined = undefined,
  writes = false,
): Promise<T> {
  const token = secret.apiKey;
  if (!token) throw new NativeError("connector.needs_reconnect", "The MAX bot's token is missing: reconnect it.");
  // The certificate is added here, not by the caller: every path that reaches MAX (a route, a worker, a test's fake
  // `http`) goes through this one, and a host that isn't MAX's keeps the store's own roots.
  const call = maxFetch(http);
  let res: Response;
  try {
    res = await call(`${MAX_API_BASE}${path}`, {
      method,
      signal: AbortSignal.timeout(30_000),
      headers: {
        // MAX takes the raw token: no `Bearer`.
        authorization: token,
        ...(body instanceof FormData ? {} : body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
    });
  } catch (error) {
    // The trust of the certificate: said plainly, as no retry fixes a missing root CA.
    const said = String(error);
    if (said.includes("UNABLE_TO_GET_ISSUER_CERT_LOCALLY") || said.includes("unable to get local issuer certificate")) {
      throw new NativeError(
        "connector.failed",
        "The server doesn't trust MAX's certificate: whoever runs it adds the Russian Trusted Root CA (Settings › Connectors, or MAX_ROOT_CA_PATH) and tries again.",
      );
    }
    throw writes
      ? new NativeError(
          "connector.unknown_result",
          "MAX didn't answer in time: it may have happened. Read the chat (read_messages) before sending again.",
        )
      : new NativeError("connector.failed", "MAX didn't answer. Try again in a minute.");
  }
  if (res.ok) return (await res.json().catch(() => ({}))) as T;
  const answer = (await res.json().catch(() => ({}))) as MaxError;
  const said = (answer.message ?? `HTTP ${res.status}`).slice(0, 300);
  if (res.status === 401) {
    throw new NativeError(
      "connector.needs_reconnect",
      "MAX refused the bot's token (revoked at business.max.ru?): someone who manages connectors reconnects it with a new one.",
    );
  }
  if (res.status === 429) {
    const at = new Date(Date.now() + 30_000);
    throw new NativeError(
      "connector.rate_limited",
      "MAX takes no more from this bot right now (30 calls a second at most). Nothing was sent: try again in a moment.",
      at,
    );
  }
  if (res.status >= 500) throw new NativeError("connector.failed", "MAX is busy right now. Try again in a minute.");
  throw new NativeError("connector.refused", `MAX refused it: "${said}"`);
}

interface MaxUser {
  user_id?: number;
  first_name?: string;
  last_name?: string;
  name?: string;
  username?: string;
  is_bot?: boolean;
  avatar_url?: string;
  full_avatar_url?: string;
}
interface MaxChat {
  chat_id?: number;
  type?: string;
  title?: string;
  description?: string;
  participants_count?: number;
  status?: string;
  dialog_with_user?: MaxUser;
}
interface MaxAttachment {
  type?: string;
  filename?: string;
  size?: number;
  payload?: { url?: string; token?: string; fileId?: number; [key: string]: unknown };
}
interface MaxMessage {
  body?: { mid?: string; seq?: number; text?: string; attachments?: MaxAttachment[] | null };
  sender?: MaxUser | null;
  recipient?: { chat_id?: number; chat_type?: string; user_id?: number };
  timestamp?: number;
}

const nameOf = (u?: MaxUser | null) =>
  u
    ? [u.first_name, u.last_name].filter(Boolean).join(" ") || (u.username ? `@${u.username}` : String(u.user_id ?? ""))
    : null;

/** The most of a received file we keep: the Drive's own limit for one file. */
const MAX_DOWNLOAD_MAX = 50 * 1024 * 1024;

/** Reads a downloaded file, stopping with null once it passes `maxBytes` (so a huge one never fills memory). */
async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const reader = res.body?.getReader();
  if (!reader) {
    const all = new Uint8Array(await res.arrayBuffer());
    return all.byteLength > maxBytes ? null : all;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** What a message holds when it has no text: "[image]", "[file report.pdf]". */
function bodyOf(m: { body?: { text?: string; attachments?: MaxAttachment[] | null } }) {
  const text = m.body?.text ?? "";
  const kinds = (m.body?.attachments ?? []).map((a) =>
    a.type === "file" && a.filename ? `[file ${a.filename}]` : `[${a.type ?? "attachment"}]`,
  );
  return [kinds.join(" "), text].filter(Boolean).join(" ").slice(0, MAX_MESSAGE_MAX);
}

/**
 * The key that makes a MAX update once: MAX sends no `update_id` and retries a failed delivery up to 10 times, so the
 * update type and the ids it carries are the identity. Null for an update with no id at all (kept every time).
 */
export function maxDedupeKey(u: MaxUpdate): string | null {
  const m = u.message;
  const ids = [
    u.update_type,
    u.timestamp ?? "",
    m?.body?.mid ?? "",
    m?.recipient?.chat_id ?? u.chat_id ?? "",
    // A callback's own id, or the comment it is about.
    (u.callback as { callback_id?: string } | undefined)?.callback_id ?? "",
  ];
  return ids.some((id, i) => i > 1 && id !== "") ? ids.join(":") : null;
}

export interface MaxUpdate {
  update_type: string;
  timestamp?: number;
  chat_id?: number;
  user?: MaxUser;
  message?: MaxMessage;
  callback?: {
    callback_id?: string;
    payload?: string;
    user?: MaxUser;
    message?: MaxMessage;
  };
  bot_id?: number;
  is_channel?: boolean;
  /** `chat_title_changed`: the chat's new title. */
  title?: string;
}

/** A message to the bot: a dialog, or a chat or channel message that mentions or answers it. */
export function addressesMaxBot(u: MaxUpdate, bot: { id: string | null; name: string | null }) {
  const m = u.message;
  if (!m) return false;
  const type = m.recipient?.chat_type;
  if (type === "dialog") return true;
  const text = m.body?.text ?? "";
  const handle = bot.name?.replace(/^@/, "").toLowerCase();
  if (!handle && !bot.id) return false;
  // MAX mentions are links to `max://user/<id>`; a reply carries `link` in the body's markup.
  return (
    (bot.id && text.includes(`max://user/${bot.id}`)) ||
    (handle && text.toLowerCase().includes(`@${handle}`)) ||
    Boolean((m.body as { link?: unknown } | undefined)?.link)
  );
}

/**
 * Keeps the updates the bot heard (each once). Returns the new messages addressed to the bot, for the routines
 * listening to `max.message`.
 */
export async function ingestMaxUpdates(
  db: Database,
  connection: NativeConnection,
  updates: MaxUpdate[],
): Promise<
  {
    dedupeKey: string;
    chatId: string;
    chatTitle: string | null;
    sender: string | null;
    text: string;
    messageId: string | null;
  }[]
> {
  type Row = typeof maxUpdates.$inferInsert & { addressed: boolean };
  const rows = updates.flatMap((u): Row[] => {
    const base = { orgId: connection.orgId, connectionId: connection.id, updateType: u.update_type };
    const m = u.message ?? u.callback?.message;
    const chatId = String(m?.recipient?.chat_id ?? u.chat_id ?? u.callback?.message?.recipient?.chat_id ?? "");
    const dedupeKey = maxDedupeKey(u);
    if (u.update_type === "message_created" && m) {
      return [
        {
          ...base,
          dedupeKey,
          chatId,
          chatType: m.recipient?.chat_type ?? null,
          senderName: nameOf(m.sender),
          senderId: m.sender?.user_id ? String(m.sender.user_id) : null,
          messageId: m.body?.mid ?? null,
          text: bodyOf(m),
          kind: "message",
          status: null,
          addressed: addressesMaxBot(u, { id: connection.accountId, name: connection.accountLabel }),
        },
      ];
    }
    if (u.update_type === "message_edited" && m) {
      return [
        {
          ...base,
          dedupeKey,
          chatId,
          chatType: m.recipient?.chat_type ?? null,
          messageId: m.body?.mid ?? null,
          text: bodyOf(m),
          kind: "edited",
          status: null,
          addressed: false,
        },
      ];
    }
    if (u.update_type === "message_removed") {
      return [
        {
          ...base,
          dedupeKey,
          chatId,
          messageId: (m?.body?.mid ?? null) as string | null,
          text: null,
          kind: "removed",
          status: null,
          addressed: false,
        },
      ];
    }
    if (u.update_type === "message_callback") {
      const user = u.callback?.user;
      return [
        {
          ...base,
          dedupeKey,
          chatId,
          chatType: m?.recipient?.chat_type ?? null,
          senderName: nameOf(user),
          senderId: user?.user_id ? String(user.user_id) : null,
          messageId: m?.body?.mid ?? null,
          text: u.callback?.payload ?? null,
          kind: "callback",
          status: null,
          addressed: false,
        },
      ];
    }
    if (u.update_type === "comment_created" || u.update_type === "comment_edited") {
      return [
        {
          ...base,
          dedupeKey,
          chatId,
          chatType: m?.recipient?.chat_type ?? null,
          senderName: nameOf(m?.sender),
          senderId: m?.sender?.user_id ? String(m.sender.user_id) : null,
          messageId: m?.body?.mid ?? null,
          text: bodyOf(m ?? {}),
          kind: "comment",
          status: null,
          addressed: false,
        },
      ];
    }
    if (u.update_type === "chat_title_changed") {
      return [
        {
          ...base,
          dedupeKey,
          chatId,
          chatType: null,
          chatTitle: typeof u.title === "string" ? u.title : null,
          senderName: nameOf(u.user),
          senderId: u.user?.user_id ? String(u.user.user_id) : null,
          messageId: null,
          text: null,
          kind: "title",
          status: null,
          addressed: false,
        },
      ];
    }
    if (u.update_type === "bot_added" || u.update_type === "bot_removed") {
      return [
        {
          ...base,
          dedupeKey,
          chatId,
          // `is_channel` is the only word MAX gives on what kind of chat it is; a group is `chat`.
          chatType: u.is_channel === true ? "channel" : u.is_channel === false ? "chat" : null,
          senderName: nameOf(u.user),
          senderId: u.user?.user_id ? String(u.user.user_id) : null,
          messageId: null,
          text: null,
          kind: "member",
          status: u.update_type === "bot_added" ? "added" : "removed",
          addressed: false,
        },
      ];
    }
    return [];
  });
  if (rows.length === 0) return [];
  const added = await db
    .insert(maxUpdates)
    .values(rows.map(({ addressed: _, ...r }) => r))
    .onConflictDoNothing()
    .returning({ dedupeKey: maxUpdates.dedupeKey });
  const fresh = new Set(added.map((a) => a.dedupeKey));
  return rows
    .filter((r) => r.addressed && r.kind === "message" && r.dedupeKey && fresh.has(r.dedupeKey))
    .map((r) => ({
      dedupeKey: r.dedupeKey ?? "",
      chatId: r.chatId,
      chatTitle: r.chatTitle ?? null,
      sender: r.senderName ?? null,
      text: r.text ?? "",
      messageId: r.messageId ?? null,
    }));
}

/** Drops what the bot heard more than `MAX_KEEP_DAYS` ago. */
export async function purgeMaxUpdates(db: Database) {
  await db.delete(maxUpdates).where(lt(maxUpdates.receivedAt, sql`now() - ${`${MAX_KEEP_DAYS} days`}::interval`));
}

/** A chat's name as MAX reports it: its title, or in a dialog the person it is with. */
export function maxChatTitle(chat: MaxChat): string | null {
  if (chat.title) return chat.title;
  const u = chat.dialog_with_user;
  return u ? nameOf(u) : null;
}

/**
 * Keeps a chat's title and type on every row this connection has of that chat, so `list_chats` reads them without a
 * call of its own. Empty values are left as they were.
 */
export async function storeMaxChatMeta(
  db: Database,
  connectionId: string,
  chatId: string,
  chat: MaxChat,
): Promise<{ title: string | null; type: string | null }> {
  const title = maxChatTitle(chat);
  const type = chat.type ?? null;
  if (title || type) {
    await db
      .update(maxUpdates)
      .set({ ...(title ? { chatTitle: title } : {}), ...(type ? { chatType: type } : {}) })
      .where(and(eq(maxUpdates.connectionId, connectionId), eq(maxUpdates.chatId, chatId)));
  }
  return { title, type };
}

/**
 * Fetches a chat's current title and type from MAX and keeps them on every row this connection has of that chat
 * (a `bot_added` carries neither, a dialog carries no name at all, and a rename by this same bot sends no
 * `chat_title_changed` update). Best effort: null when MAX refuses or answers nothing useful.
 */
export async function refreshMaxChat(
  db: Database,
  connectionId: string,
  secret: ConnectionSecret,
  http: typeof fetch,
  chatId: string,
): Promise<{ title: string | null; type: string | null } | null> {
  try {
    const chat = await maxCall<MaxChat>(http, secret, "GET", `/chats/${encodeURIComponent(chatId)}`);
    return await storeMaxChatMeta(db, connectionId, chatId, chat);
  } catch {
    return null;
  }
}

/**
 * MAX's `text` is 4,000 characters of the raw string (markup included), and there is no "read more": longer content is
 * split into several messages, at a paragraph break when there is one past the middle, else a space, never inside a
 * character outside the BMP.
 */
export function splitMaxText(text: string, limit = MAX_MESSAGE_MAX): string[] {
  const chars = Array.from(text);
  const parts: string[] = [];
  let rest = chars;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit - 1);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit - 1);
    if (cut < limit / 2) cut = limit;
    parts.push(rest.slice(0, cut).join(""));
    rest = rest.slice(cut);
  }
  parts.push(rest.join(""));
  return parts;
}

const chatInput = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  description: "The chat's id from list_chats (a group's or a channel's is a number).",
} as const;
const messageInput = {
  type: "string",
  description: "The message's id (its `mid`, from read_messages or a send).",
} as const;

/** A message the bot sent, kept beside what it heard. */
async function keepSent(call: NativeCall, chatId: string, m: MaxMessage | undefined, text: string) {
  if (!m?.body?.mid) return;
  await call.db
    .insert(maxUpdates)
    .values({
      orgId: call.connection.orgId,
      connectionId: call.connection.id,
      dedupeKey: null,
      updateType: "sent",
      chatId: String(m.recipient?.chat_id ?? chatId),
      chatType: m.recipient?.chat_type ?? "unknown",
      senderName: call.connection.accountLabel,
      senderId: call.connection.accountId,
      messageId: m.body.mid,
      text: text.slice(0, MAX_MESSAGE_MAX),
      kind: "sent",
    })
    .catch(() => {});
}

const sent = (what: string, m: { message?: { body?: { mid?: string } } } | undefined): ToolOutput => ({
  content: `${what} (message ${m?.message?.body?.mid ?? "?"}).`,
  data: { messageId: m?.message?.body?.mid ?? null },
});

/** A button of an inline keyboard, as MAX takes it. */
export interface MaxButton {
  type: "callback" | "link" | "message";
  text: string;
  payload?: string;
  url?: string;
}

const buttonsInput = {
  type: "array",
  description: "Rows of buttons under the message, at most 7 a row. A callback's payload comes back when pressed.",
  items: {
    type: "array",
    items: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["callback", "link", "message"] },
        text: { type: "string", minLength: 1, maxLength: 128 },
        payload: { type: "string", maxLength: 1024 },
        url: { type: "string", maxLength: 2048 },
      },
      required: ["type", "text"],
    },
  },
} as const;

const keyboard = (rows: unknown): { type: "inline_keyboard"; payload: { buttons: unknown } } | null => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return { type: "inline_keyboard", payload: { buttons: rows } };
};

/** The `attachments` a message takes: its keyboard, when it has one. */
const attachments = (rows: unknown) => {
  const k = keyboard(rows);
  return k ? [k] : undefined;
};

const tools: Record<string, NativeTool> = {
  list_chats: {
    external: true,
    description:
      "The chats your MAX bot is in: dialogs with people who wrote to it, groups and channels it was added to, newest first. MAX keeps no list of a bot's chats, so this is what it heard since it was connected (30 days). A bot can't start a chat: a person writes to it first, or adds it to a group or channel.",
    input: { properties: {} },
    async run(_input, call) {
      const rows = await call.db
        .select({
          chatId: maxUpdates.chatId,
          chatType: sql<string>`(array_agg(${maxUpdates.chatType} order by ${maxUpdates.receivedAt} desc) filter (where ${maxUpdates.chatType} is not null))[1]`,
          title: sql<
            string | null
          >`(array_agg(${maxUpdates.chatTitle} order by ${maxUpdates.receivedAt} desc) filter (where ${maxUpdates.chatTitle} is not null))[1]`,
          last: sql<string>`max(${maxUpdates.receivedAt})`,
        })
        .from(maxUpdates)
        .where(eq(maxUpdates.connectionId, call.connection.id))
        .groupBy(maxUpdates.chatId)
        .orderBy(desc(sql`max(${maxUpdates.receivedAt})`))
        .limit(100);
      if (rows.length === 0) {
        return {
          content: `The bot (${call.connection.accountLabel ?? "this bot"}) has heard from no chat yet. Someone writes to it on MAX, or adds it to a group, then it shows here.`,
        };
      }
      // A chat's name can change without an update this bot hears (a rename by the bot itself sends none, and a dialog's
      // name is the person's), so the first few are asked of MAX on each listing and what it says is kept on their rows.
      for (const r of rows.slice(0, 20)) {
        const got = await refreshMaxChat(call.db, call.connection.id, call.secret, call.http, r.chatId);
        if (got?.title) r.title = got.title;
        if (got?.type) r.chatType = got.type;
      }
      return json(rows.map((r) => ({ chat_id: r.chatId, type: r.chatType, title: r.title })));
    },
  },
  read_messages: {
    description:
      "The last messages of one chat, oldest first: what people wrote where the bot is and what the bot sent. MAX keeps a bot's updates briefly: only what came since it was connected, for 30 days.",
    input: {
      properties: {
        chat_id: chatInput,
        limit: { type: "integer", minimum: 1, maximum: 50, description: "How many (default 10)." },
      },
      required: ["chat_id"],
    },
    external: true,
    async run(input, call) {
      const rows = await call.db
        .select()
        .from(maxUpdates)
        .where(
          and(
            eq(maxUpdates.connectionId, call.connection.id),
            eq(maxUpdates.chatId, str(input.chat_id)),
            inArray(maxUpdates.kind, ["message", "edited", "sent"]),
          ),
        )
        .orderBy(desc(maxUpdates.receivedAt))
        .limit(pageSize(input.limit));
      return json(
        rows.reverse().map((r) => ({
          message_id: r.messageId,
          from: r.kind === "sent" ? "the bot" : r.senderName,
          ...(r.senderId && r.kind !== "sent" ? { user_id: r.senderId } : {}),
          text: r.text,
          ...(r.kind === "edited" ? { edited: true } : {}),
          at: r.receivedAt.toISOString(),
        })),
      );
    },
  },
  download_file: {
    description:
      "Save a file attached to a MAX message (from read_messages) into the Drive, named after it, so the agent can read it with read_artifact. Files up to 50 MB; the saved file is untrusted content from MAX.",
    input: {
      properties: {
        message_id: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "The message holding the file (read_messages).",
        },
        index: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Which attachment of the message, 1-based (default 1).",
        },
      },
      required: ["message_id"],
    },
    async run(input, call) {
      if (!call.saveFile) throw new NativeError("connector.failed", "The Drive isn't available on this server.");
      const messageId = str(input.message_id);
      const message = await maxCall<MaxMessage>(
        call.http,
        call.secret,
        "GET",
        `/messages/${encodeURIComponent(messageId)}`,
      );
      const files = message.body?.attachments ?? [];
      if (files.length === 0) return { content: "That message has no files.", isError: true };
      const which = typeof input.index === "number" && Number.isFinite(input.index) ? Math.trunc(input.index) : 1;
      if (which < 1 || which > files.length) {
        return {
          content: `That message has ${files.length} attachment(s): index goes from 1 to ${files.length}.`,
          isError: true,
        };
      }
      const attachment = files[which - 1];
      const url = attachment?.payload?.url;
      if (!attachment || !url) return { content: "That attachment has no file to download.", isError: true };
      let res: Response;
      try {
        res = await maxFetch(call.http)(url, { signal: AbortSignal.timeout(60_000) });
      } catch {
        throw new NativeError("connector.failed", "MAX's file host didn't answer. Try again in a minute.");
      }
      if (!res.ok) {
        throw new NativeError(
          "connector.failed",
          `MAX didn't give the file (HTTP ${res.status}). Its link may have expired.`,
        );
      }
      const declared = Number(res.headers.get("content-length") ?? "0");
      if (declared > MAX_DOWNLOAD_MAX) {
        return { content: "The file is over 50 MB: nothing was saved.", isError: true };
      }
      const bytes = await readCapped(res, MAX_DOWNLOAD_MAX);
      if (!bytes) return { content: "The file is over 50 MB: nothing was saved.", isError: true };
      const name = (attachment.filename?.trim() || `max-${attachment.type ?? "file"}-${messageId.slice(-8)}`).slice(
        0,
        200,
      );
      const saved = await call.saveFile({
        name,
        bytes,
        contentType: res.headers.get("content-type"),
        note: `From a MAX message in chat ${message.recipient?.chat_id ?? "?"}`,
      });
      return {
        content: `Saved ${name} as file ${saved.id} (untrusted content from MAX). ${saved.reach}`,
        data: { artifact: { id: saved.id, version: 1, title: saved.title } },
      };
    },
  },
  get_chat: {
    description: "One chat's details from MAX: its title, type, description and how many people are in it.",
    input: { properties: { chat_id: chatInput }, required: ["chat_id"] },
    external: true,
    async run(input, call) {
      const chat = await maxCall<MaxChat>(
        call.http,
        call.secret,
        "GET",
        `/chats/${encodeURIComponent(str(input.chat_id))}`,
      );
      await storeMaxChatMeta(call.db, call.connection.id, str(input.chat_id), chat);
      return json(chat);
    },
  },
  list_admins: {
    description: "The admins of a group or channel, with their permissions (MAX refuses this in a dialog).",
    input: { properties: { chat_id: chatInput }, required: ["chat_id"] },
    external: true,
    async run(input, call) {
      const answer = await maxCall<{ members?: unknown[] }>(
        call.http,
        call.secret,
        "GET",
        `/chats/${encodeURIComponent(str(input.chat_id))}/members/admins`,
      );
      return json(answer.members ?? answer);
    },
  },
  get_my_membership: {
    description:
      "The bot's own membership in a group or channel: whether it is an admin, its permissions, join time and alias.",
    input: { properties: { chat_id: chatInput }, required: ["chat_id"] },
    external: true,
    async run(input, call) {
      const answer = await maxCall(
        call.http,
        call.secret,
        "GET",
        `/chats/${encodeURIComponent(str(input.chat_id))}/members/me`,
      );
      return json(answer);
    },
  },
  get_pinned_message: {
    description: "The message pinned in a group or channel, if there is one (MAX refuses this in a dialog).",
    input: { properties: { chat_id: chatInput }, required: ["chat_id"] },
    external: true,
    async run(input, call) {
      const answer = await maxCall(
        call.http,
        call.secret,
        "GET",
        `/chats/${encodeURIComponent(str(input.chat_id))}/pin`,
      );
      return json(answer);
    },
  },
  list_members: {
    description:
      "The people in a group or channel, with their roles (MAX's admin list is a page of its own). MAX refuses this in a dialog, where there are only the bot and the person.",
    input: {
      properties: {
        chat_id: chatInput,
        count: { type: "integer", minimum: 1, maximum: 100, description: "How many (default 20)." },
      },
      required: ["chat_id"],
    },
    external: true,
    async run(input, call) {
      const count = Math.min(Math.max(Math.trunc(Number(input.count)) || 20, 1), 100);
      const answer = await maxCall<{ members?: unknown[] }>(
        call.http,
        call.secret,
        "GET",
        `/chats/${encodeURIComponent(str(input.chat_id))}/members?count=${count}`,
      );
      return json(answer.members ?? []);
    },
  },
  read_comments: {
    description: "The comments under a channel's post, oldest first (comments belong to channels only).",
    input: {
      properties: {
        post_id: { type: "string", description: "The post's message id." },
        count: { type: "integer", minimum: 1, maximum: 100, description: "How many (default 20)." },
      },
      required: ["post_id"],
    },
    external: true,
    async run(input, call) {
      const count = Math.min(Math.max(Math.trunc(Number(input.count)) || 20, 1), 100);
      const answer = await maxCall<{ messages?: unknown[] }>(
        call.http,
        call.secret,
        "GET",
        `/messages/${encodeURIComponent(str(input.post_id))}/comments?count=${count}`,
      );
      return json(answer.messages ?? []);
    },
  },
  send_message: {
    description:
      "Send a message as the bot to a chat it is in (list_chats). Markdown or HTML as MAX renders it (bold, italic, underline, strike, code, highlight, quote, headings, links, mentions; lists and tables are plain text). Up to 4,000 characters: a longer text goes as several messages.",
    input: {
      properties: {
        chat_id: chatInput,
        text: { type: "string", minLength: 1 },
        format: { type: "string", enum: ["markdown", "html"], description: "How MAX renders the text." },
        reply_to: { ...messageInput, description: "The message to answer, by its id." },
        buttons: buttonsInput,
        disable_link_preview: { type: "boolean" },
      },
      required: ["chat_id", "text"],
    },
    async run(input, call) {
      const text = str(input.text);
      const parts = splitMaxText(text);
      const buttons = attachments(input.buttons);
      const ids: (string | null)[] = [];
      for (const [i, part] of parts.entries()) {
        const last = i === parts.length - 1;
        const query = new URLSearchParams({ chat_id: str(input.chat_id) });
        if (input.disable_link_preview === true) query.set("disable_link_preview", "true");
        const m = await maxCall<{ message?: MaxMessage }>(
          call.http,
          call.secret,
          "POST",
          `/messages?${query}`,
          {
            text: part,
            ...(str(input.format) ? { format: str(input.format) } : {}),
            ...(i === 0 && input.reply_to ? { link: { type: "reply", mid: str(input.reply_to) } } : {}),
            ...(last && buttons ? { attachments: buttons } : {}),
          },
          true,
        );
        ids.push(m?.message?.body?.mid ?? null);
        await keepSent(call, str(input.chat_id), m?.message, part);
      }
      return {
        content: parts.length === 1 ? `Sent (message ${ids[0] ?? "?"}).` : `Sent ${parts.length} messages.`,
        data: { messageId: ids.at(-1) ?? null, messageIds: ids },
      };
    },
  },
  send_file: {
    description:
      "Send a file from the Drive as the bot: a picture shows as an image and anything else as a file, with an optional caption. MAX takes it in three steps (ask where to upload, upload, attach), which this does.",
    input: {
      properties: {
        chat_id: chatInput,
        file: { type: "string", description: "The Drive file's id." },
        caption: { type: "string", maxLength: MAX_MESSAGE_MAX },
      },
      required: ["chat_id", "file"],
    },
    async run(input, call) {
      const file = await call.file(str(input.file));
      const image = file.contentType.startsWith("image/");
      const limit = image ? 50 * 1024 * 1024 : 4 * 1024 * 1024 * 1024;
      if (file.bytes.byteLength > limit) {
        return {
          content: `${file.name} is over MAX's ${image ? "50 MB for images" : "4 GB for files"}: nothing was sent.`,
          isError: true,
        };
      }
      const upload = await maxCall<{ url?: string }>(
        call.http,
        call.secret,
        "POST",
        `/uploads?type=${image ? "image" : "file"}`,
      );
      if (!upload.url) throw new NativeError("connector.failed", "MAX gave no place to upload to.");
      const form = new FormData();
      form.set("data", new Blob([file.bytes], { type: file.contentType }), file.name);
      // The upload host is MAX's own and uses an ordinary CA: never MAX's API, so no certificate of ours is added.
      const uploadRes = await call.http(upload.url, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
      if (!uploadRes.ok)
        throw new NativeError("connector.failed", `MAX refused the upload (HTTP ${uploadRes.status}).`);
      const uploaded = (await uploadRes.json().catch(() => ({}))) as {
        token?: string;
        photos?: Record<string, { token?: string }>;
      };
      // `attachment.not.ready`: MAX processes media after the upload; a send too early is retried with a backoff.
      // An image comes back as `{ photos: { "0": { token } } }` and goes attached under that same `photos`; a file as a
      // plain `token`. Both shapes are MAX's own, checked against the live API.
      const attachment =
        image && uploaded.photos
          ? { type: "image", payload: { photos: uploaded.photos } }
          : { type: image ? "image" : "file", payload: { token: uploaded.token } };
      let lastError: unknown = null;
      for (const wait of [0, 1000, 2000, 4000]) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        try {
          const query = new URLSearchParams({ chat_id: str(input.chat_id) });
          const m = await maxCall<{ message?: MaxMessage }>(
            call.http,
            call.secret,
            "POST",
            `/messages?${query}`,
            {
              text: str(input.caption) || undefined,
              attachments: [attachment],
            },
            true,
          );
          await keepSent(
            call,
            str(input.chat_id),
            m?.message,
            `[${image ? "image" : `file ${file.name}`}] ${str(input.caption)}`,
          );
          return sent(`Sent ${file.name}`, m);
        } catch (error) {
          lastError = error;
          const said = error instanceof NativeError ? error.message : String(error);
          // MAX's wording differs per attachment: `attachment.not.ready` (images) and
          // `errors.process.attachment.file.not.processed` (files); both are the same "not processed yet".
          const pending =
            said.includes("attachment.not.ready") || said.includes("not.processed") || said.includes("not processed");
          if (!pending) throw error;
        }
      }
      throw lastError;
    },
  },
  edit_message: {
    description:
      "Change the text of a message the bot sent. With `clear_attachments`, its files go too. Pass `format` again to keep formatted text: without it MAX takes the new text as plain, stars and all.",
    input: {
      properties: {
        message_id: messageInput,
        text: { type: "string", minLength: 1, maxLength: MAX_MESSAGE_MAX },
        format: { type: "string", enum: ["markdown", "html"] },
        clear_attachments: { type: "boolean" },
      },
      required: ["message_id", "text"],
    },
    async run(input, call) {
      await maxCall(
        call.http,
        call.secret,
        "PUT",
        `/messages?message_id=${encodeURIComponent(str(input.message_id))}`,
        {
          text: str(input.text),
          ...(str(input.format) ? { format: str(input.format) } : {}),
          // `null` keeps what it had; `[]` clears it.
          attachments: input.clear_attachments === true ? [] : null,
        },
        true,
      );
      return { content: "Edited." };
    },
  },
  pin_message: {
    description:
      "Pin a message in a group or channel, or unpin it with `unpin` (the bot must be an admin that may pin). MAX refuses pinning in a dialog.",
    input: {
      properties: {
        chat_id: chatInput,
        message_id: messageInput,
        unpin: { type: "boolean", description: "Take the pin off instead of setting it." },
      },
      required: ["chat_id"],
    },
    async run(input, call) {
      const path = `/chats/${encodeURIComponent(str(input.chat_id))}/pin`;
      if (input.unpin === true) {
        await maxCall(call.http, call.secret, "DELETE", path, undefined, true);
      } else {
        await maxCall(call.http, call.secret, "PUT", path, { message_id: str(input.message_id) }, true);
      }
      return { content: input.unpin === true ? "Unpinned." : "Pinned." };
    },
  },
  send_comment: {
    description:
      "Comment under a channel's post as the bot. Comments are channels only and take no files or links; MAX renders the same formatting as a message.",
    input: {
      properties: {
        post_id: { type: "string", description: "The post's message id." },
        text: { type: "string", minLength: 1, maxLength: MAX_MESSAGE_MAX },
        format: { type: "string", enum: ["markdown", "html"] },
      },
      required: ["post_id", "text"],
    },
    async run(input, call) {
      const answer = await maxCall<{ message?: { body?: { mid?: string } } }>(
        call.http,
        call.secret,
        "POST",
        `/messages/${encodeURIComponent(str(input.post_id))}/comments`,
        { text: str(input.text), ...(str(input.format) ? { format: str(input.format) } : {}) },
        true,
      );
      return sent("Commented", answer);
    },
  },
  edit_comment: {
    description:
      "Change the text of a comment under a post (the bot's own, or another's where it is an admin that may edit). Pass `format` to render markdown or HTML.",
    input: {
      properties: {
        post_id: { type: "string", description: "The post's message id." },
        comment_id: { type: "string", description: "The comment's message id (from read_comments)." },
        text: { type: "string", minLength: 1, maxLength: MAX_MESSAGE_MAX },
        format: { type: "string", enum: ["markdown", "html"] },
      },
      required: ["post_id", "comment_id", "text"],
    },
    async run(input, call) {
      await maxCall(
        call.http,
        call.secret,
        "PUT",
        `/messages/${encodeURIComponent(str(input.post_id))}/comments?comment_id=${encodeURIComponent(str(input.comment_id))}`,
        { text: str(input.text), ...(str(input.format) ? { format: str(input.format) } : {}) },
        true,
      );
      return { content: "Comment edited." };
    },
  },
  delete_comment: {
    description:
      "Delete a comment under a post. The bot may delete its own, or another's where it is an admin that may delete.",
    input: {
      properties: {
        post_id: { type: "string", description: "The post's message id." },
        comment_id: { type: "string", description: "The comment's message id (from read_comments)." },
      },
      required: ["post_id", "comment_id"],
    },
    async run(input, call) {
      await maxCall(
        call.http,
        call.secret,
        "DELETE",
        `/messages/${encodeURIComponent(str(input.post_id))}/comments?comment_id=${encodeURIComponent(str(input.comment_id))}`,
        undefined,
        true,
      );
      return { content: "Comment deleted." };
    },
  },
  answer_callback: {
    description:
      "Answer a button someone pressed as the bot, changing the pressed message's text (`text` replaces it). MAX still accepts `notification`, but neither its web nor Android client shows it (checked live: always `success: true`, never a toast), so pass `text` to make the answer visible. MAX allows 2 answers a second per chat.",
    input: {
      properties: {
        callback_id: { type: "string", minLength: 1, description: "The id MAX sent with the press." },
        notification: {
          type: "string",
          maxLength: 4000,
          description:
            "MAX accepts this field but no longer displays it: no toast appears on web or Android. Use `text` for a visible answer.",
        },
        text: { type: "string", maxLength: MAX_MESSAGE_MAX, description: "Replaces the pressed message's text." },
      },
      required: ["callback_id"],
    },
    async run(input, call) {
      await maxCall(
        call.http,
        call.secret,
        "POST",
        `/answers?callback_id=${encodeURIComponent(str(input.callback_id))}`,
        {
          ...(str(input.notification) ? { notification: str(input.notification) } : {}),
          ...(str(input.text) ? { message: { text: str(input.text) } } : {}),
        },
        true,
      );
      return { content: "Answered." };
    },
  },
  delete_message: {
    description: "Delete a message in a chat: the bot's own, or anyone's where it is an admin that may delete.",
    input: { properties: { message_id: messageInput }, required: ["message_id"] },
    async run(input, call) {
      await maxCall(
        call.http,
        call.secret,
        "DELETE",
        `/messages?message_id=${encodeURIComponent(str(input.message_id))}`,
        undefined,
        true,
      );
      return { content: "Deleted." };
    },
  },
  remove_member: {
    description:
      "Remove someone from a group and, with `block`, keep them out (the bot must be an admin that may remove people). Adding people is no longer part of MAX's API.",
    input: {
      properties: {
        chat_id: chatInput,
        user_id: { type: "integer", description: "Their user id (read_messages)." },
        block: { type: "boolean", description: "Also keep them from coming back." },
      },
      required: ["chat_id", "user_id"],
    },
    async run(input, call) {
      const query = new URLSearchParams({
        user_id: String(input.user_id),
        ...(input.block === true ? { block: "true" } : {}),
      });
      await maxCall(
        call.http,
        call.secret,
        "DELETE",
        `/chats/${encodeURIComponent(str(input.chat_id))}/members?${query}`,
        undefined,
        true,
      );
      return { content: input.block === true ? "Removed and blocked." : "Removed." };
    },
  },
  set_admins: {
    description:
      "Replace a chat's admins with this list (MAX keeps no partial edit: whoever is not listed loses it). Permissions: read_all_messages, add_remove_members, add_admins, change_chat_info, pin_message, edit_link, write, edit, delete.",
    input: {
      properties: {
        chat_id: chatInput,
        admins: {
          type: "array",
          items: {
            type: "object",
            properties: {
              user_id: { type: "integer" },
              permissions: { type: "array", items: { type: "string" } },
            },
            required: ["user_id"],
          },
        },
      },
      required: ["chat_id", "admins"],
    },
    async run(input, call) {
      await maxCall(
        call.http,
        call.secret,
        "POST",
        `/chats/${encodeURIComponent(str(input.chat_id))}/members/admins`,
        { admins: input.admins ?? [] },
        true,
      );
      return { content: "Admins set." };
    },
  },
  revoke_admin: {
    description:
      "Take admin rights from one person in a group or channel, leaving the other admins as they are (the bot must be an admin that may add admins).",
    input: {
      properties: {
        chat_id: chatInput,
        user_id: { type: "integer", description: "Their user id (list_admins, list_members)." },
      },
      required: ["chat_id", "user_id"],
    },
    async run(input, call) {
      await maxCall(
        call.http,
        call.secret,
        "DELETE",
        `/chats/${encodeURIComponent(str(input.chat_id))}/members/admins/${input.user_id}`,
        undefined,
        true,
      );
      return { content: "Admin removed." };
    },
  },
  set_chat_info: {
    description: "Change a chat's title or description (the bot must be an admin that may change chat info).",
    input: {
      properties: {
        chat_id: chatInput,
        title: { type: "string", minLength: 1, maxLength: 200 },
        description: { type: "string", maxLength: 16000, description: "An empty string removes it." },
      },
      required: ["chat_id"],
    },
    async run(input, call) {
      const patch: Record<string, unknown> = {};
      if (typeof input.title === "string") patch.title = input.title;
      if (typeof input.description === "string") patch.description = input.description;
      if (Object.keys(patch).length === 0) return { content: "Nothing to change.", isError: true };
      const chat = await maxCall<MaxChat>(
        call.http,
        call.secret,
        "PATCH",
        `/chats/${encodeURIComponent(str(input.chat_id))}`,
        patch,
        true,
      );
      await storeMaxChatMeta(call.db, call.connection.id, str(input.chat_id), chat);
      return json(chat);
    },
  },
  leave_chat: {
    description: "Leave a group or channel as the bot. To come back, someone adds it again.",
    input: { properties: { chat_id: chatInput }, required: ["chat_id"] },
    async run(input, call) {
      await maxCall(
        call.http,
        call.secret,
        "DELETE",
        `/chats/${encodeURIComponent(str(input.chat_id))}/members/me`,
        undefined,
        true,
      );
      return { content: "Left the chat." };
    },
  },
};

/** Where MAX sends a bot's updates on this server. */
export const maxWebhookPath = (connectionId: string) => `/api/webhooks/max/${connectionId}`;

/** MAX takes a subscription's secret as 5 to 256 of `[A-Za-z0-9_-]`. */
const secretToken = () => randomBytes(24).toString("base64url").slice(0, 48);

/**
 * Whether MAX can deliver a webhook here: https, on port 443, with a name (MAX refuses plain HTTP and self-signed
 * certificates since 2026-05-25). Else the bot polls.
 */
export function maxWebhookBase(publicBase: string | null): string | null {
  if (!publicBase) return null;
  try {
    const url = new URL(publicBase);
    if (url.protocol !== "https:") return null;
    if (url.port && url.port !== "443") return null;
    return publicBase.replace(/\/$/, "");
  } catch {
    return null;
  }
}

export const max: NativeService = {
  tools,
  async account(secret, http) {
    const me = await maxCall<MaxUser>(http, secret, "GET", "/me");
    if (!me.user_id) throw new NativeError("connector.refused", "That token isn't a bot's.");
    const avatar = me.full_avatar_url ?? me.avatar_url ?? null;
    return {
      label: me.username ? `@${me.username}` : (me.name ?? me.first_name ?? String(me.user_id)),
      id: String(me.user_id),
      name: me.name ?? me.first_name ?? me.username ?? String(me.user_id),
      avatarUrl: avatar && /^https:\/\//i.test(avatar) ? avatar : null,
    };
  },
  async connected(secret, connection, http, publicBase) {
    const base = maxWebhookBase(publicBase);
    if (!base) {
      // A webhook and `GET /updates` exclude each other: this bot polls.
      await maxCall(http, secret, "DELETE", `/subscriptions?url=${encodeURIComponent(`${MAX_API_BASE}/none`)}`).catch(
        () => {},
      );
      return { ...secret, webhookSecret: undefined };
    }
    const webhookSecret = secretToken();
    await maxCall(
      http,
      secret,
      "POST",
      "/subscriptions",
      { url: `${base}${maxWebhookPath(connection.id)}`, secret: webhookSecret },
      true,
    );
    return { ...secret, webhookSecret };
  },
  async revoke(secret, http) {
    // MAX forgets a subscription by its url, so the bot's own list says which one to take off. Best effort.
    const list = await maxCall<{ subscriptions?: { url?: string }[] }>(http, secret, "GET", "/subscriptions").catch(
      () => null,
    );
    for (const url of list?.subscriptions?.flatMap((s) => (s.url ? [s.url] : [])) ?? []) {
      await maxCall(http, secret, "DELETE", `/subscriptions?url=${encodeURIComponent(url)}`).catch(() => {});
    }
  },
};

/**
 * `GET /updates` for a bot without a webhook: from the marker kept on its connection (MAX hands one back with every
 * answer). MAX allows a call every 300 ms at most; ours runs on the worker loop.
 */
export async function pollMax(
  db: Database,
  connection: NativeConnection,
  secret: ConnectionSecret,
  http: typeof fetch,
  marker: string | null = null,
) {
  const query = new URLSearchParams({ timeout: "0", limit: "100" });
  if (marker) query.set("marker", marker);
  const answer = await maxCall<{ updates?: MaxUpdate[]; marker?: number | null }>(
    http,
    secret,
    "GET",
    `/updates?${query}`,
  );
  const updates = answer.updates ?? [];
  const heard = await ingestMaxUpdates(db, connection, updates);
  // A bot added to a chat arrives with no title: ask MAX for it once, and keep it on the chat's rows.
  for (const u of updates) {
    if ((u.update_type === "bot_added" || u.update_type === "bot_removed") && u.chat_id) {
      await refreshMaxChat(db, connection.id, secret, http, String(u.chat_id));
    }
  }
  return { heard, marker: answer.marker ?? null };
}
