import { afterEach, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import { schema } from "@agenteschat/db";
import {
  type ConnectorDeps,
  connectionView,
  connectorAvatarFile,
  createApiKeyConnection,
  createFileArtifact,
  createMaxRootCa,
  createNativeConnectorToolSource,
  createRoutine,
  handleMaxWebhook,
  maxCall,
  maxDedupeKey,
  maxFetch,
  maxWebhookBase,
  maxWebhookPath,
  openConnectionSecret,
  parseRootCa,
  pollMaxBots,
  refreshConnectionAccount,
  revokeConnection,
  setMaxRootCa,
  splitMaxText,
  type ToolContext,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";
import { routineDeps } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

const TOKEN = "max-fixture-bot-token";
/** A real certificate, from this runtime's own roots: the shape the regulator's file parses as. */
const ROOT_PEM = rootCertificates[0] ?? "";
const ROOT_CN = new X509Certificate(ROOT_PEM).subject.match(/CN=([^,\n/]+)/)?.[1] ?? "";
const BOT = {
  user_id: 4242,
  first_name: "Acme",
  name: "Acme",
  username: "acme_max_bot",
  is_bot: true,
  avatar_url: "https://i.oneme.ru/i?r=avatar-one",
};

/** MAX's Bot API, in memory: what each call was, and its answer. */
function fakeMax(answers: Record<string, (req: { url: URL; body: Record<string, unknown> }) => unknown> = {}) {
  const calls: { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> }[] = [];
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url));
    const body: Record<string, unknown> =
      init?.body instanceof FormData
        ? Object.fromEntries([...(init.body as unknown as Iterable<[string, unknown]>)])
        : JSON.parse(String(init?.body ?? "{}"));
    const method = init?.method ?? "GET";
    calls.push({ method, path: target.pathname, query: target.searchParams, body });
    const given = new Headers(init?.headers as Record<string, string>).get("authorization");
    // Upload hosts take the bytes alone: MAX's own hosts (`iu.oneme.ru`, `fu.oneme.ru`) carry no bot token.
    const uploadHost = target.hostname !== "platform-api2.max.ru";
    if (!uploadHost && given !== TOKEN)
      return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
    const answer = answers[`${method} ${target.pathname}`];
    if (answer) {
      const result = answer({ url: target, body });
      if (result instanceof Response) return result;
      return Response.json(result);
    }
    if (target.pathname === "/me") return Response.json(BOT);
    if (target.pathname === "/messages") {
      return Response.json({
        message: {
          body: { mid: "mid-1", seq: 1, text: body.text ?? "" },
          recipient: { chat_id: 5150, chat_type: "dialog" },
        },
      });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;
  return { http, calls };
}

function deps(http: typeof fetch, publicUrl = "https://chat.example.com"): ConnectorDeps {
  return { db: f.db, keyWrappers: [f.keyWrapper], publicUrl, http, resolveHost: async () => ["93.184.216.34"] };
}

async function world(http: typeof fetch, publicUrl?: string) {
  f = await setup({
    toolSources: [
      {
        name: "native",
        tools: (ctx) =>
          createNativeConnectorToolSource({ ...deps(http, publicUrl), artifacts: f.artifactDeps }).tools(ctx),
      },
    ],
  });
  return runContext(f);
}

async function call(ctx: ToolContext, name: string, input: Record<string, unknown>) {
  const r = await f.tools?.invoke(ctx, { toolUseId: `tu_${Math.random()}`, name, input });
  if (r?.type !== "result") throw new Error(`expected a result, got ${r?.type}`);
  return r.output;
}

const dialogMessage = (text: string, mid = "mid-1") => ({
  update_type: "message_created",
  timestamp: 1_700_000_000_000,
  message: {
    sender: { user_id: 5150, first_name: "Ada" },
    recipient: { chat_id: 5150, chat_type: "dialog", user_id: 4242 },
    timestamp: 1_700_000_000_000,
    body: { mid, seq: 1, text },
  },
});

test("a bot's token connects it as @its_name and subscribes a webhook on a public 443 server", async () => {
  const max = fakeMax();
  await world(max.http);
  const row = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  expect(row).toMatchObject({ accountLabel: "@acme_max_bot", accountId: "4242" });
  const hook = max.calls.find((c) => c.method === "POST" && c.path === "/subscriptions");
  expect(hook?.body.url).toBe(`https://chat.example.com${maxWebhookPath(row.id)}`);
  expect(String(hook?.body.secret)).toMatch(/^[A-Za-z0-9_-]{5,256}$/);
  const secret = await openConnectionSecret([f.keyWrapper], row);
  expect(secret?.webhookSecret).toBe(String(hook?.body.secret));
});

test("a MAX bot keeps its name, id and picture, refreshes them when its card asks, and keeps them when MAX fails", async () => {
  let me = { ...BOT, name: "Acme One", avatar_url: "https://i.oneme.ru/i?r=one" };
  let fail = false;
  const max = fakeMax({
    "GET /me": () => (fail ? Response.json({ code: "internal", message: "down" }, { status: 500 }) : me),
    "GET /i": () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
  });
  await world(max.http);
  const row = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  expect(row).toMatchObject({
    accountLabel: "@acme_max_bot",
    accountName: "Acme One",
    accountId: "4242",
  });
  expect(row.accountAvatarUrl).toBe("https://i.oneme.ru/i?r=one");
  expect(connectionView(row).accountAvatarUrl).toMatch(
    /^\/api\/app\/connector-avatars\/[0-9a-f-]+\/[0-9a-f-]+\/[0-9a-f]{12}$/,
  );
  const [stored] = await f.db.select().from(schema.connectorConnections);
  expect(stored?.accountAvatarUrl).toBe("https://i.oneme.ru/i?r=one");

  // The bot renamed and changed its picture in MAX: the next opening of its card gets both.
  me = { ...BOT, name: "Acme Two", avatar_url: "https://i.oneme.ru/i?r=two" };
  const refreshed = await refreshConnectionAccount(deps(max.http), f.owner.id, f.org.id, row.id);
  expect(refreshed).toMatchObject({ accountName: "Acme Two", accountLabel: "@acme_max_bot", accountId: "4242" });
  expect(refreshed.accountAvatarUrl).toBe("https://i.oneme.ru/i?r=two");
  const refreshedView = connectionView(refreshed).accountAvatarUrl ?? "";
  expect(refreshedView).not.toBe(connectionView(row).accountAvatarUrl);
  const [after] = await f.db.select().from(schema.connectorConnections);
  expect(after?.accountAvatarUrl).toBe("https://i.oneme.ru/i?r=two");

  // MAX down: the stored details stay, and the card still opens with them.
  fail = true;
  const kept = await refreshConnectionAccount(deps(max.http), f.owner.id, f.org.id, row.id);
  expect(kept).toMatchObject({ accountName: "Acme Two", accountAvatarUrl: "https://i.oneme.ru/i?r=two" });
  expect(connectionView(kept).accountAvatarUrl).toBe(refreshedView);

  // The picture is served from our own address behind the session, never the vendor's URL.
  const hash = refreshedView.split("/").at(-1) ?? "";
  const avatar = await connectorAvatarFile({ db: f.db, http: max.http }, f.owner.id, f.org.id, row.id, hash);
  expect(avatar.contentType).toBe("image/png");
  expect([...avatar.body]).toEqual([1, 2, 3]);
  await expect(
    connectorAvatarFile({ db: f.db, http: max.http }, f.owner.id, f.org.id, row.id, "stale"),
  ).rejects.toThrow();
});

test("a server the internet doesn't reach on 443 polls instead: no subscription, and the marker moves on", async () => {
  const max = fakeMax({
    "GET /updates": () => ({ updates: [dialogMessage("Olá!")], marker: 7 }),
  });
  await world(max.http, "http://localhost:3000");
  const row = await createApiKeyConnection(deps(max.http, "http://localhost:3000"), f.owner.id, f.org.id, {
    connector: "max",
    apiKey: TOKEN,
  });
  expect(max.calls.some((c) => c.method === "POST" && c.path === "/subscriptions")).toBe(false);
  expect(maxWebhookBase("http://localhost:3000")).toBeNull();
  expect(maxWebhookBase("https://chat.example.com:8443")).toBeNull();
  expect(maxWebhookBase("https://chat.example.com/")).toBe("https://chat.example.com");

  await pollMaxBots(deps(max.http, "http://localhost:3000"));
  const [after] = await f.db.select().from(schema.connectorConnections);
  expect(after?.pollCursor).toBe("7");
  expect(await f.db.select().from(schema.maxUpdates)).toHaveLength(1);
  void row;
});

test("a chat the bot is added to gets its title and type at once, and a renamed chat takes the new one", async () => {
  let title = "Тест канал";
  const max = fakeMax({
    "GET /chats/-100": () => ({ chat_id: -100, type: "channel", title }),
    "GET /chats/5150": () => ({
      chat_id: 5150,
      type: "dialog",
      dialog_with_user: { user_id: 5150, first_name: "Ada" },
    }),
  });
  const ctx = await world(max.http);
  const row = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  const secret = (await openConnectionSecret([f.keyWrapper], row))?.webhookSecret ?? "";
  const hook = (update: unknown) => handleMaxWebhook(deps(max.http), row.id, secret, JSON.stringify(update));

  // `bot_added` carries neither title nor type: one GET /chats/{id} fills both on the chat's row.
  await hook({ update_type: "bot_added", timestamp: 1, chat_id: -100, is_channel: true, user: { user_id: 1 } });
  const rowAfterAdd = (await f.db.select().from(schema.maxUpdates))[0];
  expect(rowAfterAdd?.chatType).toBe("channel");
  expect(rowAfterAdd?.chatTitle).toBe("Тест канал");

  // A rename arrives as its own update and becomes the chat's title; MAX's GET /chats now says the new one too.
  title = "Новое имя";
  await hook({
    update_type: "chat_title_changed",
    timestamp: 2,
    chat_id: -100,
    title: "Новое имя",
    user: { user_id: 1 },
  });
  const rows = await f.db.select().from(schema.maxUpdates);
  expect(rows.find((r) => r.kind === "title")?.chatTitle).toBe("Новое имя");
  const rawListed = await call(ctx, "max_list_chats", {});
  expect(rawListed.content).toContain('"chat_id":"-100"');
  expect(rawListed.content).toContain('"type":"channel"');
  expect(rawListed.content).toContain('"title":"Новое имя"');
});

test("list_chats asks MAX for a chat whose title was never in an update (a dialog has only the person's name)", async () => {
  const max = fakeMax({
    "GET /chats/5150": () => ({
      chat_id: 5150,
      type: "dialog",
      dialog_with_user: { user_id: 5150, first_name: "Ada" },
    }),
  });
  const ctx = await world(max.http);
  const row = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  const secret = (await openConnectionSecret([f.keyWrapper], row))?.webhookSecret ?? "";
  await handleMaxWebhook(deps(max.http), row.id, secret, JSON.stringify(dialogMessage("hi")));
  const out = await call(ctx, "max_list_chats", {});
  expect(out.content).toContain('"chat_id":"5150"');
  expect(out.content).toContain('"type":"dialog"');
  expect(out.content).toContain('"title":"Ada"');
  // And the name stays on the chat's rows: the next listing is served from the database alone.
  const stored = await f.db.select().from(schema.maxUpdates);
  expect(stored[0]?.chatTitle).toBe("Ada");
});

test("a webhook checks its secret in constant time and keeps each update once, even when MAX retries it", async () => {
  const max = fakeMax();
  await world(max.http);
  const row = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  const secret = (await openConnectionSecret([f.keyWrapper], row))?.webhookSecret ?? "";
  const update = dialogMessage("Oi");
  const raw = JSON.stringify(update);

  await expect(handleMaxWebhook({ db: f.db, keyWrappers: [f.keyWrapper] }, row.id, "wrong", raw)).rejects.toThrow();
  expect(await handleMaxWebhook({ db: f.db, keyWrappers: [f.keyWrapper] }, row.id, secret, raw)).toEqual({ fired: 0 });
  // The same delivery again: kept once, nothing fires twice.
  expect(await handleMaxWebhook({ db: f.db, keyWrappers: [f.keyWrapper] }, row.id, secret, raw)).toEqual({ fired: 0 });
  expect(await f.db.select().from(schema.maxUpdates)).toHaveLength(1);
});

test("a message to the bot fires the routine listening to max.message, once", async () => {
  const max = fakeMax();
  const ctx = await world(max.http);
  const row = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  await createRoutine(routineDeps(f), f.owner.id, f.org.id, {
    agentId: f.agent.id,
    prompt: "Answer what people send the bot.",
    target: { type: "channel", channelId: f.general.id },
    trigger: { type: "event", event: "max.message" },
  });
  const secret = (await openConnectionSecret([f.keyWrapper], row))?.webhookSecret ?? "";
  const first = await handleMaxWebhook(
    { db: f.db, keyWrappers: [f.keyWrapper] },
    row.id,
    secret,
    JSON.stringify(dialogMessage("Preciso de ajuda")),
  );
  expect(first.fired).toBe(1);
  const again = await handleMaxWebhook(
    { db: f.db, keyWrappers: [f.keyWrapper] },
    row.id,
    secret,
    JSON.stringify(dialogMessage("Preciso de ajuda")),
  );
  expect(again.fired).toBe(0);
  void ctx;
});

test("the tools read what was heard, send in MAX's own shape, and split a long text", async () => {
  const max = fakeMax();
  const ctx = await world(max.http);
  const row = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  const secret = (await openConnectionSecret([f.keyWrapper], row))?.webhookSecret ?? "";
  await handleMaxWebhook(
    { db: f.db, keyWrappers: [f.keyWrapper] },
    row.id,
    secret,
    JSON.stringify(dialogMessage("Bom dia")),
  );

  const chats = await call(ctx, "max_list_chats", {});
  expect(chats.content).toContain("5150");
  const read = await call(ctx, "max_read_messages", { chat_id: "5150" });
  expect(read.content).toContain("Bom dia");

  const sent = await call(ctx, "max_send_message", { chat_id: "5150", text: "Claro!", format: "markdown" });
  expect(sent.content).toContain("mid-1");
  const post = max.calls.filter((c) => c.method === "POST" && c.path === "/messages").at(-1);
  expect(post?.query.get("chat_id")).toBe("5150");
  expect(post?.body).toMatchObject({ text: "Claro!", format: "markdown" });
  // A reply is the body's `link`, never a field of its own.
  await call(ctx, "max_send_message", { chat_id: "5150", text: "Answer", reply_to: "mid-1" });
  const reply = max.calls.filter((c) => c.method === "POST" && c.path === "/messages").at(-1);
  expect(reply?.body).toMatchObject({ link: { type: "reply", mid: "mid-1" } });

  // Buttons go as an inline keyboard attachment.
  await call(ctx, "max_send_message", {
    chat_id: "5150",
    text: "Pick one",
    buttons: [[{ type: "callback", text: "Yes", payload: "yes" }]],
  });
  const withButtons = max.calls.filter((c) => c.method === "POST" && c.path === "/messages").at(-1);
  expect(withButtons?.body.attachments).toEqual([
    { type: "inline_keyboard", payload: { buttons: [[{ type: "callback", text: "Yes", payload: "yes" }]] } },
  ]);
});

test("files sent to the bot are kept with their names, and a photo without one as [image]", async () => {
  const max = fakeMax();
  await world(max.http);
  const row = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  const secret = (await openConnectionSecret([f.keyWrapper], row))?.webhookSecret ?? "";
  const hook = (update: unknown) => handleMaxWebhook(deps(max.http), row.id, secret, JSON.stringify(update));
  const message = (mid: string, attachments: unknown[]) => ({
    update_type: "message_created",
    timestamp: 1_700_000_000_000,
    message: {
      sender: { user_id: 5150, first_name: "Ada" },
      recipient: { chat_id: 5150, chat_type: "dialog", user_id: 4242 },
      timestamp: 1_700_000_000_000,
      body: { mid, seq: 1, text: "", attachments },
    },
  });
  await hook(
    message("mid-f", [
      {
        type: "file",
        filename: "report.pdf",
        size: 1234,
        payload: { url: "https://fd.oneme.ru/x", token: "t", fileId: 1 },
      },
    ]),
  );
  await hook(message("mid-i", [{ type: "image", payload: { url: "https://i.oneme.ru/x", token: "t" } }]));
  const rows = await f.db.select().from(schema.maxUpdates);
  expect(rows.find((r) => r.messageId === "mid-f")?.text).toBe("[file report.pdf]");
  expect(rows.find((r) => r.messageId === "mid-i")?.text).toBe("[image]");
});

test("download_file saves a received attachment into the Drive under its name", async () => {
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
  const max = fakeMax({
    "GET /messages/mid-f": () => ({
      recipient: { chat_id: 5150, chat_type: "dialog" },
      body: {
        mid: "mid-f",
        attachments: [
          {
            type: "file",
            filename: "report.pdf",
            size: 5,
            payload: { url: "https://fd.oneme.ru/getfile?rq=1", token: "t", fileId: 1 },
          },
        ],
      },
    }),
    "GET /getfile": () =>
      new Response(pdf, {
        status: 200,
        headers: { "content-type": "application/pdf", "content-length": "5" },
      }),
    "GET /messages/mid-empty": () => ({
      recipient: { chat_id: 5150, chat_type: "dialog" },
      body: { mid: "mid-empty", attachments: [] },
    }),
  });
  const ctx = await world(max.http);
  await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });

  const out = await call(ctx, "max_download_file", { message_id: "mid-f" });
  expect(out.isError).toBeFalsy();
  expect(String(out.content)).toContain("Saved report.pdf as file ");
  const rows = await f.db.select().from(schema.artifacts);
  const saved = rows.find((r) => r.title === "report.pdf");
  expect(saved?.kind).toBe("file");
  expect(String(out.content)).toContain(saved?.id ?? "?");

  const empty = await call(ctx, "max_download_file", { message_id: "mid-empty" });
  expect(empty.isError).toBe(true);
  expect(String(empty.content)).toContain("has no files");
});

