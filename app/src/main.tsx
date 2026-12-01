import { createRoot } from "react-dom/client";
import { useState } from "react";
import { App } from "./App";
import { WorkspaceApp } from "./WorkspaceApp";

function Root() {
  const [preview, setPreview] = useState(false);
  return preview
    ? <App onBackToWorkspace={() => setPreview(false)} />
    : <WorkspaceApp onOpenDesignPreview={() => setPreview(true)} />;
}

const root = document.getElementById("root");
if (!root) throw new Error("Application root is missing");
createRoot(root).render(<Root />);
