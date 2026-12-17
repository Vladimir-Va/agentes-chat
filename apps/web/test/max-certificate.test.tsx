import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { MaxRootCa } from "@agenteschat/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { CATALOG, createFakeApi, type FakeState, MAX_CONNECTOR, meWithRole, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

const OFF: MaxRootCa = { source: null, hint: null, state: "off" };
const PEM = `-----BEGIN CERTIFICATE-----\n${"A".repeat(120)}\n-----END CERTIFICATE-----`;

const withMax = (api: ReturnType<typeof createFakeApi>) => {
  api.connectors.catalog = async () => ({ ...CATALOG, connectors: [...CATALOG.connectors, MAX_CONNECTOR] });
  return api;
};

/** Settings, with MAX's page in the app store open: where its certificate settings live. */
const MAX_PAGE = `/org/${ORG_ID}/settings/connectors?apps=store&app=max`;

const go = async (patch: Partial<FakeState> = {}, route = MAX_PAGE) => {
  const state = seedState(patch);
  const r = await renderApp(route, { api: withMax(createFakeApi(state)) });
  await settle(8);
  return { ...r, state };
};
const card = () =>
  screen().getByRole("region", { name: "Certificado do Ministério da Transformação Digital da Rússia" });
const click = async (el: Element, rounds = 4) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};
const type = (el: Element, value: string) => act(async () => fireEvent.change(el, { target: { value } }));
const calls = (state: FakeState, method: string) => state.calls.filter((c) => c.method === method).map((c) => c.args);

describe("MAX's team and personal bots (ADR 0281)", () => {
  const base = seedState();
  const meId = base.me?.user.id ?? "";
  const AVATAR =
    "/api/app/connector-avatars/00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000002/0123456789ab";
  const maxConn = (patch: Partial<NonNullable<FakeState["connections"][number]>> = {}) => ({
    ...(base.connections[0] as NonNullable<FakeState["connections"][number]>),
    id: "conn-max",
    connector: "max",
    label: "MAX",
    serverUrl: "https://platform-api2.max.ru",
    authType: "api_key",
    accountLabel: "@acme_max_bot",
    accountName: "Acme Bot",
    accountAvatarUrl: AVATAR,
    accountId: "4242",
    ownerUserId: null,
    ...patch,
  });

  test("an admin with no MAX connection sees connecting the team bot and adding a personal one", async () => {
    await go({ connections: [] });
    expect(screen().getByRole("button", { name: "Conectar bot do time" })).toBeTruthy();
    expect(screen().getByRole("button", { name: "Adicionar bot pessoal" })).toBeTruthy();
    // The card says how the bot works and that MAX's API needs the Ministry certificate.
    expect(screen().getAllByText("Como o bot MAX funciona").length).toBeGreaterThan(0);
    expect(document.body.textContent).toContain("certificado do Ministerio da Transformacao Digital da Russia");
  });

  test("an admin with the team bot sees reconnecting it and connecting a personal bot", async () => {
    await go({ connections: [maxConn()] });
    expect(screen().getByRole("button", { name: "Reconectar bot do time" })).toBeTruthy();
    expect(screen().getByRole("button", { name: "Conectar bot pessoal" })).toBeTruthy();
  });

  test("an admin with both bots sees reconnecting each of them", async () => {
    await go({ connections: [maxConn(), maxConn({ id: "conn-max-me", label: "MAX 2", ownerUserId: meId })] });
    expect(screen().getByRole("button", { name: "Reconectar bot do time" })).toBeTruthy();
    expect(screen().getByRole("button", { name: "Reconectar bot pessoal" })).toBeTruthy();
  });

  test("the connected MAX row names the bot between its handle and the tool count", async () => {
    await go({ maxRootCa: OFF, connections: [maxConn()] }, `/org/${ORG_ID}/settings/connectors`);
    const row = document.querySelector(".store-list .store-item__text")?.textContent ?? "";
    expect(row).toContain("@acme_max_bot");
    expect(row).toContain("Acme Bot");
    expect(row).toMatch(/ferramenta/);
  });

  test("a member without the team's permission only gets their own bot's choice", async () => {
    const state = seedState({ connections: [maxConn()] });
    meWithRole(state, []);
    await renderApp(MAX_PAGE, { api: withMax(createFakeApi(state)) });
    await settle(8);
    expect(screen().queryByRole("button", { name: "Reconectar bot do time" })).toBeNull();
    expect(screen().getByRole("button", { name: "Adicionar bot pessoal" })).toBeTruthy();
  });

  test("the connected bot's card shows its name, picture, handle, id and that it is the team's", async () => {
    const { state } = await go(
      { maxRootCa: OFF, connections: [maxConn()] },
      `/org/${ORG_ID}/settings/connectors?service=on:conn-max`,
    );
    expect(document.body.textContent).toContain("Acme Bot");
    expect(document.body.textContent).toContain("@acme_max_bot");
    expect(document.body.textContent).toContain("ID do bot: 4242");
    expect(document.body.textContent).toContain("Bot do time");
    const img = document.querySelector(`img[src="${AVATAR}"]`);
    expect(img).toBeTruthy();
    expect(calls(state, "connectors.refreshAccount").length).toBeGreaterThan(0);
  });

  test("a personal MAX bot's card says it is personal, and a fresh answer from MAX updates its details", async () => {
    const state = seedState({
      maxRootCa: OFF,
      connections: [maxConn({ id: "conn-max-me", ownerUserId: meId, accountName: "Old Name", accountId: "1" })],
    });
    const api = withMax(createFakeApi(state));
    const original = api.connectors.refreshAccount;
    api.connectors.refreshAccount = async (orgId, id) => ({
      ...(await original(orgId, id)),
      accountName: "New Name",
      accountId: "9999",
      accountLabel: "@new_bot",
    });
    await renderApp(`/org/${ORG_ID}/settings/connectors?service=on:conn-max-me`, { api });
    await settle(10);
    expect(document.body.textContent).toContain("Bot pessoal");
    expect(document.body.textContent).toContain("New Name");
    expect(document.body.textContent).toContain("@new_bot");
    expect(document.body.textContent).toContain("ID do bot: 9999");
  });
});