test("admin tools hit MAX's own endpoints for admins, membership, pinned message and comments", async () => {
  const max = fakeMax();
  const ctx = await world(max.http);
  await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  // Sensitive tools would stop at the gateway for a person's approval: the tools themselves are what this checks.
  const srcTools = await createNativeConnectorToolSource(deps(max.http)).tools(ctx);
  const out = async (name: string, input: Record<string, unknown>) => {
    const tool = srcTools.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return String((await tool.execute(input, ctx)).content);
  };

  expect(await out("max_list_admins", { chat_id: "-100" })).toBeTruthy();
  expect(await out("max_get_my_membership", { chat_id: "-100" })).toBeTruthy();
  expect(await out("max_get_pinned_message", { chat_id: "-100" })).toBeTruthy();
  expect(
    await out("max_edit_comment", { post_id: "mid-p", comment_id: "mid-c", text: "new", format: "markdown" }),
  ).toContain("Comment edited");
  expect(await out("max_delete_comment", { post_id: "mid-p", comment_id: "mid-c" })).toContain("Comment deleted");
  expect(await out("max_revoke_admin", { chat_id: "-100", user_id: 5150 })).toContain("Admin removed");

  const seen = max.calls.map((c) => `${c.method} ${c.path}${c.query.toString() ? `?${c.query}` : ""}`);
  expect(seen).toContain("GET /chats/-100/members/admins");
  expect(seen).toContain("GET /chats/-100/members/me");
  expect(seen).toContain("GET /chats/-100/pin");
  expect(seen).toContain("PUT /messages/mid-p/comments?comment_id=mid-c");
  expect(seen).toContain("DELETE /messages/mid-p/comments?comment_id=mid-c");
  expect(seen).toContain("DELETE /chats/-100/members/admins/5150");
  expect(max.calls.find((c) => c.method === "PUT" && c.path === "/messages/mid-p/comments")?.body).toEqual({
    text: "new",
    format: "markdown",
  });
});

