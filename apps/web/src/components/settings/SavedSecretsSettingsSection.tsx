import {
  AuthOrchestrationOperateScope,
  SAVED_SECRET_METADATA_MAX_LENGTH,
  SAVED_SECRET_NAME_MAX_LENGTH,
  SAVED_SECRET_NOTE_MAX_LENGTH,
  type EnvironmentId,
  type SavedSecretSummary,
  type SaveSecretInput,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useRef, useState, type FormEvent } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import {
  mutateSavedSecret,
  savedSecretFailureMessage,
  useSavedSecrets,
} from "../../lib/savedSecretsApi";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type Editor =
  | { readonly mode: "add" }
  | { readonly mode: "edit"; readonly entry: SavedSecretSummary };

export function SavedSecretsSettingsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  if (environment?.connection.phase === "connected" && canOperate) {
    return (
      <HostSavedSecrets key={environment.environmentId} environmentId={environment.environmentId} />
    );
  }

  return (
    <SettingsSection {...setting("saved-secrets")}>
      <SettingsRow
        title={
          environment?.connection.phase === "connected"
            ? gt("Operate access is required to manage saved passwords.")
            : gt("Connect an environment to manage its saved passwords.")
        }
      />
    </SettingsSection>
  );
}

function HostSavedSecrets({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const list = useSavedSecrets(environmentId);
  const mutate = useAtomCommand(mutateSavedSecret, { reportFailure: false, reportDefect: false });
  const [filter, setFilter] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [deleting, setDeleting] = useState<SavedSecretSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const query = filter.trim().normalize("NFKC").toLowerCase();
  const entries = list.data?.secrets.filter(({ name, host, account, note }) =>
    [name, host, account, note].some((value) =>
      value?.normalize("NFKC").toLowerCase().includes(query),
    ),
  );

  const apply = async (action: Parameters<typeof mutate>[0]) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const result = await mutate(action).finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
    if (result._tag === "Success") {
      setEditor(null);
    } else {
      const failure = squashAtomCommandFailure(result);
      setError(
        savedSecretFailureMessage(failure) ?? gt("Could not change saved passwords on this host."),
      );
    }
  };

  const openEditor = (next: Editor | null) => {
    setError(null);
    setEditor(next);
  };

  const renderEditor = (current: Editor) => (
    <SavedSecretEditor
      key={current.mode === "add" ? "add" : `${current.entry.id}:${current.mode}`}
      editor={current}
      busy={busy}
      onCancel={() => openEditor(null)}
      onSubmit={(payload) => {
        if (current.mode === "add") {
          void apply({ type: "save", environmentId, payload });
        } else {
          const { secret, ...details } = payload;
          void apply({
            type: "update",
            environmentId,
            id: current.entry.id,
            payload: secret === "" ? details : payload,
          });
        }
      }}
    />
  );

  return (
    <SettingsSection
      {...setting("saved-secrets")}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          disabled={!list.isSuccess || busy}
          onClick={() => openEditor({ mode: "add" })}
        >
          {gt("Add password")}
        </Button>
      }
    >
      {list.data && list.data.secrets.length > 0 ? (
        <div className="px-4 py-2">
          <Input
            size="sm"
            type="search"
            aria-label={gt("Search saved passwords")}
            placeholder={gt("Search saved passwords")}
            value={filter}
            onChange={(event) => {
              setFilter(event.currentTarget.value);
              if (editor?.mode === "edit" && !busy) openEditor(null);
            }}
            disabled={busy}
          />
        </div>
      ) : null}
      {editor?.mode === "add" ? renderEditor(editor) : null}
      {list.data === null && list.isPending ? (
        <SettingsRow title={gt("Loading saved passwords…")} control={<Spinner />} />
      ) : null}
      {list.error !== null ? (
        <SettingsRow
          title={
            savedSecretFailureMessage(list.failure) ??
            gt("Could not load saved passwords on this host.")
          }
          control={
            <Button size="xs" variant="outline" onClick={list.refresh}>
              {gt("Retry")}
            </Button>
          }
        />
      ) : null}
      {list.data?.secrets.length === 0 ? <SettingsRow title={gt("No saved passwords.")} /> : null}
      {list.data && list.data.secrets.length > 0 && entries?.length === 0 ? (
        <SettingsRow title={gt("No saved passwords match your search.")} />
      ) : null}
      {entries?.map((entry) => (
        <div key={entry.id}>
          <SettingsRow
            title={<span className="wrap-anywhere">{entry.name}</span>}
            description={
              <span className="flex flex-col wrap-anywhere">
                {entry.host && <span>{gt("Host: {host}", { host: entry.host })}</span>}
                {entry.account && (
                  <span>{gt("Account: {account}", { account: entry.account })}</span>
                )}
                {entry.note && <span className="whitespace-pre-wrap">{entry.note}</span>}
                <span>
                  {entry.lastUsedAt === null
                    ? gt("Updated {time}", {
                        time: formatDateTimeTimestamp(entry.updatedAt, timestampFormat),
                      })
                    : gt("Last used {time}", {
                        time: formatDateTimeTimestamp(entry.lastUsedAt, timestampFormat),
                      })}
                </span>
              </span>
            }
            control={
              <div className="flex flex-wrap gap-1">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => openEditor({ mode: "edit", entry })}
                >
                  {gt("Edit")}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setDeleting(entry)}
                >
                  {gt("Delete")}
                </Button>
              </div>
            }
          />
          {editor && editor.mode !== "add" && editor.entry.id === entry.id
            ? renderEditor(editor)
            : null}
        </div>
      ))}
      {error !== null ? (
        <p role="alert" className="px-4 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {gt("Delete saved password {name}?", { name: deleting?.name ?? "" })}
            </AlertDialogTitle>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {gt("Cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (deleting === null) return;
                void apply({ type: "remove", environmentId, id: deleting.id });
                setDeleting(null);
              }}
            >
              {gt("Delete password")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}

function SavedSecretEditor({
  editor,
  busy,
  onCancel,
  onSubmit,
}: {
  readonly editor: Editor;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onSubmit: (payload: SaveSecretInput) => void;
}) {
  const gt = useGT();
  const entry = editor.mode === "edit" ? editor.entry : undefined;
  const [name, setName] = useState(entry?.name ?? "");
  const [host, setHost] = useState(entry?.host ?? "");
  const [account, setAccount] = useState(entry?.account ?? "");
  const [note, setNote] = useState(entry?.note ?? "");
  const [secret, setSecret] = useState("");
  const valid = name.trim().length > 0 && (entry !== undefined || secret.length > 0);
  const fields = [
    {
      label: gt("Password alias"),
      value: name,
      setValue: setName,
      maxLength: SAVED_SECRET_NAME_MAX_LENGTH,
    },
    {
      label: gt("Host"),
      value: host,
      setValue: setHost,
      maxLength: SAVED_SECRET_METADATA_MAX_LENGTH,
    },
    {
      label: gt("Account"),
      value: account,
      setValue: setAccount,
      maxLength: SAVED_SECRET_METADATA_MAX_LENGTH,
    },
    { label: gt("Note"), value: note, setValue: setNote, maxLength: SAVED_SECRET_NOTE_MAX_LENGTH },
  ];

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !valid) return;
    onSubmit({ name: name.trim(), host, account, note, secret });
  };

  return (
    <form className="grid gap-3 px-4 py-3 sm:grid-cols-2" onSubmit={submit} autoComplete="off">
      {fields.map(({ label, value, setValue, maxLength }) => (
        <label key={label} className="min-w-0 space-y-1 text-xs text-muted-foreground">
          <span>{label}</span>
          <Input
            size="sm"
            value={value}
            disabled={busy}
            maxLength={maxLength}
            onChange={(event) => setValue(event.currentTarget.value)}
          />
        </label>
      ))}
      <label className="min-w-0 space-y-1 text-xs text-muted-foreground sm:col-span-2">
        <span>{entry === undefined ? gt("Password") : gt("New password (optional)")}</span>
        <Input
          size="sm"
          type="password"
          autoComplete="new-password"
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          value={secret}
          disabled={busy}
          onChange={(event) => setSecret(event.currentTarget.value)}
        />
      </label>
      <div className="flex justify-end gap-2 sm:col-span-2">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          {gt("Cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={busy || !valid}>
          {gt("Save")}
        </Button>
      </div>
    </form>
  );
}