describe("MAX's certificate inside the MAX connector (ADR 0281)", () => {
  test("nobody but the server's owner sees it", async () => {
    await go();
    expect(
      screen().queryByRole("region", { name: "Certificado do Ministério da Transformação Digital da Rússia" }),
    ).toBeNull();
    expect(document.body.textContent).not.toMatch(/MAX_ROOT_CA_PATH/);
  });

  test("it is not on the connectors page itself, only on MAX's page", async () => {
    const state = seedState({ maxRootCa: OFF });
    await renderApp(`/org/${ORG_ID}/settings/connectors`, { api: withMax(createFakeApi(state)) });
    await settle(8);
    expect(
      screen().queryByRole("region", { name: "Certificado do Ministério da Transformação Digital da Rússia" }),
    ).toBeNull();
  });

  test("a connected MAX connector's dialog keeps it too, and another connector's does not", async () => {
    const base = seedState();
    const maxConn = {
      ...(base.connections[0] as NonNullable<FakeState["connections"][number]>),
      id: "conn-max",
      connector: "max",
      label: "MAX",
      serverUrl: "https://platform-api2.max.ru",
      authType: "api_key",
      accountLabel: "@acme_max_bot",
    };
    await go({ maxRootCa: OFF, connections: [maxConn] }, `/org/${ORG_ID}/settings/connectors?service=on:conn-max`);
    expect(card()).toBeTruthy();
    cleanup();
    await go({ maxRootCa: OFF }, `/org/${ORG_ID}/settings/connectors?service=on:conn-gh`);
    expect(
      screen().queryByRole("region", { name: "Certificado do Ministério da Transformação Digital da Rússia" }),
    ).toBeNull();
  });

  test("off: the card offers the file or the paste right away, and says the name once saved", async () => {
    const { state } = await go({ maxRootCa: OFF });
    expect(card().querySelector(".ac-chip")?.textContent).toBe("Desligado");
    // The zone stands on the card before anything is pressed: a file can just be dropped on it.
    expect(within(card()).getByText("Ou solte o arquivo aqui")).toBeTruthy();
    await click(within(card()).getByRole("button", { name: "Ou colar o texto" }));
    const field = within(card()).getByLabelText(
      "Certificado do Ministério da Transformação Digital da Rússia",
    ) as HTMLTextAreaElement;
    expect(document.activeElement === field).toBe(true);
    await type(field, `no certificate ${"x".repeat(80)}`);
    const save = within(card()).getByRole("button", { name: "Salvar chave" });
    await click(save);
    expect(within(card()).getByText("Esse arquivo não é um certificado PEM.")).toBeTruthy();

    await type(field, PEM);
    await click(within(card()).getByRole("button", { name: "Salvar chave" }));
    expect(calls(state, "system.saveMaxRootCa")).toHaveLength(2);
    expect(card().querySelector(".ac-chip")?.textContent).toBe("Ligado");
    expect(card().textContent).toContain("Russian Trusted Root CA");
  });

  test("a file chosen on the card's own zone opens the field with it, and goes up", async () => {
    const { state } = await go({ maxRootCa: OFF });
    const picker = within(card()).getByLabelText("Escolher o arquivo") as HTMLInputElement;
    const file = new File([PEM], "russian_trusted_root_ca.pem", { type: "application/x-pem-file" });
    await act(async () => fireEvent.change(picker, { target: { files: [file] } }));
    await settle(4);
    expect(card().textContent).toContain("russian_trusted_root_ca.pem");
    expect(
      (
        within(card()).getByLabelText(
          "Certificado do Ministério da Transformação Digital da Rússia",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe(PEM);
    await click(within(card()).getByRole("button", { name: "Salvar chave" }));
    expect(calls(state, "system.saveMaxRootCa")).toHaveLength(1);
    expect(card().querySelector(".ac-chip")?.textContent).toBe("Ligado");
  });

  test("a file too large is refused here, and nothing is sent", async () => {
    const { state } = await go({ maxRootCa: OFF });
    const picker = within(card()).getByLabelText("Escolher o arquivo") as HTMLInputElement;
    const big = new File(["x".repeat(70 * 1024)], "big.pem");
    await act(async () => fireEvent.change(picker, { target: { files: [big] } }));
    await settle(4);
    expect(
      within(card()).getByText("Esse arquivo tem mais de 64 KB: o certificado tem alguns kilobytes."),
    ).toBeTruthy();
    expect(calls(state, "system.saveMaxRootCa")).toHaveLength(0);
  });
  test("a file dropped on the card is read as choosing one is, and the field says so", async () => {
    const { state } = await go({ maxRootCa: OFF });
    const zone = within(card()).getByText("Ou solte o arquivo aqui").parentElement as HTMLElement;
    const file = new File([PEM], "russian_trusted_root_ca.pem");
    const dataTransfer = { files: [file], types: ["Files"] };
    await act(async () => fireEvent.dragOver(zone, { dataTransfer }));
    await act(async () => fireEvent.drop(zone, { dataTransfer }));
    await settle(4);
    expect(card().textContent).toContain("russian_trusted_root_ca.pem");
    await click(within(card()).getByRole("button", { name: "Salvar chave" }));
    expect(calls(state, "system.saveMaxRootCa")).toHaveLength(1);
  });

  test("a drop of something else (text, a link) is left to the page", async () => {
    const { state } = await go({ maxRootCa: OFF });
    const zone = within(card()).getByText("Ou solte o arquivo aqui").parentElement as HTMLElement;
    await act(async () => fireEvent.drop(zone, { dataTransfer: { files: [], types: ["text/plain"] } }));
    await settle(2);
    expect(within(card()).queryByLabelText("Certificado do Ministério da Transformação Digital da Rússia")).toBeNull();
    expect(calls(state, "system.saveMaxRootCa")).toHaveLength(0);
  });

  test("the download button fetches and sets it up in one press", async () => {
    const { state } = await go({ maxRootCa: OFF });
    await click(within(card()).getByRole("button", { name: "Baixar e configurar" }));
    expect(calls(state, "system.downloadMaxRootCa")).toHaveLength(1);
    expect(card().querySelector(".ac-chip")?.textContent).toBe("Ligado");
  });

  test("a download that fails opens the form with the reason, so the file can be pasted", async () => {
    const { state } = await go({ maxRootCa: OFF, maxRootCaDownloadFails: true });
    await click(within(card()).getByRole("button", { name: "Baixar e configurar" }));
    expect(calls(state, "system.downloadMaxRootCa")).toHaveLength(1);
    // The manual way is open, with why the automatic one didn't work.
    expect(within(card()).getByLabelText("Certificado do Ministério da Transformação Digital da Rússia")).toBeTruthy();
    expect(card().querySelector(".ac-field__error")?.textContent).toContain("MAX");
    expect(card().querySelector(".ac-chip")?.textContent).toBe("Desligado");
  });

  test("from the server's settings it is read-only here, and says where it is set", async () => {
    await go({ maxRootCa: { source: "env", hint: "Russian Trusted Root CA", state: "ok" } });
    expect(card().textContent).toContain("MAX_ROOT_CA_PATH");
    expect(within(card()).queryByRole("button", { name: "Salvar chave" })).toBeNull();
  });
});