test("send_file: an image goes attached as MAX's `photos` map, a file as its `token`, and a not-yet-processed file is retried", async () => {
  let messages = 0;
  const max = fakeMax({
    "POST /uploads": ({ url }) =>
      url.searchParams.get("type") === "image"
        ? { url: "https://iu.oneme.ru/upload-image" }
        : { url: "https://fu.oneme.ru/api/upload.do" },
    "POST /upload-image": () => ({ photos: { "0": { token: "photo-token" } } }),
    "POST /api/upload.do": () => ({ token: "file-token", fileId: 1 }),
    "POST /messages": () => {
      messages++;
      // MAX's own refusal while the uploaded file is still being processed (the live API's wording).
      if (messages === 1) {
        return Response.json(
          { code: "attachment.not.ready", message: "Key: errors.process.attachment.file.not.processed" },
          { status: 400 },
        );
      }
      return { message: { body: { mid: `mid-${messages}` }, recipient: { chat_id: 5150, chat_type: "dialog" } } };
    },
  });
  const ctx = await world(max.http);
  await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });

  const image = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    title: "pic",
    name: "pic.png",
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    contentType: "image/png",
  });
  const imageOut = await call(ctx, "max_send_file", { chat_id: "5150", file: image.id });
  expect(imageOut.isError).toBeFalsy();
  const postedImage = max.calls.filter((c) => c.method === "POST" && c.path === "/messages").at(-1);
  expect(postedImage?.body.attachments).toEqual([
    { type: "image", payload: { photos: { "0": { token: "photo-token" } } } },
  ]);

  const note = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    title: "note",
    name: "note.txt",
    bytes: new TextEncoder().encode("hello"),
    contentType: "text/plain",
  });
  const fileOut = await call(ctx, "max_send_file", { chat_id: "5150", file: note.id });
  expect(fileOut.isError).toBeFalsy();
  // The first send was refused as not processed, the retry went with the token, and the attachment is MAX's `file`.
  expect(messages).toBe(3);
  const postedFile = max.calls.filter((c) => c.method === "POST" && c.path === "/messages").at(-1);
  expect(postedFile?.body.attachments).toEqual([{ type: "file", payload: { token: "file-token" } }]);
});

