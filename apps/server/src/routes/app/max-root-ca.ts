import { isAgentesCloud, type MaxRootCa, NotFoundError, pinnedOwner, ValidationError } from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
import { type AppDeps, body, createAppRouter, errors, json, requireSession, security } from "./context";

const tags = ["System"];

const CaView = z
  .object({
    source: z
      .enum(["env", "settings"])
      .nullable()
      .openapi({ description: "`env`: `MAX_ROOT_CA_PATH`, read-only here. `settings`: pasted here. Null: none." }),
    hint: z
      .string()
      .nullable()
      .openapi({ description: "The certificate's name (its CN). Its bytes are never returned." }),
    state: z.enum(["off", "ok", "invalid"]).openapi({
      description:
        "`invalid`: a saved certificate that doesn't open on this server (another `AGENTES_SECRET`). `off`: none, and the MAX connector can't reach MAX.",
    }),
  })
  .openapi("MaxRootCa");

const Pem = z.object({
  pem: z
    .string()
    .trim()
    .min(64)
    .max(64 * 1024)
    .openapi({
      description:
        "The certificate as a PEM file, as gu-st.ru gives it out. Checked before it is stored: a file that parses as no certificate is 422 `max_ca_invalid`.",
    }),
});

/** Limits pasting certificates through this server, so it can't be used to churn rows. */
const WRITES = { limit: 10, windowMs: 60_000 };

const notFound =
  "404 for everyone but the installation's pinned owner (ADR 0073), and on agentes.chat itself (its own servers set `MAX_ROOT_CA_PATH`).";
const tooMany = { 429: errorResponse("Too many tries (`rate_limited`)") };

/**
 * MAX's Russian Trusted Root CA (ADR 0281): only the installation's pinned owner, and never on agentes.chat's own
 * servers. `platform-api2.max.ru` is signed by it and no stock trust store has it, so without this (or the variable)
 * the MAX connector answers that the server doesn't trust the Ministry's certificate.
 */
export function maxRootCaRoutes(deps: AppDeps) {
  const { db, config } = deps;
  const app = createAppRouter(deps);
  // Both the card's own address and its one press: a middleware on the exact path doesn't cover a path under it.
  app.use("/max-root-ca", requireSession(deps.auth));
  app.use("/max-root-ca/*", requireSession(deps.auth));

  const ownerOnly = async (userId: string): Promise<MaxRootCa> => {
    const maxRootCa = deps.extras?.maxRootCa;
    if (!maxRootCa || isAgentesCloud(config.PUBLIC_URL) || (await pinnedOwner(db)) !== userId)
      throw new NotFoundError();
    return maxRootCa;
  };
  const allowed = async (userId: string) =>
    (await deps.adapters.rateLimiter.consume(`max-ca:${userId}`, WRITES)).allowed;

  app.openapi(
    createRoute({
      method: "get",
      path: "/max-root-ca",
      tags,
      summary: "Russian Ministry of Digital Development certificate: where it comes from, its name and its state",
      description: notFound,
      security,
      responses: { 200: json(CaView), 401: errors[401], 404: errors[404] },
    }),
    async (c) => {
      const ca = await ownerOnly(c.get("user").id);
      return c.json(await ca.view(), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/max-root-ca",
      tags,
      summary: "Add or replace the Russian Ministry of Digital Development certificate",
      description: `${notFound} Checked before it is kept: a file that parses as no certificate is not stored (422 \`max_ca_invalid\`). 409 \`max_ca_env\` while \`MAX_ROOT_CA_PATH\` is set. Every MAX call in every workspace trusts it at once. Recorded in every workspace's audit log, with the certificate's name.`,
      security,
      request: { body: body(Pem) },
      responses: {
        200: json(CaView),
        ...errors,
        422: errorResponse("That file is no PEM certificate (`max_ca_invalid`)"),
        ...tooMany,
      },
    }),
    async (c) => {
      const user = c.get("user");
      const ca = await ownerOnly(user.id);
      if (!(await allowed(user.id))) return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      try {
        return c.json(await ca.save(c.req.valid("json").pem, user.id), 200);
      } catch (error) {
        if (error instanceof ValidationError && error.code === "max_ca_invalid") {
          return apiError(c, 422, error.code, error.message);
        }
        throw error;
      }
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/max-root-ca/download",
      tags,
      summary: "Fetch the Russian Ministry of Digital Development certificate from the regulator and set it up",
      description: `${notFound} Fetched by the server (a browser in another network may not reach gu-st.ru), checked, and proved with a handshake to \`platform-api2.max.ru\`; a certificate MAX doesn't answer with is not stored (422 \`max_ca_handshake_failed\`), and one the regulator doesn't hand out is refused as \`max_ca_download_failed\`. 409 \`max_ca_env\` while \`MAX_ROOT_CA_PATH\` is set. Recorded in every workspace's audit log.`,
      security,
      responses: {
        200: json(CaView),
        ...errors,
        422: errorResponse(
          "No certificate came, or it opens no connection to MAX (`max_ca_download_failed`, `max_ca_handshake_failed`)",
        ),
        ...tooMany,
      },
    }),
    async (c) => {
      const user = c.get("user");
      const ca = await ownerOnly(user.id);
      if (!(await allowed(user.id))) return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      try {
        return c.json(await ca.download(user.id, deps.extras?.http), 200);
      } catch (error) {
        if (
          error instanceof ValidationError &&
          (error.code === "max_ca_download_failed" ||
            error.code === "max_ca_handshake_failed" ||
            error.code === "max_ca_invalid")
        ) {
          return apiError(c, 422, error.code, error.message);
        }
        throw error;
      }
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/max-root-ca",
      tags,
      summary: "Remove the Russian Ministry of Digital Development certificate",
      description: `${notFound} 409 \`max_ca_env\` while \`MAX_ROOT_CA_PATH\` is set. MAX calls stop working in every workspace at once. Recorded in every workspace's audit log.`,
      security,
      responses: { 200: json(CaView), 401: errors[401], 404: errors[404], 409: errors[409] },
    }),
    async (c) => {
      const user = c.get("user");
      const ca = await ownerOnly(user.id);
      return c.json(await ca.remove(user.id), 200);
    },
  );

  return app;
}
