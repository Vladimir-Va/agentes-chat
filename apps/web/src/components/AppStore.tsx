import {
  isPluginId,
  type PluginId,
  pluginBusy,
  useCatalog,
  useConnections,
  useCustomServers,
  useDatabases,
  useMailAccounts,
  useMailProviders,
  usePluginCatalog,
  usePlugins,
} from "@agenteschat/client";
import { connectedIds, connectedItems, fromConnection, personalAllowed } from "@agenteschat/client/lib/connected";
import { connectChoices } from "@agenteschat/client/lib/connector-use";
import { choiceOf } from "@agenteschat/client/lib/mail";
import { ownerScopeOf } from "@agenteschat/client/lib/owner-split";
import { can } from "@agenteschat/client/lib/permissions";
import { Button, Dialog, DialogSections, Icon, type IconName, SearchField } from "@agenteschat/ui";
import { Link, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type AppStoreRequest, appStoreReturn } from "@/components/app-store-context";
import { ConnectFlow, type FlowState, useConnectorReturn } from "@/components/ConnectFlow";
import {
  type CatalogChoice,
  type CatalogEntry,
  matchEntries,
  ServiceDialog,
  StoreEmpty,
  StoreFeatured,
  StoreFoot,
  StoreRows,
  StoreSkeleton,
  type StoreTab,
  useCatalogEntries,
} from "@/components/ConnectorCatalog";
import { DatabaseConnectFlow, type DatabaseFlowState } from "@/components/DatabaseConnect";
import { MailConnectFlow, type MailFlowState, mailChoices } from "@/components/MailConnect";
import { useOrg } from "@/components/org-context";
import { PluginFlow, type PluginFlowState } from "@/components/plugins/PluginFlow";
import { useDirectory } from "@/hooks/useDirectory";

/** Each category's mark in the store's list, as a shelf's sign. */
const CATEGORY_ICONS: Record<StoreTab, IconName> = {
  featured: "star",
  dev: "code",
  product: "issues",
  docs: "document",
  data: "database",
  payments: "wallet",
  sales: "chart",
  support: "question",
  marketing: "sparkle",
  automation: "bolt",
  social: "members",
  email: "mail",
  messaging: "message",
  appStores: "phone",
};

/** The list's mark while a search shows: no category is the page then. */
const SEARCHING = "search";

/** How long a closing dialog takes to leave (`--dur-fast` and a frame): the store lets go after it. */
const CLOSE_MS = 200;

/**
 * The app store ("Loja de apps"), one dialog over whatever page opened it (ADR 0016 addendum of 2026-12-13): the
 * categories in a list beside the page, "Featured" first (the suggestions as features, then a row of services per
 * category), a search over every service, and a line per service that opens its page over the store, where it
 * connects; a service the store doesn't list connects by its address in the connect dialog. Connecting goes straight
 * to the service's page and comes back to the page the store was over (`appStoreReturn`), where connecting ends (the
 * app's routine and one notice with Ajustar): who manages apps adds the team's, everyone else their own, and
 * "Configurações avançadas" on a service's page opens what that assumes. Who manages apps also installs plugins on an
 * agent (ADR 0280). What is connected is cared for in Settings › Apps, which "Manage apps" opens.
 */