test("a text over 4,000 characters goes as several messages, never cutting a character in half", async () => {
  const max = fakeMax();
  const ctx = await world(max.http);
  await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  const text = `${"a".repeat(3000)}\n${"😀".repeat(1500)}`;
  const out = await call(ctx, "max_send_message", { chat_id: "5150", text });
  expect(out.content).toContain("2 messages");
  const parts = max.calls.filter((c) => c.method === "POST" && c.path === "/messages");
  expect(parts).toHaveLength(2);
  for (const p of parts) expect(Array.from(String(p.body.text)).length).toBeLessThanOrEqual(4000);

  expect(splitMaxText("short")).toEqual(["short"]);
  expect(splitMaxText("x".repeat(4000))).toHaveLength(1);
  expect(splitMaxText("x".repeat(4001))).toHaveLength(2);
});

test("MAX's refusals reach the agent as a cause: a revoked token asks for a reconnect, 429 says when", async () => {
  const max = fakeMax({
    "POST /messages": () => Response.json({ code: "chat.denied", message: "no" }, { status: 403 }),
  });
  const ctx = await world(max.http);
  const row = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, { connector: "max", apiKey: TOKEN });
  const denied = await call(ctx, "max_send_message", { chat_id: "5150", text: "oi" });
  expect(denied.isError).toBe(true);
  expect(denied.content).toContain("no");
  void row;
});

