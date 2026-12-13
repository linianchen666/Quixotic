import { Link } from "@tanstack/react-router";
import { pipe } from "effect/Function";
import {
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestLink,
  secretRequestPrivacyNote,
  secretRequestReference,
  secretRequestSources,
  secretRequestValue,
  type SecretRequestInput,
  type SecretRequestItem,
  type SecretRequestReply,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  SAVED_SECRET_METADATA_MAX_LENGTH,
  SAVED_SECRET_NAME_MAX_LENGTH,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type SecretProviderId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  LockIcon,
  MinusIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";

import { mutateSavedSecret, useSavedSecrets } from "../../lib/savedSecretsApi";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { SecretSourceSelect } from "../settings/SecretSourceInput";
import { toastManager } from "../ui/toast";
import { rankSavedSecretsForRequest } from "./savedSecretMatching";
import { WorkLogRow } from "./WorkLog";

export function SecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = secretRequestDisplay(item, props.visibility, messages);
  if (display.kind === "answered" || display.kind === "pending-elsewhere") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? LockIcon
        : display.outcome === "saved"
          ? CheckIcon
          : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        wrapLabel
        label={
          <>
            {item.label} · {display.label}
          </>
        }
      />
    );
  }
  return <PendingSecretRequestForm environmentId={props.environmentId} item={item} />;
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];

function useSecretRequestSources(environmentId: EnvironmentId) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const messages = useMessages();
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return canUseReferences && hasFeatureFlag(config, "secretProviders")
    ? secretRequestSources(config, config?.settings.secretProviders ?? {}, messages)
    : NO_SOURCES;
}

function PendingSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const { item } = props;
  const messages = useMessages();
  const gt = useGT();
  const formId = useId();
  const errorId = useId();
  const privacyId = useId();
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const multiple = item.fields !== undefined;
  // A reference answers one value, so a card with fields is always typed.
  const configuredSources = useSecretRequestSources(props.environmentId);
  const sources = multiple ? NO_SOURCES : configuredSources;
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const savedSecrets = useSavedSecrets(!multiple && canOperate ? props.environmentId : null);
  const canUseVault = source === null && savedSecrets.isSuccess;
  const mutateVault = useAtomCommand(mutateSavedSecret, {
    reportFailure: false,
    reportDefect: false,
  });
  const [remember, setRemember] = useState(false);
  const [alias, setAlias] = useState(() =>
    item.label.trim().slice(0, SAVED_SECRET_NAME_MAX_LENGTH),
  );
  const [authorizingId, setAuthorizingId] = useState<string | null>(null);
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [reference, setReference] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Enter and click can both submit before a render.
  const inFlight = useRef(false);
  const inputs = secretRequestInputs(item, messages);
  const inputId = (index: number) => `${formId}-${index}`;
  const describedBy = error !== null ? `${privacyId} ${errorId}` : privacyId;
  const duplicateAlias = savedSecrets.data?.secrets.some(
    ({ name }) => name.toLowerCase() === alias.trim().toLowerCase(),
  );
  const validAlias = alias.trim().length > 0 && !duplicateAlias;
  const canSave =
    source === null
      ? secretRequestAnswerInput(item, { type: "save", values }) !== null
      : reference.trim().length > 0;

  const authorize = async (id: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setAuthorizingId(id);
    setSubmitting(true);
    setError(null);
    const result = await mutateVault({
      type: "answer",
      environmentId: props.environmentId,
      id,
      payload: { threadId: item.threadId, turnItemId: item.id },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
      setAuthorizingId(null);
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      savedSecrets.refresh();
      setError(gt("Could not authorize with this saved password."));
    } else if (result._tag === "Success") {
      setValues({});
    }
  };

  const link = secretRequestLink(item);

  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    // A password field that leaves the page with text in it can prompt to save a login,
    // so the card is emptied before it closes; a failed answer puts the values back.
    const typed = values;
    setValues({});
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") {
      setReference("");
      if (canUseVault && remember && input.answer.type === "save" && "secret" in input.answer) {
        const saved = await mutateVault({
          type: "save",
          environmentId: props.environmentId,
          payload: {
            name: alias.trim(),
            ...(link?.host ? { host: link.host.slice(0, SAVED_SECRET_METADATA_MAX_LENGTH) } : {}),
            secret: input.answer.secret,
          },
        });
        if (saved._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: gt("Request answered. Could not remember the password on this host."),
          });
        }
      }
      return;
    }
    setValues(typed);
    if (!isAtomCommandInterrupted(result)) {
      pipe(
        squashAtomCommandFailure(result),
        (failure) => secretRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (source === null) {
      if (canUseVault && remember && !validAlias) return;
      void send({ type: "save", values });
    } else if (secretRequestReference(source, reference) === undefined) {
      setError(source.invalidReferenceMessage);
    } else {
      void send({ type: "reference", source, reference });
    }
  };

  const field = (input: SecretRequestInput, index: number) => (
    <SecretRequestField
      key={input.key}
      id={inputId(index)}
      input={input}
      // A single input is labelled by the card title.
      label={multiple ? input.label : undefined}
      value={secretRequestValue(values, input.key)}
      disabled={submitting}
      invalid={error !== null}
      describedBy={describedBy}
      onChange={(value) => setValues((current) => ({ ...current, [input.key]: value }))}
    />
  );
  const saveButton = (
    <Button
      type="submit"
      disabled={submitting || !canSave || (canUseVault && remember && !validAlias)}
    >
      <T>Save securely</T>
    </Button>
  );

  const ranked = rankSavedSecretsForRequest(savedSecrets.data?.secrets ?? [], item, link?.host);
  return (
    <form
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
      onSubmit={onSubmit}
      autoComplete="off"
      // On click, not pointerdown: the mousedown that follows a pointerdown
      // moves focus back off the input. A click that ends a text selection
      // leaves it alone so the reason can still be copied.
      onClick={(event) => {
        if (!(event.target instanceof Element)) return;
        if (event.target.closest("input, button, a")) return;
        if (window.getSelection()?.isCollapsed === false) return;
        const empty = inputs.findIndex((input) => !secretRequestValue(values, input.key).trim());
        document.getElementById(inputId(Math.max(empty, 0)))?.focus();
      }}
    >
      <div className="flex min-w-0 flex-col gap-1">
        {multiple ? (
          <p className="text-sm font-medium text-foreground">{item.label}</p>
        ) : (
          <label htmlFor={inputId(0)} className="text-sm font-medium text-foreground">
            {item.label}
          </label>
        )}
        {item.reason.trim() ? (
          <p className="text-sm wrap-anywhere whitespace-pre-line text-muted-foreground">
            {item.reason}
          </p>
        ) : null}
      </div>
      {link !== null ? (
        <div className="flex min-w-0 flex-col items-start gap-1.5">
          <Button
            variant="outline"
            size="sm"
            render={<a href={link.href} target="_blank" rel="noopener noreferrer" />}
          >
            <T>
              Open <Var>{link.host}</Var>
            </T>
            <ExternalLinkIcon aria-hidden />
          </Button>
          {/* A link found in the reason is already shown there. */}
          {item.url !== undefined ? (
            <p className="font-mono text-xs wrap-anywhere text-muted-foreground">{item.url}</p>
          ) : null}
        </div>
      ) : null}
      {canUseVault && ranked.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{gt("Saved on this host")}</span>
            <Link
              to="/settings/secrets"
              search={{ machine: props.environmentId }}
              className="underline underline-offset-2"
            >
              {gt("Manage saved passwords")}
            </Link>
          </div>
          <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
            {ranked.map(({ id, name }) => (
              <Button
                key={id}
                type="button"
                size="xs"
                variant="outline"
                disabled={submitting}
                aria-busy={authorizingId === id}
                onClick={() => void authorize(id)}
              >
                <span className="min-w-0 truncate">
                  {authorizingId === id ? gt("Authorizing…") : name}
                </span>
              </Button>
            ))}
          </div>
        </div>
      ) : null}
      {multiple ? (
        <div className="flex min-w-0 flex-col gap-2.5">{inputs.map(field)}</div>
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          {sources.length > 0 ? (
            <SecretSourceSelect
              value={source?.id ?? null}
              sources={sources}
              label={item.label}
              disabled={submitting}
              onValueChange={(next) => {
                setSourceId(next);
                setError(null);
              }}
            />
          ) : null}
          <div className="min-w-0 flex-1">
            {source === null ? (
              inputs.map(field)
            ) : (
              <Input
                id={inputId(0)}
                font="mono"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder={source.referencePlaceholder}
                value={reference}
                disabled={submitting}
                aria-invalid={error !== null || undefined}
                aria-describedby={describedBy}
                onChange={(event) => {
                  setReference(event.currentTarget.value);
                  setError(null);
                }}
              />
            )}
          </div>
          {saveButton}
        </div>
      )}
      {canUseVault ? (
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={remember}
              disabled={submitting}
              onChange={(event) => setRemember(event.currentTarget.checked)}
            />
            {gt("Remember on this host")}
          </label>
          {remember ? (
            <div className="max-w-xs min-w-32 flex-1">
              <Input
                size="sm"
                aria-label={gt("Password alias")}
                value={alias}
                maxLength={SAVED_SECRET_NAME_MAX_LENGTH}
                aria-invalid={duplicateAlias || undefined}
                disabled={submitting}
                onChange={(event) => setAlias(event.currentTarget.value)}
              />
              {duplicateAlias ? (
                <p className="mt-1 text-xs text-destructive" role="status">
                  {gt("A saved password already uses this alias.")}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {error !== null ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p
          id={privacyId}
          className="flex min-w-0 grow basis-52 items-center gap-1.5 text-xs text-muted-foreground"
        >
          <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden />
          {secretRequestPrivacyNote(item, messages)}
        </p>
        <div className="ms-auto flex shrink-0 items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={submitting}
            onClick={() => void send({ type: "decline" })}
          >
            <T>Decline</T>
          </Button>
          {multiple ? saveButton : null}
        </div>
      </div>
    </form>
  );
}

function SecretRequestField(props: {
  readonly id: string;
  readonly input: SecretRequestInput;
  readonly label: string | undefined;
  readonly value: string;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly describedBy: string;
  readonly onChange: (value: string) => void;
}) {
  const { input } = props;
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const masked = input.secret && !revealed;
  const toggleRevealed = () => {
    const field = inputRef.current;
    const start = field?.selectionStart ?? null;
    const end = field?.selectionEnd ?? null;
    flushSync(() => setRevealed((current) => !current));
    // After a click changes a focused input's type, Chromium moves the caret to the
    // start unless the new type is laid out before the selection is restored.
    field?.getBoundingClientRect();
    field?.setSelectionRange(start, end);
  };
  const control = (
    <InputGroup>
      <InputGroupInput
        ref={inputRef}
        id={props.id}
        // A CSS-masked text field still exposes its value to screen readers.
        type={masked ? "password" : "text"}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore
        data-lpignore="true"
        data-bwignore
        // Edge adds its own reveal button to password inputs; this field has its own toggle.
        className="[&_input::-ms-reveal]:hidden"
        placeholder={input.placeholder}
        value={props.value}
        disabled={props.disabled}
        aria-invalid={props.invalid || undefined}
        aria-describedby={props.describedBy}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      />
      {input.secret ? (
        <InputGroupAddon align="inline-end">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Show {label}", { label: input.label })}
            aria-pressed={revealed}
            disabled={props.disabled}
            // Keep focus, and the caret, in the input.
            onMouseDown={(event) => event.preventDefault()}
            onClick={toggleRevealed}
          >
            {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
          </Button>
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
  if (props.label === undefined) return control;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={props.id} className="text-xs font-medium text-muted-foreground">
        {props.label}
      </label>
      {control}
    </div>
  );
}
