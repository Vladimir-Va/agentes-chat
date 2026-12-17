import { X509Certificate } from "node:crypto";
import type { KeyWrapper } from "@agenteschat/adapters";
import { type Database, type Executor, eq, schema } from "@agenteschat/db";
import { type AuditEntry, auditEveryOrg } from "../../audit";
import { openSecret, sealSecret } from "../../crypto";
import { ConflictError, ValidationError } from "../../errors";

const { instanceSecrets } = schema;

/**
 * The Russian Trusted Root CA (Минцифры) for the MAX connector (ADR 0281). `platform-api2.max.ru` is signed by it, and
 * no stock Node, Bun or Docker trust store has it, so every call fails with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`.
 * `MAX_ROOT_CA_PATH` wins; else the certificate its owner pasted in Settings, kept like the GIPHY key (ADR 0091):
 * sealed, checked before it is kept, never returned, its fingerprint's tail shown. Read on every call, so a saved
 * certificate works without a restart.
 *
 * Verification is never turned off: `maxFetch` adds the certificate beside the request's own options and nothing sets
 * `rejectUnauthorized: false`.
 */

const NAME = "max_root_ca";
const AAD = `instance-secret|${NAME}`;
const REREAD_MS = 60_000;
/** Bumped when the saved certificate is deleted, so every reader drops what it held at once. */
let drops = 0;
/** The certificate the docs give out; a hint of it, not a pin: a rotated one that still verifies is kept. */
export const RUSSIAN_TRUSTED_ROOT_SHA256 =
  "D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31";

export type MaxRootCaState = "off" | "ok" | "invalid";

export interface MaxRootCaView {
  source: "env" | "settings" | null;
  /** The certificate's subject CN (its "name"), never the bytes. */
  hint: string | null;
  state: MaxRootCaState;
}

export interface MaxRootCa {
  /** Resolves once the saved certificate was read, so `ca()` is right from the first request. */
  ready(): Promise<void>;
  /** The PEM for a call now; null: none. Synchronous: a saved one read a minute ago is read again behind the call. */
  ca(): string | null;
  view(): Promise<MaxRootCaView>;
  /** Checked before it is kept: a file that parses as no certificate is never stored. */
  save(pem: string, userId: string): Promise<MaxRootCaView>;
  /**
   * Fetched from the regulator, checked with a real handshake to MAX, then saved. A certificate that opens no
   * connection to `platform-api2.max.ru` is refused and nothing is stored.
   */
  download(userId: string, http?: typeof fetch): Promise<MaxRootCaView>;
  remove(userId: string): Promise<MaxRootCaView>;
}

/** Where the regulator hands the root out; the first that answers with a certificate is the one used. */
export const MAX_ROOT_CA_URLS = [
  "https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt",
  "https://www.gosuslugi.ru/content/lending/russian_trusted_root_ca_pem.crt",
] as const;

/** The certificate's name, or null when the text is no PEM certificate at all. */
export function parseRootCa(pem: string): { cn: string; fingerprint: string } | null {
  const text = pem.replace(/\\r\\n/g, "\n").trim();
  if (!text.includes("BEGIN CERTIFICATE")) return null;
  try {
    // The first of several certificates is enough: a bundle's root is what the chain needs.
    const first = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(text)?.[0];
    if (!first) return null;
    const cert = new X509Certificate(first);
    const cn = /CN=([^,\n/]+)/.exec(cert.subject)?.at(1)?.trim() ?? "certificate";
    return { cn, fingerprint: cert.fingerprint256 };
  } catch {
    return null;
  }
}

const envError = () =>
  new ConflictError("The MAX certificate is set in this server's settings (MAX_ROOT_CA_PATH).", "max_ca_env");
const invalidError = () => new ValidationError("That file is no PEM certificate.", "max_ca_invalid");
const downloadError = () =>
  new ValidationError("The regulator's address didn't hand out a certificate.", "max_ca_download_failed");
const handshakeError = () =>
  new ValidationError(
    "That certificate doesn't open a connection to MAX: nothing was changed.",
    "max_ca_handshake_failed",
  );

/** Deletes the saved certificate, with a row in each organization's log. Processes drop it at their next read. */
export async function deleteMaxRootCa(tx: Executor, actor: AuditEntry["actor"]) {
  const [gone] = await tx
    .delete(instanceSecrets)
    .where(eq(instanceSecrets.name, NAME))
    .returning({ hint: instanceSecrets.keyHint });
  if (gone) await auditEveryOrg(tx, NAME, actor, "max.ca_removed", { hint: gone.hint });
  drops += 1;
}