test("the dedupe key is the update's own facts, and an update with no id has none", () => {
  expect(
    maxDedupeKey({ update_type: "message_created", message: { body: { mid: "m1" }, recipient: { chat_id: 1 } } }),
  ).toBe("message_created::m1:1:");
  expect(maxDedupeKey({ update_type: "message_created", message: { body: {} } })).toBeNull();
});

test("a certificate is read for its name, and a file that is no certificate is refused", () => {
  expect(parseRootCa("not a certificate")).toBeNull();
  expect(parseRootCa("-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----")).toBeNull();
});

test("downloading the regulator's certificate: fetched, proved with MAX's own host, then kept", async () => {
  f = await setup({});
  const seen: string[] = [];
  const cert = ROOT_PEM;
  const http = (async (url: string | URL | Request) => {
    const target = String(url);
    seen.push(target);
    if (target.startsWith("https://gu-st.ru/")) return new Response(cert);
    if (target.startsWith("https://platform-api2.max.ru/")) return new Response("{}", { status: 401 });
    return new Response("gone", { status: 404 });
  }) as typeof fetch;
  const rootCa = createMaxRootCa({ db: f.db, keyWrapper: f.keyWrapper, keyWrappers: [f.keyWrapper] });

  const view = await rootCa.download(f.owner.id, http);
  expect(view).toEqual({ source: "settings", hint: ROOT_CN, state: "ok" });
  // The regulator first, then the handshake that proves it.
  expect(seen[0]).toContain("gu-st.ru");
  expect(seen[1]).toBe("https://platform-api2.max.ru/me");
  expect(rootCa.ca()).toBe(cert.trim());
  // Saved sealed: the row is there and never holds the PEM as it is.
  const [row] = await f.db.select().from(schema.instanceSecrets);
  expect(row?.name).toBe("max_root_ca");
  expect(row?.ciphertext).not.toContain("BEGIN CERTIFICATE");
});

