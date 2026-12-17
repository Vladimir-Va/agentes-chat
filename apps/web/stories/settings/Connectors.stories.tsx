import type { Meta, StoryObj } from "@storybook/react-vite";
import { CATALOG, MAX_CONNECTOR } from "../../test/fake-api";
import { ORG_ID } from "../app";
import { asMember, settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/Connectors",
  parameters: { covers: { route: "/org/$orgId/settings/$section" } },
} satisfies Meta;
export default meta;

/** Settings › Connectors, as the workspace's owner sees it. */
export const Connectors: StoryObj = { ...settingsScreen(`/org/${ORG_ID}/settings/connectors`), tags: ["long-text"] };

/** The same section for a member with no extra permissions. */
export const Member: StoryObj = settingsScreen(`/org/${ORG_ID}/settings/connectors`, { state: asMember });

/** The installation's owner's view of the Russian Ministry of Digital Development certificate (ADR 0281), inside
 * MAX's page in the app store, already pasted. */
export const MaxCertificate: StoryObj = settingsScreen(`/org/${ORG_ID}/settings/connectors?apps=store&app=max`, {
  state: (s) => {
    s.maxRootCa = { source: "settings", hint: "Russian Trusted Root CA", state: "ok" };
    return s;
  },
  prepare: (api) => {
    api.connectors.catalog = async () => ({ ...CATALOG, connectors: [...CATALOG.connectors, MAX_CONNECTOR] });
  },
});