export function createMaxRootCa(deps: {
  db: Database;
  keyWrapper: KeyWrapper;
  keyWrappers: KeyWrapper[];
  /** The PEM `MAX_ROOT_CA_PATH` named, already read (null: unset or unreadable). */
  envPem?: string | null;
  now?: () => number;
}): MaxRootCa {
  const now = deps.now ?? Date.now;
  const env = deps.envPem ? parseRootCa(deps.envPem) : null;
  const envPem = env ? (deps.envPem ?? null) : null;
  let saved: { pem: string | null; hint: string; at: number } | null = null;
  let readAt = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> | null = null;
  let changes = 0;
  let seenDrops = drops;

  async function read() {
    const before = changes;
    const [row] = await deps.db.select().from(instanceSecrets).where(eq(instanceSecrets.name, NAME));
    const at = row ? row.updatedAt.getTime() : null;
    let opened: string | null | undefined;
    if (row && saved?.at !== at) opened = await openSecret(deps.keyWrappers, row, AAD).catch(() => null);
    if (before !== changes) return;
    readAt = now();
    if (!row || at === null) saved = null;
    else if (opened !== undefined) saved = { pem: opened, hint: row.keyHint, at };
  }
  const refresh = (): Promise<void> => {
    if (envPem) return Promise.resolve();
    const forced = seenDrops !== drops;
    if (forced) seenDrops = drops;
    if (!forced && now() - readAt < REREAD_MS) return Promise.resolve();
    if (reading) {
      return forced
        ? reading.then(() => {
            readAt = Number.NEGATIVE_INFINITY;
            return refresh();
          })
        : reading;
    }
    reading = read().finally(() => {
      reading = null;
    });
    return reading;
  };
  const initial = refresh();
  initial.catch(() => {});

  const snapshot = (): MaxRootCaView => {
    if (envPem) return { source: "env", hint: env?.cn ?? null, state: "ok" };
    if (!saved) return { source: null, hint: null, state: "off" };
    return { source: "settings", hint: saved.hint, state: saved.pem ? "ok" : "invalid" };
  };
  const changed = (next: typeof saved) => {
    saved = next;
    readAt = now();
    changes++;
  };

  return {
    ready: () => initial,
    ca() {
      if (envPem) return envPem;
      refresh().catch(() => {});
      return saved?.pem ?? null;
    },
    async view() {
      await refresh();
      return snapshot();
    },
    async save(pem, userId) {
      if (envPem) throw envError();
      const parsed = parseRootCa(pem);
      if (!parsed) throw invalidError();
      return store(pem, parsed, userId);
    },
    /**
     * The regulator's own file, fetched here (never in the browser, which may not reach it), checked, and proved with
     * a handshake to MAX before it is kept: a certificate that gets no answer from MAX is not written, so the form
     * that opens next is the one that works.
     */
    async download(userId, http = fetch) {
      if (envPem) throw envError();
      let pem: string | null = null;
      for (const url of MAX_ROOT_CA_URLS) {
        try {
          const res = await http(url, { signal: AbortSignal.timeout(15_000) });
          if (!res.ok) continue;
          const text = await res.text();
          if (parseRootCa(text)) {
            pem = text;
            break;
          }
        } catch {
          // A regulator's address that doesn't answer (or a network that can't reach it): the next one, then refusal.
        }
      }
      if (!pem) throw downloadError();
      const parsed = parseRootCa(pem);
      if (!parsed) throw invalidError();

      // The proof: MAX's own host answers with this certificate in the store. A refusal is not reached here, only a
      // handshake that fails, and that leaves nothing saved.
      try {
        const probe = await http(`${MAX_API_BASE}/me`, {
          headers: { authorization: "probe" },
          tls: { ca: pem },
          signal: AbortSignal.timeout(20_000),
        } as RequestInit & { tls: { ca: string } });
        // 401 (a bad token) is the handshake working: anything answered at all means the chain was accepted.
        if (probe.status >= 500) throw handshakeError();
      } catch (error) {
        if (error instanceof ValidationError) throw error;
        throw handshakeError();
      }
      return store(pem, parsed, userId);
    },
    async remove(userId) {
      if (envPem) throw envError();
      await deps.db.transaction((tx) => deleteMaxRootCa(tx, { type: "person", id: userId }));
      changed(null);
      return snapshot();
    },
  };

  /** Seals and keeps a certificate that was already fetched and checked. */
  async function store(pem: string, parsed: { cn: string; fingerprint: string }, userId: string) {
    const values = {
      ...(await sealSecret(deps.keyWrapper, pem.trim(), AAD)),
      keyHint: parsed.cn,
      updatedBy: userId,
      updatedAt: new Date(),
    };
    await deps.db.transaction(async (tx) => {
      await tx
        .insert(instanceSecrets)
        .values({ name: NAME, ...values })
        .onConflictDoUpdate({ target: instanceSecrets.name, set: values });
      await auditEveryOrg(tx, NAME, { type: "person", id: userId }, "max.ca_saved", { hint: values.keyHint });
    });
    changed({ pem: pem.trim(), hint: values.keyHint, at: values.updatedAt.getTime() });
    return snapshot();
  }
}

/** The MAX API's host, the one signed by the certificate above. */
export const MAX_API_HOST = "platform-api2.max.ru";
export const MAX_API_BASE = `https://${MAX_API_HOST}`;

/** Where the installation's certificate is, set once by the server (`createMaxRootCa(...).ca`). Null: none. */
let current: (() => string | null) | null = null;
export function setMaxRootCa(read: (() => string | null) | null) {
  current = read;
}

/**
 * `http` with the certificate trusted for MAX's API host only, so upload hosts (`iu.oneme.ru`, `omub.okcdn.ru`) and
 * every other call keep the store's own roots. A test's fake `http` gets the same options and ignores them.
 */
export function maxFetch(http: typeof fetch = fetch): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const ca = current?.() ?? null;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!ca || !URL.canParse(url) || new URL(url).hostname !== MAX_API_HOST) return http(input, init);
    return http(input, { ...init, tls: { ca } } as RequestInit);
  }) as typeof fetch;
}