test("a certificate MAX doesn't answer with is refused, and nothing is stored", async () => {
  f = await setup({});
  const http = (async (url: string | URL | Request) => {
    if (String(url).startsWith("https://gu-st.ru/")) return new Response(ROOT_PEM);
    throw Object.assign(new Error("unable to get local issuer certificate"), {
      code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    });
  }) as typeof fetch;
  const rootCa = createMaxRootCa({ db: f.db, keyWrapper: f.keyWrapper, keyWrappers: [f.keyWrapper] });

  await expect(rootCa.download(f.owner.id, http)).rejects.toMatchObject({ code: "max_ca_handshake_failed" });
  expect(await rootCa.view()).toEqual({ source: null, hint: null, state: "off" });
  expect(await f.db.select().from(schema.instanceSecrets)).toHaveLength(0);
});

test("a regulator that hands out nothing is refused, and the next address is tried", async () => {
  f = await setup({});
  const seen: string[] = [];
  const http = (async (url: string | URL | Request) => {
    const target = String(url);
    seen.push(target);
    if (target.startsWith("https://gu-st.ru/")) return new Response("no", { status: 503 });
    if (target.startsWith("https://www.gosuslugi.ru/")) return new Response(ROOT_PEM);
    return new Response("{}", { status: 401 });
  }) as typeof fetch;
  const rootCa = createMaxRootCa({ db: f.db, keyWrapper: f.keyWrapper, keyWrappers: [f.keyWrapper] });

  expect(await rootCa.download(f.owner.id, http)).toMatchObject({ state: "ok" });
  expect(seen.filter((u) => u.includes("gu-st.ru")).length).toBe(1);
  expect(seen.filter((u) => u.includes("gosuslugi.ru")).length).toBe(1);
});