export function AppStore({ request, onClose }: { request: AppStoreRequest; onClose: () => void }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const admin = can(org, "manage_connectors");
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const catalog = useCatalog();
  const connections = useConnections(org.id);
  const servers = useCustomServers(org.id);
  const mailProviders = useMailProviders(org.id);
  const mailAccounts = useMailAccounts(org.id);
  const databases = useDatabases(org.id);
  const [shown, setShown] = useState(request.store);
  const [app, setApp] = useState<string | null>(null);
  const [flow, setFlow] = useState<FlowState | null>(null);
  // What the request opens over the store comes once the store is up: two dialogs opened in one commit hide each
  // other from assistive technology (each hides the rest of the page as it opens), so the one on top would be unread.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per request, which is this store's own (its key)
  useEffect(() => {
    if (request.app) setApp(request.app);
    if (request.address) setFlow({ step: 0, def: null, url: request.address, personal: !admin, viaComputer: true });
  }, []);
  // Back from a service's page: as connecting ends (the routine, one notice with Ajustar).
  useConnectorReturn({ connected: request.connected, outcome: request.outcome, onFlow: setFlow, store: true });
  const severalPeople = useDirectory(org.id).members.length > 1;
  const [mailFlow, setMailFlow] = useState<MailFlowState | null>(null);
  const [dbFlow, setDbFlow] = useState<DatabaseFlowState | null>(null);
  const [pluginFlow, setPluginFlow] = useState<PluginFlowState | null>(null);
  const pluginCatalog = usePluginCatalog(org.id, admin);
  const installs = usePlugins(org.id, admin);
  const [tab, setTab] = useState<StoreTab>("featured");
  const [q, setQ] = useState("");
  const defs = catalog.data?.connectors ?? [];
  const personal = !admin;
  // Connected, for the viewer: the team's for who adds the team's, else their own.
  const items = connectedItems(connections.data ?? [], servers.data ?? [], defs).filter((i) =>
    personal ? ownerScopeOf(i, me.user.id) === "mine" : !i.ownerUserId,
  );
  const boxes = (mailAccounts.data ?? []).filter((a) => ownerScopeOf(a, me.user.id) === "mine");
  const { entries, categories, composioOff } = useCatalogEntries({
    // GitHub connects for the team only.
    connectors: personal ? defs.filter((d) => personalAllowed(d.id)) : defs,
    connected: connectedIds(items),
    onPick: (def) => {
      // Connected already: a server by address takes another account, a catalog connector a new sign-in. GitHub
      // through the agentes.chat app alone has no sign-in: it offers the app on another account, or an account.
      const item = items.find((i) => i.def?.id === def.id);
      setFlow(
        item && !item.viaGithubApp
          ? { step: 0, def, mode: item.custom ? "add" : "reconnect", item }
          : { step: 0, def, personal },
      );
    },
    onAdvanced: (def) => setFlow({ step: 0, def, personal, dialog: true }),
    hasChoices: (def) => connectChoices(def, admin, severalPeople),
    mail: {
      choices: mailChoices(mailProviders.data),
      connected: new Set(boxes.map(choiceOf)),
      onPick: (choice) => setMailFlow({ step: 0, choice }),
    },
    // Databases are the team's.
    database: admin
      ? { connected: (databases.data?.length ?? 0) > 0, onPick: () => setDbFlow({ step: 0 }) }
      : undefined,
    plugins: pluginCatalog.data
      ? {
          recipes: pluginCatalog.data.plugins,
          on: pluginsOn(installs.data ?? []),
          onInstall: (recipe, agentId) => setPluginFlow({ plugin: recipe.id, agentId, installId: null }),
        }
      : undefined,
  });
  // Back from a service's sign-in page (X): the install that waits for it, mine, picks up where it was.
  const resumable = app?.startsWith("plugin:")
    ? (installs.data ?? []).find(
        (p) => `plugin:${p.plugin}` === app && p.installedByUserId === me.user.id && pluginBusy(p),
      )
    : undefined;
  useEffect(() => {
    if (!resumable) return;
    setPluginFlow({ plugin: resumable.plugin, agentId: resumable.agentId, installId: resumable.id });
    setApp(null);
  }, [resumable]);
  const entry = app && !resumable ? (entries.find((e) => e.key === app) ?? null) : null;
  // A service's page keeps the service it showed while it closes.
  const kept = useRef<CatalogEntry | null>(null);
  if (entry) kept.current = entry;
  // Every part closed (the store, a service's page, a flow): once they have left, the shell lets the store go. A return
  // alone has nothing open until its flow does.
  const open = shown || entry !== null || flow !== null || mailFlow !== null || dbFlow !== null || pluginFlow !== null;
  const wasOpen = useRef(open);
  useEffect(() => {
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    if (!closed) return;
    const timer = window.setTimeout(onClose, CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [open, onClose]);
  const needle = q.trim();
  const found = needle ? matchEntries(t, entries, needle) : [];
  // Any service by its address: the connect dialog itself says what to paste.
  const other = () => setFlow({ step: 0, def: null, personal });
  const pick = (e: CatalogEntry) => setApp(e.key);
  const tabs: StoreTab[] = ["featured", ...categories];
  const listed = entries.filter((e) => e.category === tab);
  // MAX's ways in: the team's bot and the person's own are separate connections, so an admin chooses which one
  // this is (reconnect when it exists, connect when it doesn't), and anyone else only has their own bot.
  const maxChoices = (e: CatalogEntry): CatalogChoice[] | null => {
    if (e.key !== "max") return null;
    const def = defs.find((d) => d.id === "max");
    if (!def) return null;
    const live = (connections.data ?? []).filter((c) => !c.revokedAt && c.connector === "max");
    const team = live.find((c) => !c.ownerUserId);
    const mine = live.find((c) => c.ownerUserId === me.user.id);
    const reconnect = (c: NonNullable<typeof team>) =>
      setFlow({ step: 0, def, mode: "reconnect", item: fromConnection(c, defs) });
    const startNew = (personal: boolean) => setFlow({ step: 0, def, personal });
    const list: CatalogChoice[] = [];
    if (admin) {
      list.push({
        key: "team",
        label: t(team ? "connectors.max.reconnectTeam" : "connectors.max.connectTeam"),
        primary: true,
        run: () => (team ? reconnect(team) : startNew(false)),
      });
    }
    list.push({
      key: "personal",
      label: t(
        mine
          ? "connectors.max.reconnectPersonal"
          : admin && team
            ? "connectors.max.connectPersonal"
            : "connectors.max.addPersonal",
      ),
      primary: !admin,
      run: () => (mine ? reconnect(mine) : startNew(true)),
    });
    return list;
  };

  return (
    <>
      <Dialog
        open={shown}
        onOpenChange={(o) => !o && setShown(false)}
        title={t("appStore.title")}
        closeLabel={t("common.close")}
        size="xl"
        className="app-store"
        actions={
          <Button asChild size="sm" variant="ghost" icon="settings">
            <Link
              to="/org/$orgId/settings/$section"
              params={{ orgId: org.id, section: "connectors" }}
              onClick={() => setShown(false)}
            >
              {t("appStore.manage")}
            </Link>
          </Button>
        }
      >
        <div className="ac-dialog__tools">
          <SearchField
            size="sm"
            className="app-store__search"
            aria-label={t("connectors.search")}
            placeholder={t("connectors.searchPlaceholder")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onClear={() => setQ("")}
            clearLabel={t("filters.clearSearch")}
          />
        </div>
        <DialogSections
          label={t("connectors.categories")}
          sections={tabs.map((c) => ({
            value: c,
            label: c === "featured" ? t("connectors.store.featured") : t(`connectors.category.${c}`),
            icon: <Icon name={CATEGORY_ICONS[c]} />,
          }))}
          value={needle ? (SEARCHING as StoreTab) : tab}
          onValueChange={(c) => {
            setQ("");
            setTab(c);
          }}
        >
          <div className="store">
            {needle ? (
              found.length > 0 ? (
                <StoreRows entries={found} onOpen={pick} />
              ) : (
                <StoreEmpty query={needle} onOther={other} />
              )
            ) : catalog.isLoading ? (
              <StoreSkeleton />
            ) : tab === "featured" ? (
              <>
                <StoreFeatured entries={entries} categories={categories} onOpen={pick} onCategory={setTab} />
                <StoreFoot onOther={other} composioOff={composioOff} />
              </>
            ) : listed.length > 0 ? (
              <>
                <StoreRows entries={listed} onOpen={pick} />
                <StoreFoot onOther={other} />
              </>
            ) : (
              <StoreEmpty query="" onOther={other} />
            )}
          </div>
        </DialogSections>
      </Dialog>
      <ServiceDialog
        entry={entry ?? kept.current}
        open={entry !== null}
        onClose={() => setApp(null)}
        onOpenKey={(key) => setApp(key)}
        choicesFor={maxChoices}
      />
      <ConnectFlow flow={flow} onChange={setFlow} onClose={() => setFlow(null)} returnTo={appStoreReturn(pathname)} />
      <MailConnectFlow flow={mailFlow} onChange={setMailFlow} onClose={() => setMailFlow(null)} />
      <DatabaseConnectFlow flow={dbFlow} onChange={setDbFlow} onClose={() => setDbFlow(null)} />
      <PluginFlow
        flow={pluginFlow}
        recipes={pluginCatalog.data?.plugins ?? []}
        xCallbackUrl={pluginCatalog.data?.xCallbackUrl ?? ""}
        onChange={setPluginFlow}
        onClose={() => setPluginFlow(null)}
      />
    </>
  );
}

/** The agents each plugin is on. */
export function pluginsOn(installs: readonly { plugin: string; agentId: string }[]) {
  const on = new Map<PluginId, Set<string>>();
  for (const p of installs) {
    if (!isPluginId(p.plugin)) continue;
    const agents = on.get(p.plugin) ?? new Set<string>();
    agents.add(p.agentId);
    on.set(p.plugin, agents);
  }
  return on;
}
