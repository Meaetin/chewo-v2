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

The reviewer receives the app's read-only Code review and quality procedure as part of its role instructions. The other role documents name approved external skills and when to use them. External skills depend on the selected CLI and its tools. The workstation reports missing capabilities and uses a disclosed fallback when available. Global skill installation is managed separately.

The workstation runtime enforces the action policy in [PRD §4.5](../PRD.md#45-permissions-and-safety). Role instructions cannot grant broader permissions. Architecture, Release/Ops, and Mobile remain candidate roles in the PRD and have no first-release role files.
