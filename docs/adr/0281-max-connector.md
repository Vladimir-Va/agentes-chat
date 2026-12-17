# 0281. The MAX connector: a bot of our own, with Минцифры's certificate

- Status: Accepted
- Date: 2026-12-10
- Extends: ADR 0170 (social and ads connectors of our own), ADR 0016 (connectors in two layers), ADR 0038 (a native
  service's events as routine triggers, as Telegram's), ADR 0004 (configuration in one schema), ADR 0073 (an
  installation secret its owner adds in Settings, sealed)
- Code: `packages/engine/src/connectors/catalog.ts` (the `max` entry, three scopes), `connectors/native/max.ts` (the
  service, its tools, `POST /subscriptions`, `GET /updates`, `splitMaxText`), `connectors/native/max-trust.ts` (the
  Russian Trusted Root CA, `createMaxRootCa`, `maxFetch`), `connectors/native/index.ts` (`pollMaxBots`,
  `handleMaxWebhook`), `connectors/native/services.ts`, `connectors/listing.ts` (its mark), `connectors/sites.ts` (its
  sites and names), `packages/db/src/schema/connectors.ts` (`max_updates`, `connector_connections.poll_cursor`,
  `account_name`, `account_avatar_url`) and `instance-secrets` (`max_root_ca`), migration `0470_max_connector`,
  `apps/server/src/routes/webhooks.ts`
  (`POST /webhooks/max/:connectionId`), `apps/server/src/workers.ts` (`maxPoll`, `maxPurge`),
  `apps/server/src/routes/app/max-root-ca.ts`, `apps/server/src/start.ts` (`MAX_ROOT_CA_PATH`, `setMaxRootCa`),
  `packages/config/src/schema.ts`, web `components/MaxCertificateCard.tsx`, `components/ConnectorDialog.tsx` (the
  bot's card), `components/ConnectorCatalog.tsx` and `components/ConnectFlow.tsx`, phone
  `features/connectors/ConnectSheet.tsx`; tests `packages/engine/test/native-max.test.ts`

## Context

MAX (`max.ru`, `business.max.ru`) is a messenger a workspace's people may already use, and its Bot API is a plausible
connector: send and read messages, files, comments on channels, buttons whose presses come back. So it fits ADR 0170's
shape: a connector of our own, not an MCP server and not something through Composio.

Three facts of the platform shape the design.

**The certificate.** `platform-api2.max.ru` (mandatory since 2026-07-19) is signed by the Russian Trusted Root CA
(Минцифры), which no stock Node, Bun or Docker image trusts: every call fails with
`UNABLE_TO_GET_ISSUER_CERT_LOCALLY` (checked on this machine before building: the old host answers, the new one does
not). Its upload hosts (`iu.oneme.ru`, `omub.okcdn.ru`) use ordinary CAs. Turning verification off is not an option (ADR
0019's spirit applies to every outbound call): the root is added beside the store's own roots, for that one host.

**No list of chats, no `update_id`.** `GET /chats` was removed in 2026, and MAX sends no stable id with an update, only
the update's type, its `timestamp` and the ids of what it is about, which is what deduplication must use: MAX retries a
failed delivery up to 10 times.

**Webhook or long polling, never both.** A subscription needs HTTPS on port 443 and a certificate MAX accepts;
`GET /updates` works anywhere. Telegram's rule (ADO 0170 §5) carries over: a webhook where the internet reaches this
server properly, polling otherwise.

## Decision

1. **A connector of ours** (`native: true`, `auth: ["api_key"]`): each workspace makes a bot at business.max.ru and
   pastes its token. Three scopes, as the platform's own permissions split: `messages.read` (chats, messages, comments,
   members), `messages.write` (send, edit, pin, files, comments, answering a button) and `chats.admin` (removing and
   blocking people, a chat's title and description, its admins, leaving). Deleting a message is sensitive in `write`;
   every `chats.admin` tool is sensitive, and replacing the admins' list asks every time (`askAlways`: MAX has no
   partial edit, so one call can take rights from people).
2. **The certificate is an installation secret, not a Vault item.** `MAX_ROOT_CA_PATH` wins; else the PEM its owner
   pastes in Settings › Connectors, sealed like the GIPHY key (ADR 0091) and audited, read again within a minute so a
   change in another replica lands. `maxFetch` adds it with Bun's `tls.ca`, and only for `platform-api2.max.ru`. A
   certificate that is no PEM is refused before it is stored (`max_ca_invalid`); the variable's own file is read once at
   boot. Never `rejectUnauthorized: false`.
3. **What the bot heard, we keep** (`max_updates`, 30 days, `maxPurge`): one row per update with a dedupe key
   (`update_type:timestamp:mid:chat_id:callback_id`), plus the bot's own sends, so `list_chats` and `read_messages` have
   something to read; MAX keeps a bot's updates briefly and has no history method.
4. **Delivery.** `connected()` subscribes (`POST /subscriptions` with a `[A-Za-z0-9_-]` secret) when `PUBLIC_URL` is
   https on 443, else takes the subscription off and the worker polls `GET /updates`, keeping MAX's `marker` on
   `connector_connections.poll_cursor`. The webhook answers 200 well inside MAX's 30 seconds, compares
   `X-Max-Bot-Api-Secret` in constant time, and is deduplicated by the same key, so a retried delivery fires a routine
   once.
5. **`max.message` as a routine trigger** (ADR 0130): a dialog with the bot, or a mention or reply in a chat. Filters
   for other update types (a button's press, a comment) come with the approvals work, not this change.
6. **MAX's own text rules** are the tool's: `format` is MAX's markdown or HTML (bold, italic, underline, strike, inline
   code, highlight, quote, headings, links, mentions; lists, tables and rules arrive as plain text), and 4,000
   characters of raw text is the cap, so a longer text goes as several messages, split at a paragraph break or a space
   and never inside a character outside the BMP (`splitMaxText`).
7. **Team and personal MAX bots.** One active connection per catalog connector for the team and one for each person
   (ADR 0099's split): a team bot is the workspace's, a personal one its person's own and serves only that person's
   runs. The MAX store page offers an admin «reconnect/connect the team bot» and «add/connect/reconnect a personal
   bot», and any other member only their own personal bot; an admin can hold both at once. The connection stores the
   bot's display name and avatar; opening the bot's card asks `GET /me` again, keeps what it answers and falls back to
   the stored details when MAX is unreachable. The picture is served through our own `/api/app/connector-avatars/…`
   route under the session, never from the vendor's URL, and falls back to MAX's brand mark. The connection's card
   shows the bot's handle, name, numeric id and whether it is the team's or personal. The store page and the connect
   form also state briefly that MAX's API needs the Russian Ministry of Digital Development certificate, so the
   requirement is not a surprise.

## Consequences

- A self-hosted server without the certificate (or `MAX_ROOT_CA_PATH`) has the connector listed but every call answers
  that the server doesn't trust MAX's certificate: the way out is one paste, not a bug report.
- MAX's API takes 30 calls a second, and `POST /answers` 2 a second per chat; a refusal (`429`) reaches the agent as
  `connector.rate_limited` with the time, and a revoked token as `connector.needs_reconnect` on its connection.
- MAX's API is the platform's, so its edits are breaking sometimes (the retired `GET /chats`, the retired add-members
  call): the connector's tools are its surface, and a tool that stops working is removed from the catalog, not silently
  kept.
- Attachments are three steps (ask where to upload, upload, attach) and media is processed after the upload
  (`attachment.not.ready` for an image, `errors.process.attachment.file.not.processed` for a file): `send_file`
  retries the send with a backoff, as MAX's own clients do. An image comes back as `{ photos: { "0": { token } } }`
  and is attached under that `photos` map; a file as a plain `token` (both checked against the live API, 2026-12-16).
- MAX refuses `pin` and the member list in a dialog (`Method is not available for dialogs`): the tools say so and reach
  groups and channels only.
- `POST /answers` accepts `notification`, but MAX shows no toast for it on web or Android (2026-12, live check: the
  reply is `success: true` and nothing appears); the pressed message's text (`message.text`) is what changes. The tool
  says so and tells the agent to answer with `text`.
- Own comments, own renames and other changes the bot makes itself send no update back: the cache is refreshed from
  the API answers (`storeMaxChatMeta`, `refreshMaxChat`).
- A received file is kept in `max_updates` by its name (`[file report.pdf]`, a picture as `[image]`); its bytes are not
  kept there. `download_file` fetches the attachment's `payload.url` (up to 50 MB, the Drive's limit) and saves it in
  the Drive as an untrusted by-product of the run (`NativeCall.saveFile`).
- The UI names the certificate after the Ministry of Digital Development of Russia (Сертификат Минцифры России), and
  shows its settings only inside the MAX connector (its store page and a connected MAX's dialog). Removing the last
  active MAX connection deletes the saved certificate (`dropConnection`), so nothing stays behind for a connector the
  installation no longer has.
- The MAX mini-app (`window.WebApp`, `@maxhub/max-ui`) is a later change: it needs `initData` validated on the server
  and a session of its own, and is not part of this connector.
