import type { MaxRootCa } from "@agenteschat/client";
import { useDownloadMaxRootCa, useMaxRootCa, useRemoveMaxRootCa, useSaveMaxRootCa } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  Button,
  Card,
  CardFooter,
  CardHeader,
  Chip,
  type ChipTone,
  dragsFiles,
  type IconName,
  Locked,
  SettingNote,
  Textarea,
  transferFiles,
} from "@agenteschat/ui";
import { type DragEvent, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

/*
 * MAX's certificate (ADR 0281), inside the MAX connector for the installation's owner on a server that isn't
 * agentes.chat's own (the API answers null to everyone else). `platform-api2.max.ru` is signed by the Russian Trusted
 * Root CA and no stock trust store has it, so the MAX connector can reach nothing until this is set. The variable
 * `MAX_ROOT_CA_PATH` wins and is read-only here.
 */

const STATE_CHIP: Record<MaxRootCa["state"], { icon?: IconName; tone?: ChipTone; word: "off" | "on" | "invalid" }> = {
  off: { word: "off" },
  ok: { icon: "check", tone: "done", word: "on" },
  invalid: { icon: "alert", tone: "waiting", word: "invalid" },
};

/** The shortest thing that can be a PEM certificate: its two markers. */
const PEM_MIN = 64;
/** What a browser offers in the picker: a `.pem`, and the `.crt` gu-st.ru hands the same bytes out as. */
const PEM_ACCEPT = ".pem,.crt,.cer,application/x-pem-file,application/x-x509-ca-cert";

export function MaxCertificateCard() {
  const { t } = useTranslation();
  const view = useMaxRootCa().data;
  const save = useSaveMaxRootCa();
  const download = useDownloadMaxRootCa();
  const remove = useRemoveMaxRootCa();
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readName, setReadName] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const id = useId();
  const field = `${id}-pem`;
  const picker = useRef<HTMLInputElement>(null);

  // Only its owner on a self-hosted server gets an answer at all.
  if (!view) return null;
  const chip = STATE_CHIP[view.state];
  const env = view.source === "env";
  const canSave = draft.trim().length >= PEM_MIN;
  const close = () => {
    setOpen(false);
    setDraft("");
    setError(null);
    setReadName(null);
    setOver(false);
  };
  const submit = () =>
    save.mutate(draft.trim(), {
      onSuccess: close,
      onError: (e) => setError(errorText(t, e)),
    });
  /** One click: the server fetches and proves it. A failure opens the form with why, so the file can be pasted instead. */
  const fetchIt = () =>
    download.mutate(undefined, {
      onError: (e) => {
        setOpen(true);
        setError(errorText(t, e));
      },
    });
  // The file is read here, in the browser, and goes up the same PUT as a pasted one: no upload of its own.
  const picked = async (file: File | undefined) => {
    if (!file) return;
    // The field with what was dropped is where the person goes on, whether the card was closed or open.
    setOpen(true);
    setError(null);
    if (file.size > 64 * 1024) {
      setError(t("connectFlow.max.caTooLarge"));
      return;
    }
    try {
      setDraft(await file.text());
      setReadName(file.name);
    } catch {
      setError(t("connectFlow.max.caUnreadable"));
    }
  };
  /**
   * A zone that takes the file dropped on it (the same read `picked` does). Only a drag from the computer counts: a
   * text or a link dragged inside the page keeps its own meaning.
   */
  const dropProps = {
    onDragEnter: (e: DragEvent) => {
      if (!dragsFiles(e.dataTransfer)) return;
      e.preventDefault();
      setOver(true);
    },
    onDragOver: (e: DragEvent) => {
      if (!dragsFiles(e.dataTransfer) || save.isPending) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setOver(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
    },
    onDrop: (e: DragEvent) => {
      if (!dragsFiles(e.dataTransfer)) return;
      e.preventDefault();
      setOver(false);
      if (!save.isPending) void picked(transferFiles(e.dataTransfer)[0]);
    },
  };

  return (
    <Card aria-labelledby={`${id}-title`}>
      <CardHeader
        id={`${id}-title`}
        icon="key"
        title={t("connectFlow.max.caTitle")}
        subtitle={t("connectFlow.max.caText")}
        action={
          <Chip icon={chip.icon} tone={chip.tone}>
            {t(`settings.media.giphy.state.${chip.word}`)}
          </Chip>
        }
      />
      <div className="jev">
        {view.hint && (
          <SettingNote icon={view.state === "ok" ? "info" : "alert"}>
            {t("connectFlow.max.caHint")}: {view.hint}
          </SettingNote>
        )}
        {env && <SettingNote icon="info">{t("connectFlow.max.caEnv")}</SettingNote>}
        {/* Nothing set yet: the field with its hint stands on its own, so a file can simply be dropped on the card. */}
        {!env && !open && view.state === "off" ? (
          <>
            <input
              ref={picker}
              type="file"
              accept={PEM_ACCEPT}
              hidden
              aria-label={t("connectFlow.max.caPick")}
              onChange={(e) => {
                void picked(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <div className="jev-drop" data-over={over || undefined} {...dropProps}>
              <p className={over ? "jev-drop__hint jev-drop__hint--over" : "jev-drop__hint"}>
                {t("connectFlow.max.caDrop")}
              </p>
              <span className="ac-acts">
                <Button size="sm" variant="primary" icon="download" loading={download.isPending} onClick={fetchIt}>
                  {t("connectFlow.max.caFetch")}
                </Button>
                <Button size="sm" variant="ghost" icon="drive" onClick={() => picker.current?.click()}>
                  {t("connectFlow.max.caPick")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
                  {t("connectFlow.max.caPaste")}
                </Button>
              </span>
            </div>
            {error && <p className="jev-steps__below ac-field__error">{error}</p>}
          </>
        ) : null}
        {open && !env ? (
          <div className="agp-addacct jev-steps">
            <Locked when={save.isPending}>
              <Textarea
                id={field}
                value={draft}
                autoFocus
                spellCheck={false}
                placeholder={"-----BEGIN CERTIFICATE-----"}
                aria-label={t("connectFlow.max.caTitle")}
                invalid={Boolean(error)}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setReadName(null);
                  setError(null);
                }}
              />
            </Locked>
            <input
              ref={picker}
              type="file"
              accept={PEM_ACCEPT}
              hidden
              aria-label={t("connectFlow.max.caPick")}
              onChange={(e) => {
                void picked(e.target.files?.[0]);
                // The same file chosen again after a fix is picked again.
                e.target.value = "";
              }}
            />
            {/* Dropping it anywhere on the field reads it as choosing it does: the file never leaves the browser. */}
            <div className="jev-drop" data-over={over || undefined} {...dropProps}>
              <span className="ac-acts">
                <Button size="sm" variant="ghost" icon="drive" onClick={() => picker.current?.click()}>
                  {t("connectFlow.max.caPick")}
                </Button>
                {readName && <span className="small muted">{readName}</span>}
              </span>
              <p className={over ? "jev-drop__hint jev-drop__hint--over" : "jev-drop__hint small muted"}>
                {t("connectFlow.max.caDrop")}
              </p>
            </div>
            {error && <p className="jev-steps__below ac-field__error">{error}</p>}
            <span className="ac-acts">
              <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={submit}>
                {t("settings.saveKey")}
              </Button>
              <Button variant="ghost" onClick={close}>
                {t("common.cancel")}
              </Button>
            </span>
          </div>
        ) : null}
      </div>
      {!env && !open && view.state !== "off" && (
        <CardFooter>
          <span className="ac-acts">
            <Button size="sm" variant="ghost" icon="download" loading={download.isPending} onClick={fetchIt}>
              {t("connectFlow.max.caRefresh")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
              {t("settings.rotate")}
            </Button>
            <Button size="sm" variant="ghost" className="ac-btn--danger" onClick={() => remove.mutate()}>
              {t("settings.remove")}
            </Button>
          </span>
        </CardFooter>
      )}
    </Card>
  );
}
