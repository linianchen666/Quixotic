import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  seedUserInputDraftAnswers,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef, useState } from "react";

import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

export function InboxQuestion({
  thread,
  request,
  canRespond,
  isCurrent,
}: {
  thread: ScopedThreadRef;
  request: ThreadPendingUserInput;
  canRespond: boolean;
  isCurrent: () => boolean;
}) {
  const gt = useGT();
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);
  const answers = seedUserInputDraftAnswers(request.questions, drafts);
  const resolved = buildPendingUserInputAnswers(request.questions, answers);
  const disabled = !canRespond || busy || request.responseCapability === "not_resumable";
  const send = async () => {
    if (disabled || sending.current || !resolved || !isCurrent()) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    const result = await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId: request.requestId, answers: resolved },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(failure instanceof Error ? failure.message : gt("Failed to submit user input."));
      }
      setBusy(false);
      sending.current = false;
    }
  };
  return (
    <div className="space-y-3">
      {request.questions.map((question) => {
        const draft = answers[question.id];
        const update = (value: PendingUserInputDraftAnswer) =>
          setDrafts((current) => ({ ...current, [question.id]: value }));
        return (
          <fieldset key={question.id} className="min-w-0 space-y-2" disabled={disabled}>
            <legend className="mb-2 text-sm font-medium whitespace-pre-wrap wrap-anywhere">
              {question.question}
            </legend>
            {question.options.map((option) => {
              const value = option.value ?? option.label;
              const selected = isPendingUserInputOptionSelected(question, draft, value);
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={selected}
                  className="block min-h-11 w-full rounded-lg border px-3 py-2 text-start text-sm wrap-anywhere hover:bg-accent aria-pressed:border-primary aria-pressed:bg-accent"
                  onClick={() =>
                    update(togglePendingUserInputOptionSelection(question, draft, value))
                  }
                >
                  {option.label}
                  {option.description ? (
                    <span className="block text-xs text-muted-foreground">
                      {option.description}
                    </span>
                  ) : null}
                  {option.preview ? (
                    <span className="block whitespace-pre-wrap font-mono text-xs">
                      {option.preview}
                    </span>
                  ) : null}
                </button>
              );
            })}
            {question.allowCustomAnswer !== false ? (
              <Textarea
                aria-label={question.question}
                rows={2}
                placeholder={gt("Type an answer")}
                value={draft?.customAnswer ?? ""}
                onChange={(event) =>
                  update(
                    setPendingUserInputCustomAnswer(question, draft, event.currentTarget.value),
                  )
                }
              />
            ) : null}
          </fieldset>
        );
      })}
      {error ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      ) : null}
      <Button
        size="sm-touch"
        disabled={disabled || resolved === null || request.questions.length === 0}
        onClick={() => void send()}
      >
        {gt("Send answer")}
      </Button>
    </div>
  );
}
