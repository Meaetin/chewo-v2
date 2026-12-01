# Agent roles

These six `AGENTS.md` files are the workstation's canonical role instructions. The workstation loads the selected role for each task and maps it to the native agent format of the chosen provider. They are app-owned; they are not copied into a user's project repository.

| Role file | Used for |
| --- | --- |
| `orchestrator/AGENTS.md` | Planning, delegation, question routing, integration, verification, and final reporting |
| `product-ux/AGENTS.md` | User flow, interaction, accessibility, and design acceptance criteria |
| `web/AGENTS.md` | Browser UI implementation and browser verification |
| `backend/AGENTS.md` | API, server, and data implementation |
| `reviewer/AGENTS.md` | Independent review of the combined change |
| `qa/AGENTS.md` | Complex behavior, regressions, or disputed verification |

The role documents name approved skills and when to use them. Writing these files does not install a skill. Before a run, the workstation checks the selected CLI for each triggered skill and its required tools. It reports unavailable skills; it uses a disclosed fallback when one can meet the task and pauses when the missing capability is essential. It does not change global Codex or Claude configuration automatically.

The workstation runtime enforces the action policy in [PRD §4.5](../PRD.md#45-permissions-and-safety). Role instructions cannot grant broader permissions. Architecture, Release/Ops, and Mobile remain candidate roles in the PRD and have no first-release role files.
