"use client";

import * as React from "react";
import { ArrowUpIcon, FileTextIcon, PaperclipIcon, PlusIcon, SquareIcon, XIcon } from "lucide-react";

import { gsap, motionScale } from "@/lib/motion";
import { cn } from "@/lib/utils";
import type { SpecialistRole } from "../../../shared/agent-roster";
import { imageAttachmentByteLimit, imageMimeType } from "../../../shared/chat-attachments";
import { composerSlashQuery, selectedComposerCommand, type ComposerCommand, type ComposerCommandId, type ComposerCommandOption } from "../../../shared/composer-commands";

export type MentionTarget = { role: SpecialistRole; workflowAgentId?: string };
type MentionOption = MentionTarget & { name: string; status: string };
type PromptInputProps = Omit<React.ComponentProps<"form">, "onSubmit"> & {
  onSubmit?: (message: { text: string; files: File[]; recipient?: MentionTarget; command?: ComposerCommand }) => void | boolean | Promise<void | boolean>;
  /** While streaming, the send button becomes Stop. */
  status?: "idle" | "streaming";
  onStop?: () => void;
  placeholder?: string;
  /** Extra controls in the toolbar, e.g. a ModelSelector. */
  toolbar?: React.ReactNode;
  usageIndicator?: React.ReactNode;
  appearance?: "paper";
  /** Context for the draft, shown immediately above the message field. */
  replyContext?: React.ReactNode;
  inputRef?: React.Ref<HTMLTextAreaElement>;
  mentionOptions?: MentionOption[];
  commandOptions?: ComposerCommandOption[];
  /** Allow attaching files (button, paste and drop). */
  attachments?: boolean;
  attachmentAccept?: string;
  disabled?: boolean;
};