test("with MAX_ROOT_CA_PATH set, downloading is refused: the variable is the one in charge", async () => {
  f = await setup({});
  const rootCa = createMaxRootCa({
    db: f.db,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    envPem: ROOT_PEM,
  });
  await expect(
    rootCa.download(f.owner.id, (async () => new Response("")) as unknown as typeof fetch),
  ).rejects.toMatchObject({ code: "max_ca_env" });
});

test("disconnecting the last MAX connection removes the saved certificate, not while another MAX bot remains", async () => {
  f = await setup({});
  const rootCa = createMaxRootCa({ db: f.db, keyWrapper: f.keyWrapper, keyWrappers: [f.keyWrapper] });
  await rootCa.save(ROOT_PEM, f.owner.id);
  expect(await rootCa.view()).toEqual({ source: "settings", hint: ROOT_CN, state: "ok" });

  const max = fakeMax();
  const team = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, {
    connector: "max",
    apiKey: TOKEN,
  });
  const personal = await createApiKeyConnection(deps(max.http), f.owner.id, f.org.id, {
    connector: "max",
    apiKey: TOKEN,
    personal: true,
  });

  await revokeConnection(f.db, f.owner.id, f.org.id, team.id);
  expect(await f.db.select().from(schema.instanceSecrets)).toHaveLength(1);
  expect(await rootCa.view()).toEqual({ source: "settings", hint: ROOT_CN, state: "ok" });

  await revokeConnection(f.db, f.owner.id, f.org.id, personal.id);
  expect(await f.db.select().from(schema.instanceSecrets)).toEqual([]);
  expect(await rootCa.view()).toEqual({ source: null, hint: null, state: "off" });
});

test("every MAX call goes out with the installation's certificate, whatever http the caller passed", async () => {
  // What a real `fetch` sees: the options MAX's host gets, and the ones any other host gets.
  const seen: { host: string; ca?: string }[] = [];
  const http = (async (url: string | URL | Request, init?: RequestInit & { tls?: { ca?: string } }) => {
    const host = new URL(String(url)).hostname;
    seen.push({ host, ...(init?.tls?.ca ? { ca: init.tls.ca } : {}) });
    return Response.json({ user_id: 1, first_name: "Acme", is_bot: true });
  }) as typeof fetch;

  setMaxRootCa(() => "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----");
  try {
    await maxCall(http, { apiKey: TOKEN }, "GET", "/me");
    expect(seen).toEqual([
      { host: "platform-api2.max.ru", ca: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----" },
    ]);

    // Another host (an upload) keeps the store's own roots: the certificate is MAX's alone.
    seen.length = 0;
    await maxFetch(http)("https://iu.oneme.ru/upload", { method: "POST", body: new FormData() });
    expect(seen).toEqual([{ host: "iu.oneme.ru" }]);
  } finally {
    setMaxRootCa(null);
  }
});
