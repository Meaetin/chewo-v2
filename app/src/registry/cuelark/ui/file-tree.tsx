"use client";

import * as React from "react";
import { ChevronRightIcon, FileIcon, FolderIcon, FolderOpenIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import type { FileNode as TreeNode } from "../../../shared/contracts";

type FileTreeProps = Omit<React.ComponentProps<"div">, "onSelect"> & {
  tree: TreeNode[];
  /** Selected file path, e.g. "src/lib/tax.ts". */
  selected?: string;
  onSelect?: (path: string) => void;
  defaultExpanded?: string[];
};

const STATUS = {
  untracked: { letter: "U", label: "Untracked" },
  added: { letter: "A", label: "Added" },
  modified: { letter: "M", label: "Modified" },
  deleted: { letter: "D", label: "Deleted" },
  renamed: { letter: "R", label: "Renamed" },
  copied: { letter: "C", label: "Copied" },
  conflicted: { letter: "!", label: "Conflicted" },
  mixed: { letter: "±", label: "Mixed changes" },
} satisfies Record<NonNullable<TreeNode["status"]>, { letter: string; label: string }>;

function FileTree({ tree, selected, onSelect, defaultExpanded = [], className, ...props }: FileTreeProps) {
  const [open, setOpen] = React.useState(() => new Set(defaultExpanded));
  const toggle = (p: string) => setOpen((s) => (s.has(p) ? (s.delete(p), new Set(s)) : new Set(s).add(p)));

  const render = (nodes: TreeNode[], base: string): React.ReactNode =>
    nodes.map((n) => {
      const path = base ? `${base}/${n.name}` : n.name;
      const folder = !!n.children;
      const isOpen = open.has(path);
      const status = n.status && STATUS[n.status];
      const description = status && (folder && n.status !== "mixed"
        ? `Contains ${status.label.toLowerCase()} files`
        : status.label);
      const Icon = folder ? (isOpen ? FolderOpenIcon : FolderIcon) : FileIcon;
      return (
        <li key={path} className="file-tree-item" role="treeitem" aria-expanded={folder ? isOpen : undefined} aria-selected={selected === path}>
          <button
            type="button"
            onClick={() => (folder ? toggle(path) : onSelect?.(path))}
            title={description ? `${path} · ${description}` : path}
            aria-label={description ? `${n.name}, ${description}` : undefined}
            className={cn(
              "file-tree-row flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1 text-left font-mono text-xs outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50",
              selected === path && "bg-accent text-accent-foreground",
            )}
          >
            <span aria-hidden="true" className="file-tree-toggle flex w-3.5 shrink-0 items-center">
              {folder && <ChevronRightIcon className={cn("file-tree-chevron size-3.5 text-muted-foreground transition-transform duration-200 ease-cue", isOpen && "rotate-90")} />}
            </span>
            <Icon aria-hidden="true" className="file-tree-icon size-3.5 shrink-0 text-muted-foreground" />
            <span data-git-status={n.status} className="file-tree-name min-w-0 flex-1 truncate">{n.name}</span>
            {status && <span aria-hidden="true" data-git-status={n.status} className="file-tree-status w-4 shrink-0 text-center text-[0.6875rem] font-semibold">{status.letter}</span>}
          </button>
          {folder && isOpen && (
            <ul className="file-tree-group" role="group">
              {render(n.children!, path)}
            </ul>
          )}
        </li>
      );
    });

  return (
    <div data-slot="file-tree" className={cn("file-tree-container rounded-xl border border-border bg-card p-1.5", className)} {...props}>
      <ul className="file-tree-list" role="tree" aria-label="Files">
        {render(tree, "")}
      </ul>
    </div>
  );
}

export { FileTree };
export type { FileTreeProps, TreeNode };