function DraftImage({ file }: { file: File }) {
  const [preview, setPreview] = React.useState<{ file: File; url: string }>();
  React.useEffect(() => {
    const type = imageMimeType(file.name);
    if (!type || file.size > imageAttachmentByteLimit || (file.type && file.type !== type)) return;
    const url = URL.createObjectURL(file);
    setPreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  if (preview?.file !== file) return <FileTextIcon className="composer-attachment-icon" aria-hidden="true" />;
  return <img className="composer-attachment-thumbnail" src={preview.url} alt="" onError={() => setPreview(undefined)} />;
}

function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

/**
 * The composer for talking to an agent. It grows with the text; Enter sends and Shift+Enter breaks a line; files
 * attach by button, paste or drop; while the agent works, Send turns into Stop (Esc). On send, a signal line
 * sweeps the top edge.
 */
function PromptInput({ onSubmit, status = "idle", onStop, placeholder = "Ask anything…", toolbar, usageIndicator, appearance, replyContext, inputRef, mentionOptions, commandOptions, attachments = true, attachmentAccept, disabled, className, ...props }: PromptInputProps) {
  const [text, setText] = React.useState("");
  const [files, setFiles] = React.useState<File[]>([]);
  const [over, setOver] = React.useState(false);
  const [recipient, setRecipient] = React.useState<MentionOption>();
  const [selectedCommand, setSelectedCommand] = React.useState<ComposerCommandId>();
  const [chooserDismissed, setChooserDismissed] = React.useState(false);
  const [selection, setSelection] = React.useState(0);
  const form = React.useRef<HTMLFormElement>(null);
  const picker = React.useRef<HTMLInputElement>(null);
  const saving = React.useRef(false);
  const menuId = React.useId();
  const paper = appearance === "paper";
  const streaming = status === "streaming";
  const command = selectedComposerCommand(text, selectedCommand);
  const activeOption = commandOptions?.find(({ id }) => id === command?.id);
  const slashQuery = !disabled && !streaming && !replyContext && !recipient && !files.length && commandOptions && !command && !chooserDismissed
    ? composerSlashQuery(text) : null;
  const slashOpen = slashQuery !== null;
  const slashMatches = slashOpen ? commandOptions!.filter(({ id }) => id.startsWith(slashQuery)) : [];
  const mention = !replyContext && !recipient && !command && mentionOptions && !chooserDismissed &&
    /(^|\s)@([\p{L}\p{N} -]*)$/u.exec(text);
  const query = mention ? mention[2]!.trim().toLowerCase() : "";
  const matches = mention ? mentionOptions!.filter(({ name, role }) =>
    name.toLowerCase().includes(query) || role.includes(query)) : [];
  const optionCount = slashOpen ? slashMatches.length : matches.length;
  const selectedIndex = Math.min(selection, Math.max(0, optionCount - 1));
  const menuOpen = slashOpen || Boolean(mention);
  const commandHint = command && (replyContext || recipient || files.length || !activeOption
    ? "Send commands from a standalone chat draft" : activeOption.disabledReason ??
      (activeOption.takesArgument && !command.argument ? "Describe the change after /plan" : undefined));
  const canAttach = attachments && !command;
  const canSend = !disabled && !streaming && !mention && !slashOpen && !commandHint && (text.trim().length > 0 || files.length > 0);

  React.useLayoutEffect(() => {
    if (!paper || !menuOpen) return;
    const field = form.current;
    const boundary = field?.closest(".new-chat-shell");
    const popup = field?.querySelector<HTMLElement>(".composer-mention-popup");
    if (!field || !boundary || !popup) return;

    const placeMenu = () => {
      const fieldBounds = field.getBoundingClientRect();
      const visible = boundary.getBoundingClientRect();
      const above = fieldBounds.top - Math.max(visible.top, 0) - 10;
      const below = Math.min(visible.bottom, window.innerHeight) - fieldBounds.bottom - 10;
      popup.dataset.placement = above >= below ? "above" : "below";
      popup.style.setProperty("--composer-menu-room", `${Math.max(0, above, below)}px`);
    };

    placeMenu();
    const observer = new ResizeObserver(placeMenu);
    observer.observe(field);
    observer.observe(boundary);
    window.addEventListener("resize", placeMenu);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", placeMenu);
    };
  }, [menuOpen, paper, slashOpen]);

  React.useEffect(() => {
    const popup = form.current?.querySelector<HTMLElement>(".composer-mention-popup");
    const option = popup?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!popup || !option || popup.scrollHeight <= popup.clientHeight) return;
    const viewport = popup.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < viewport.top) popup.scrollTop += row.top - viewport.top;
    else if (row.bottom > viewport.bottom) popup.scrollTop += row.bottom - viewport.bottom;
  }, [optionCount, selectedIndex, slashQuery, query]);

  function chooseRecipient(option: MentionOption) {
    if (!mention) return;
    setRecipient(option);
    setText(text.slice(0, mention.index + mention[1]!.length));
    form.current?.querySelector("textarea")?.focus();
  }

  function chooseCommand(option: ComposerCommandOption) {
    if (!slashOpen || option.disabledReason) return;
    setSelectedCommand(option.id);
    setText(`/${option.id}${option.takesArgument ? " " : ""}`);
    form.current?.querySelector("textarea")?.focus();
  }

  const send = async () => {
    if (!canSend || saving.current) return;
    saving.current = true;
    try {
      if (await onSubmit?.({ text: text.trim(), files, recipient: replyContext ? undefined : recipient, command }) === false) return;
    } finally {
      saving.current = false;
    }
    setText((current) => current === text ? "" : current);
    setFiles((current) => current.filter((file) => !files.includes(file)));
    if (command) setSelectedCommand((current) => current === command.id ? undefined : current);
    if (!replyContext) setRecipient(undefined);
    const line = form.current?.querySelector('[data-slot="prompt-sweep"]');
    if (line && form.current && motionScale(form.current)) gsap.fromTo(line, { scaleX: 0, opacity: 1, transformOrigin: "left" }, { scaleX: 1, duration: 0.5, ease: "cue", onComplete: () => void gsap.to(line, { opacity: 0, duration: 0.3 }) });
  };

  React.useEffect(() => {
    if (!streaming) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onStop?.();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [streaming, onStop]);

  return (
    <form
      ref={form}
      data-slot="prompt-input"
      data-over={over || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      onDragOver={(e) => attachments && (e.preventDefault(), setOver(canAttach))}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (!attachments) return;
        e.preventDefault();
        setOver(false);
        if (!canAttach) return;
        setFiles((f) => [...f, ...Array.from(e.dataTransfer.files)]);
      }}
      className={cn(
        paper ? "paper-composer" : "relative grid gap-2 overflow-hidden rounded-2xl border border-input bg-card p-2 shadow-raised transition-[border-color,box-shadow] duration-150 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/20 data-[over]:border-ring data-[over]:bg-signal/5",
        (mentionOptions || commandOptions) && "overflow-visible",
        className,
      )}
      {...props}
    >
      <span data-slot="prompt-sweep" aria-hidden="true" className="absolute inset-x-0 top-0 h-0.5 bg-signal opacity-0" />
      {files.length > 0 && (
        <ul className={cn("composer-attachment-list", !paper && "flex flex-wrap gap-1.5 px-1 pt-1")}>
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} className={cn("composer-attachment", !paper && "inline-flex h-7 max-w-48 items-center gap-1.5 rounded-lg border border-border bg-muted/60 ps-2 pe-1 text-xs")}>
              {paper ? <DraftImage file={f} /> : <PaperclipIcon className="composer-attachment-icon size-3 shrink-0 text-muted-foreground" />}
              <span className="composer-attachment-details truncate" title={f.name}>
                <strong className="composer-attachment-name truncate">{f.name}</strong>
                {paper && <small>{fileSize(f.size)}</small>}
              </span>
              <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((all) => {
                const index = all.indexOf(f);
                return all.filter((_, j) => j !== index);
              })} className="composer-attachment-remove relative grid size-5 place-items-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground">
                <XIcon className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {replyContext}
      {recipient && !replyContext && (
        <div className="chat-reply-context">
          <strong>To {recipient.name}</strong>
          <button type="button" className="back-button" onClick={() => setRecipient(undefined)}>Remove mention</button>
        </div>
      )}
      {mention && (
        <div className="composer-mention-popup paper-composer-popover">
          {paper ? <div className="paper-composer-popover-heading"><strong>Mention an agent</strong><small>Send to deliver</small></div> : <strong>Mention a specialist</strong>}
          {matches.length ? (
            <div aria-label="Specialists" role="listbox" id={menuId}>
              {matches.map((option, index) => (
                <button
                  key={option.workflowAgentId ?? option.role}
                  id={`${menuId}-${index}`}
                  role="option"
                  aria-selected={index === selectedIndex}
                  tabIndex={-1}
                  type="button"
                  className="composer-mention-option"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => chooseRecipient(option)}
                >
                  {paper ? (
                    <>
                      <span className="paper-composer-avatar" data-role={option.role} aria-hidden="true">{option.name.split(/\s+/).map((part) => part[0]).slice(0, 2).join("")}</span>
                      <span className="paper-composer-option-label"><strong>{option.name}</strong>
                        {option.workflowAgentId && <small>{option.status}</small>}
                      </span>
                      <small className="paper-composer-option-badge" data-status={option.status.startsWith("Busy") || option.status.startsWith("Waiting") ? "busy" : option.workflowAgentId || option.status === "Active" ? "active" : "start"}>
                        {option.status.startsWith("Busy") ? "Busy" : option.status.startsWith("Waiting") ? "Waiting" : option.workflowAgentId ? "Active" : option.status}
                      </small>
                    </>
                  ) : <><span>{option.name}</span><small>{option.status}</small></>}
                </button>
              ))}
            </div>
          ) : paper ? (
            <div role="status" className="paper-composer-empty"><strong>No agent matches @{mention[2]}</strong><small>Edit the name, or close the picker to send plain text.</small></div>
          ) : <p>No matching specialist. Press Esc to keep typing.</p>}
          {paper && <div className="paper-composer-popover-footer" aria-hidden="true">{matches.length ? "↑↓ Move · Enter Select · " : ""}Esc Close</div>}
        </div>
      )}
      {slashOpen && (
        <div className="composer-command-popup composer-mention-popup paper-composer-popover">
          <div className={cn("composer-command-heading paper-composer-popover-heading", !paper && "mb-2 flex items-center justify-between gap-2 border-b border-border px-1 pb-2")}>
            <strong>Slash commands</strong>
            <small className="composer-command-instruction text-muted-foreground">Filter by typing</small>
          </div>
          {slashMatches.length ? (
            <div aria-label="Slash commands" role="listbox" id={menuId}>
              {slashMatches.map((option, index) => (
                <button
                  key={option.id}
                  id={`${menuId}-${index}`}
                  role="option"
                  aria-selected={index === selectedIndex}
                  aria-disabled={Boolean(option.disabledReason)}
                  tabIndex={-1}
                  type="button"
                  className="composer-command-option composer-mention-option"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => chooseCommand(option)}
                >
                  {paper && <span className="paper-composer-option-icon" aria-hidden="true">/</span>}
                  <span className="composer-command-label paper-composer-option-label grid gap-0.5">
                    <strong>/{option.id}</strong>
                    <small>{option.disabledReason ?? option.description}</small>
                  </span>
                  {option.disabledReason && <small className="composer-command-unavailable paper-composer-option-badge">Unavailable</small>}
                  {!option.disabledReason && index === selectedIndex && <span aria-hidden="true" className="composer-command-selected paper-composer-option-check">✓</span>}
                </button>
              ))}
            </div>
          ) : <p role="status">No matching command. Press Esc to keep typing.</p>}
          <div className={cn("composer-command-keys paper-composer-popover-footer", !paper && "mt-2 border-t border-border px-1 pt-2 text-xs text-muted-foreground")} aria-hidden="true">↑↓ Move · Enter Select · Esc Close</div>
        </div>
      )}
      <textarea
        ref={inputRef}
        value={text}
        rows={1}
        disabled={disabled}
        placeholder={placeholder}
        aria-label="Message"
        aria-autocomplete={mentionOptions || commandOptions ? "list" : undefined}
        aria-controls={optionCount ? menuId : undefined}
        aria-activedescendant={optionCount ? `${menuId}-${selectedIndex}` : undefined}
        aria-describedby={commandHint ? `${menuId}-command-hint` : undefined}
        onChange={(e) => {
          setText(e.target.value);
          if (selectedCommand && !selectedComposerCommand(e.target.value, selectedCommand)) setSelectedCommand(undefined);
          setChooserDismissed(false);
          setSelection(0);
        }}
        onPaste={(e) => {
          if (!e.clipboardData.files.length || !attachments) return;
          if (canAttach) setFiles((f) => [...f, ...Array.from(e.clipboardData.files)]);
          else e.preventDefault();
        }}
        onKeyDown={(e) => {
          if ((mention || slashOpen) && !e.nativeEvent.isComposing) {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setChooserDismissed(true);
              return;
            }
            if (optionCount && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault();
              const direction = e.key === "ArrowDown" ? 1 : -1;
              setSelection((selectedIndex + optionCount + direction) % optionCount);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (slashOpen && slashMatches[selectedIndex]) chooseCommand(slashMatches[selectedIndex]);
              else if (matches[selectedIndex]) chooseRecipient(matches[selectedIndex]);
              return;
            }
          }
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (!e.repeat) void send();
          }
        }}
        className={cn("composer-message-input", !paper && "max-h-48 min-h-11 w-full resize-none bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground/80 [field-sizing:content]")}
      />
      {commandHint && <small id={`${menuId}-command-hint`} role="status" className="composer-command-hint px-2 text-muted-foreground">{commandHint}</small>}
      <div className="composer-toolbar flex flex-wrap items-center gap-1">
        <div className={cn("composer-toolbar-controls", !paper && "contents")}>
          {attachments && (
            <>
              <button
                type="button"
                aria-label="Attach files"
                disabled={!canAttach}
                onClick={() => picker.current?.click()}
                className={cn("composer-attach", !paper && "grid size-8 place-items-center rounded-lg text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50")}
              >
                {paper ? <><PlusIcon aria-hidden="true" /> Attach</> : <PaperclipIcon className="composer-attach-icon size-4" />}
              </button>
              <input
                ref={picker} type="file" accept={attachmentAccept} multiple hidden disabled={!canAttach}
                onChange={(event) => {
                  const chosen = Array.from(event.currentTarget.files ?? []);
                  setFiles((current) => [...current, ...chosen]);
                  event.currentTarget.value = "";
                }}
              />
            </>
          )}
          {paper && attachments && toolbar && <span className="composer-toolbar-divider" aria-hidden="true" />}
          {toolbar}
        </div>
        <div className={cn("composer-toolbar-actions", !paper && "contents")}>
          {usageIndicator}
          {commandOptions && !replyContext && !recipient && !files.length && !command && (
            <button
              type="button"
              aria-label="Browse slash commands"
              aria-expanded={slashOpen}
              disabled={disabled || streaming || Boolean(text.trim() && composerSlashQuery(text) === null)}
              className={cn("composer-command-trigger", !paper && "back-button disabled:opacity-40")}
              onClick={() => {
                if (!text.trim()) setText("/");
                setChooserDismissed(false);
                setSelection(0);
                form.current?.querySelector("textarea")?.focus();
              }}
            >
              /
            </button>
          )}
          {mentionOptions && !replyContext && !recipient && !command && (
            <button
              type="button"
              aria-label="Mention a specialist"
              aria-expanded={Boolean(mention)}
              disabled={disabled || slashOpen}
              className={cn("composer-mention-trigger", !paper && "back-button")}
              onClick={() => {
                if (!mention) setText((current) => `${current.trimEnd()}${current.trim() ? " " : ""}@`);
                setChooserDismissed(false);
                setSelection(0);
                form.current?.querySelector("textarea")?.focus();
              }}
            >
              @
            </button>
          )}
          {!paper && <span className="composer-keyboard-hint ms-auto hidden items-center gap-1 pe-1 text-[0.6875rem] text-muted-foreground sm:flex">
            {streaming ? (
              <>
                <kbd className="cue-kbd">esc</kbd> to stop
              </>
            ) : mention || slashOpen ? (
              <><kbd className="cue-kbd">⏎</kbd> to select</>
            ) : (
              <>
                <kbd className="cue-kbd">⏎</kbd> to send
              </>
            )}
          </span>}
          {streaming ? (
            <button
              type="button"
              onClick={onStop}
              aria-label="Stop generating"
              className="composer-submit relative grid size-8 place-items-center rounded-full bg-primary text-primary-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95"
            >
              {!paper && <span aria-hidden="true" className="absolute inset-0 animate-ping rounded-full bg-signal/40 motion-reduce:hidden" />}
              {paper && <span>Stop</span>}
              <SquareIcon className="relative size-3 fill-current" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!canSend}
              aria-label="Send message"
              className="composer-submit grid size-8 place-items-center rounded-full bg-primary text-primary-foreground outline-none transition-[opacity,scale] duration-150 focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95 disabled:opacity-30"
            >
              {paper && <span>Send</span>}
              <ArrowUpIcon className="size-4" />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}

export { PromptInput };
export type { PromptInputProps };
