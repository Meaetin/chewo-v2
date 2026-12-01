import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { TerminalRecord } from "./shared/contracts";

export function TerminalSurface({ record, compact, theme, onError }: {
  record: TerminalRecord;
  compact?: boolean;
  theme: "light" | "dark";
  onError: (message: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const previous = useRef("");
  const ended = useRef(false);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const instance = new Terminal({
      cursorBlink: record.endedAt === null,
      disableStdin: record.endedAt !== null,
      fontFamily: '"IBM Plex Mono", Menlo, Consolas, monospace',
      fontSize: compact ? 10 : 12,
      scrollback: 5000,
      theme: {
        background: theme === "dark" ? "#06090d" : "#23332e",
        foreground: "#dce9df",
        cursor: "#c9e9ce",
        selectionBackground: "#709b8a88",
      },
    });
    const fit = new FitAddon();
    instance.loadAddon(fit);
    instance.open(element);
    instance.write(record.history);
    previous.current = record.history;
    terminal.current = instance;
    const input = instance.onData((data) => {
      void window.workstation.writeTerminal(record.id, data).catch((error) =>
        onError(String(error))
      );
    });
    const resize = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      fit.fit();
      if (record.endedAt === null) {
        void window.workstation.resizeTerminal(
          record.id,
          instance.cols,
          instance.rows,
        ).catch(() => undefined);
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    requestAnimationFrame(resize);
    if (!compact && record.endedAt === null) instance.focus();
    return () => {
      input.dispose();
      observer.disconnect();
      instance.dispose();
      terminal.current = null;
      previous.current = "";
      ended.current = false;
    };
  }, [record.id, compact]);

  useEffect(() => {
    const instance = terminal.current;
    if (!instance) return;
    if (record.history.startsWith(previous.current)) {
      instance.write(record.history.slice(previous.current.length));
    } else {
      instance.reset();
      instance.write(record.history);
    }
    previous.current = record.history;
    if (record.endedAt && !ended.current) {
      ended.current = true;
      instance.options.disableStdin = true;
      instance.options.cursorBlink = false;
      instance.write(
        `\r\n[Terminal ended: ${
          record.endReason?.replaceAll("_", " ") ?? "closed"
        }]\r\n`,
      );
    }
  }, [record.history, record.endedAt, record.endReason]);

  useEffect(() => {
    if (!terminal.current) return;
    terminal.current.options.theme = {
      background: theme === "dark" ? "#06090d" : "#23332e",
      foreground: "#dce9df",
      cursor: "#c9e9ce",
      selectionBackground: "#709b8a88",
    };
  }, [theme]);

  return (
    <div
      className={`live-terminal-surface ${compact ? "compact" : "full"}`}
      ref={host}
      aria-label={`${record.title} output`}
    />
  );
}
