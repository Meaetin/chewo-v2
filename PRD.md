# Agent Workstation — Product Requirements Document

**Status:** Design selected, 23 November 2026  
**Decision state:** The user approved the conversation-workbench design study and the shared agent chat designs. The [implementation plan](IMPLEMENTATION_PLAN.md) defines the shared conversation and direct-reply behavior and takes precedence over the original interaction model below. After the [Phase 0 probe](phase0/RESULTS.md), the user chose a Codex-first implementation; Claude remains a planned provider and requires a working CLI session before integration. Automatic local checks require a proven restricted runner or user approval.

## 1. Product summary

Build a workstation where a user can ask for software engineering work in one conversation while a main orchestrator plans, assigns work to specialist agents, collects their results, coordinates questions, checks completion, and reports the outcome. The interface must make the project, current conversation, workflow stage, active agents, and their work easy to inspect.

The product will be a standalone, local-first desktop app for a solo user. Its first workflow is a simple user-facing feature in an existing web repository, ending in a reviewed diff and recorded checks. The first release targets macOS with Electron and TypeScript; Windows and Linux are possible later targets. The first implementation uses the user's installed Codex CLI. An unmodified Claude Code CLI remains a planned second provider once local access and integration checks pass. Local models are deferred.

## 2. Problem and desired outcome

Multi-agent engineering work is hard to supervise when plans, agent assignments, questions, outputs, and verification are scattered across conversations and logs. The user needs one place to understand what is happening, intervene at decision points, and see evidence that the work is complete.

**Desired outcome:** Given a project and a request, the user can follow the work from clarification through implementation and verification, inspect each agent's task and artifacts, answer routed questions, and receive a final report with test results and outstanding risks.

## 3. Users and release boundary

**Primary user:** A solo software engineer directing work on a local web project.

**First release boundary:** One user, one local web project at a time, on macOS, using Codex. The first complete run implements a simple user-facing feature in an existing repository and produces a reviewed diff with check results. Team collaboration, mobile implementation, Claude integration, local model support, and Windows or Linux packaging are outside this first release. This first build is for personal use; future distribution remains open.

## 4. Functional requirements

### 4.1 Main orchestrator

The orchestrator must:

1. Interpret the request and restate the intended outcome, constraints, and unresolved decisions.
2. Produce a reviewable plan with tasks, dependencies, assigned roles, expected artifacts, and completion checks.
3. Assign bounded tasks to matching specialists. Each assignment must include context, allowed scope, inputs, and a clear definition of done.
4. Create and maintain the session's task list from the plan. Record each task's owner, dependencies, acceptance criteria, and state; update it as work progresses and mark a task complete only after its acceptance checks pass. Before launching concurrent writing tasks, establish separate file ownership and any shared interface contract; different specialist roles alone do not justify parallel execution.
5. Collect and summarize agent results, preserving links to artifacts, changes, commands, and check results.
6. Route questions between the user and agents. A task waiting for an answer must have an explicit blocked state; an answer must be delivered to the correct agent and recorded in the session.
7. Verify the integrated result against the plan's checks, report failures accurately, and request follow-up work where needed.
8. Produce a final report covering delivered changes, evidence of verification, unresolved issues, and any required user action.

The product can enforce completion checks and expose failures; it cannot guarantee that every task will succeed. Failed, cancelled, and blocked outcomes must be first-class states.

For cross-layer work, the orchestrator must settle the shared contract before assigning parallel implementation. An API contract includes its path and method, authentication, request and response shapes, and error behavior. Where practical, commit a shared schema or specification to the session branch before creating task branches; every task must receive the same contract version. If the feature is small, the contract is uncertain, or file ownership overlaps, assign one agent the whole vertical slice. If implementation reveals a needed contract change, pause affected tasks, update the contract, and replan before they continue. Cloud preparation may run in parallel only after its required interface and configuration are known; deployment follows integrated verification and the approval policy.

### 4.2 Specialist agent catalog

These are **candidate roles**, not a requirement to start every role on every request. The first six approved roles have app-owned instructions under [`agents/`](agents/README.md); provider adapters will load or translate them into the native agent format each CLI requires. Architecture, Release and operations, and Mobile remain candidates without first-release role files.

| Role | Responsibility | When to invoke |
| --- | --- | --- |
| Product and UX | Clarify user flows, interaction requirements, accessibility, and design acceptance criteria | User-facing feature or uncertain product behavior |
| Architecture | Identify module boundaries, dependencies, data flow, and technical risks | Cross-cutting or structurally complex work |
| Mobile developer | Implement and verify platform-specific mobile code | Later platform expansion; not a first-release role |
| Web frontend developer | Build browser UI and interactions | Web application work |
| Backend and data developer | Build APIs, persistence, and integrations | Server or data work |
| Test and QA | Design meaningful checks, run the app or tests, reproduce failures | Work requiring independent behavior verification |
| Code reviewer | Review changes for correctness, maintainability, security, and adherence to project rules | Before acceptance or merge; separate from the implementer |
| Release and operations | Prepare builds, deployment, migration, and release evidence | Delivery beyond local code changes |

**Operating rule:** The orchestrator selects only the specialists justified by the task. Research, documentation, security, and performance can initially be capabilities or review checklists, then become dedicated roles if demand warrants them.

**Approved first-release roster rule:** The orchestrator, Web implementer, and independent Code reviewer are the core roles for a development task. Product and UX joins when the task changes a user-facing experience; the first reference workflow therefore includes it. Backend and data joins for server-side work. Test and QA joins for complex interactions, regressions, or disputed verification. Other specialist roles remain available only when a task warrants them.

**Simplified QA rule:** For a routine user-facing feature, the implementer runs the browser check and the reviewer inspects the evidence. A separate Test and QA agent joins for complex interactions, regressions, or disputed results.

#### First-release role contracts

| Role | Task and output | Boundary |
| --- | --- | --- |
| Orchestrator | Clarify intent; create the plan, dependencies, contracts, assignments, integration order, and completion checks; route questions; integrate results; report the outcome | Enforces the approved action gates and parallel launch rules; cannot treat a specialist's claim as verification evidence without the recorded result |
| Product and UX | For user-facing work, describe the user flow, interaction states, accessibility needs, and acceptance criteria; provide a light wireframe when useful | Does not implement code by default; sends questions and decisions through the orchestrator |
| Web implementer | Implement assigned browser UI behavior, add relevant checks, run the permitted browser verification, and return changed files and evidence | Writes only in its assigned task worktree and follows the agreed API contract; does not publish or deploy |
| Backend and data | Define or implement the agreed API/data contract, server behavior, migrations when in scope, and relevant checks | Writes only in its assigned task worktree; cannot change a shared contract silently or deploy |
| Code reviewer | Independently inspect the combined diff against requirements and project rules; return evidence-backed blocking and nonblocking findings | Read-only; does not implement the change it reviews or waive a failed check |
| Test and QA | For complex or disputed behavior, reproduce failures, design meaningful checks, and report browser or test evidence | Does not replace the implementer's normal checks; any fix is reassigned as a writing task |

Every specialist reports status, output artifacts, and unresolved questions to the orchestrator. The orchestrator consolidates questions for the user and returns answers to the correct task. A role document cannot grant permissions beyond the workstation runtime policy.

### 4.3 Workspace interface

The selected first-release direction is a conversation workbench with a distinct navigation strip, project sidebar, main pane, and right rail. The sidebar and main pane headers form the top row; there is no separate application chrome or global back/forward bar. The main pane header identifies the selected provider (Codex or Claude), session name, and branch name. It remains visible when a terminal occupies the main pane. When no branch exists, it labels the project base folder. The header has a new-terminal plus button immediately left of the right-rail toggle. When terminals are in the main pane, it also shows an “X terminals running” button that returns to those terminals from chat or another view. The header does not need active-agent text, Diff, or Plan actions.

The workstation supports light and dark themes across navigation, conversations, task and pipeline views, file previews, component surfaces, and terminals. A visible toggle lets the user switch themes. On first use, the theme follows the operating system; an explicit choice is saved locally and takes precedence on later launches.

The Electron renderer should use the original [Cuelark React component source](https://ui.cuelark.com/docs/installation), with thin adapters to workstation data, for fitting agent workflows. The [36-component adoption list](designs/agent-workstation/cuelark-component-map.md) records the user's selected components, their current design-study use, and their intended placement. Keep components without a current use available for later workflows rather than forcing them into the default chat. A hand-built visual substitute does not count as adoption. Keep the conversation compact; show approvals, diffs, tests, errors, sources, and diagnostics when that state exists or the user opens the relevant detail. Plan and Confirmation must follow the workstation's approval policy. Reasoning and Chain of Thought may show only progress or summaries actually exposed by the selected provider; never imply access to hidden model reasoning.

The user selected the [interactive design study](designs/agent-workstation/option-1.html) after reviewing light and dark themes across a new chat before its first message, active work, approval, passing checks, failed checks, and web preview. The new chat centers its Prompt Input, Codex/Claude selector, context meter, project label, and up to three starter suggestions in the main pane. In the Codex-first release, the Claude choice is visibly unavailable until its integration gate passes. After the first message, the input moves to the bottom of the conversation and the chosen provider is fixed for that session. The new chat shows the selected provider and project base folder, with no session branch, tasks, timeline, or changed files yet. Its project file tree and base-folder terminal remain available. The context meter uses illustrative data in the design study; production must wait for reliable provider usage and context-limit data. After work starts, each state remains a chat transcript, with plans, results, errors, and previews attached to agent replies. Its scenario controls and displayed outcomes are mock data for visual review.

The right rail can be toggled and resized. It is one vertically scrollable stack without a generic title row, close button, Overview label, or New terminal action. Compact terminal cards appear first, above an orchestrator-managed Tasks section, then the fixed timeline, changed files with per-file and total added/deleted line counts, and a project file tree. The Tasks section reflects the session plan and task states; completed tasks are crossed out, while active and blocked tasks remain distinguishable. The timeline starts at planning; it has no stage numbers, progress counts, intake row, or queued-agent list. Each stage shows agents who have run or are running there.

The new-terminal button opens a separate terminal session in the right rail unless at least one terminal is in the main pane; in that case, new terminals open in the main pane. A sidebar terminal can move to the main pane, and a main-pane terminal can move back to the sidebar without restarting or losing its history. Main-pane terminals appear as switchable tabs, with a Main chat return control and the move-to-sidebar action on the same row rather than a second toolbar. Returning from terminals to the main chat preserves the terminal sessions; the running-terminal count button reopens them. Each terminal starts in the session worktree when a session branch exists, or the project base folder otherwise. Selecting an agent opens that agent's conversation in the main pane, replacing the session chat until the user returns to it. Selecting a file from the change list or project tree opens its current contents in the main pane; the view updates when agents change that file. Chat messages have no profile pictures; the user's messages align right and agent messages align left.

The interface must show:

- A project sidebar with project switcher and project status.
- Previous chat sessions and the current session, with clear navigation and search or filtering once session volume warrants it.
- A main conversation view for user requests, questions, decisions, progress summaries, and final outcomes.
- A clickable side view of active and completed agents. Each agent detail shows its assignment, state, start and end times, visible progress events, outputs, files or artifacts, and check results.
- A workflow outline with stages such as planning, execution, integration, review, verification, and complete or blocked. It shows the current stage and the tasks and agents active within it. Stages may repeat when integration or review reveals more work.
- For parallel work, the agent detail and task outline show each agent's task branch, worktree, changed files, integration state, and conflicts. The session has a separate combined diff.
- Show why a task is queued or blocked, including unmet dependencies, an unstable contract, a resource collision, a failed worktree setup, or an approval wait. Show failed verification attempts without marking an active session as finally failed.
- Clear controls to answer a question, approve a proposed plan or action when required, cancel work, and retry failed work. Exact controls depend on the chosen execution model.

Agent details should expose useful actions and results. Private reasoning traces are not a product requirement.

### 4.4 Task and session model

- A chat can begin with a selected project or **No project**. The composer shows the selection and lets the user change it before sending the first message. Sending starts the selected provider's CLI. A projectless chat supports questions, explanations, and drafts.
- A project chat stays attached to its selected repository. Chat can inspect bounded project files. In **Auto** mode, the orchestrator proposes a plan in the conversation when the user requests changes. In **Ask** mode, it answers with read-only context.
- For a project with a Git base commit, plan approval creates the session worktree if one has not already been prepared. A dirty original checkout requires a reviewed baseline and explicit selection of any local changes to include. Plain folders and repositories with no commits apply approved edits directly with one writer in the folder. Questions and their outcomes remain in the transcript.
- A session contains the request, decisions, plan revisions, tasks, agent runs, user questions, artifacts, check results, and final outcome.
- Every task has an owner, dependency list, status, and acceptance criteria. Its status and completion evidence persist in the session, and the Tasks section updates from that state. A task is crossed out only when completed; it is not treated as complete merely because an agent stopped running.
- Suggested task states: queued, running, waiting for input, blocked, failed, cancelled, and completed.
- Verification attempts have their own pass/fail results. A failed attempt can lead to a fix task while the session remains active; the session outcome becomes failed only if work stops without a passing integrated result or an explicit waiver.
- The system must preserve enough history to resume a session and explain how the final result was reached.
- Previous chats in the sidebar are sessions created by this workstation. The workstation owns and persists their state and supports resuming them. Importing existing Codex or Claude chats is outside the first release.

### 4.5 Permissions and safety

The workstation runtime must enforce the same policy for the orchestrator and every specialist. Role prompts alone are not a permission boundary, and a Git worktree does not restrict what a shell process can access.

| Action | Approved policy |
| --- | --- |
| Planning and local edits | The user approves the plan and editable scope. With a Git base commit, edits run inside a disposable worktree. In a project with no commits, the plan names the original folder and one writer applies changes there after approval. Material expansion of scope requires approval of a revised plan. |
| Local checks | Vetted builds, tests, and formatters may run automatically only when runtime restrictions confine writes to the worktree or disposable storage and deny credential access and external writes. |
| Dependencies | Ask approval for the exact packages, lockfile, lifecycle scripts, and install command. A change to those details needs new approval. |
| Remote or credentialed checks | Ask approval for a scoped batch naming the remote target and credential scope. |
| First push and PR | Show the exact diff and destination, then request one approval covering both push and PR creation. A changed diff or destination invalidates that approval. |
| Draft PR update | May proceed automatically only within the approved task scope, while the PR remains a draft, and when push-triggered CI is safe for unattended runs. Record each new diff. |
| Ready PR update | Marking a draft ready for review, or updating an already ready PR, requires approval of the current diff. |
| Merge, deploy, rollback | Each action requires its own approval. Merge and deploy approvals identify the exact source commit and target branch or environment and expire if either changes. Rollback requires separate approval even after a failed deployment. |

The app must keep a durable, inspectable local audit trail of plan revisions, edits, commands, sanitized results, diffs and commit IDs, approvals and denials, and remote outcomes. Keep credentials out of agent prompts and logs. Report partial remote failures, such as a successful push followed by failed PR creation, without implying the whole operation was rolled back.

### 4.6 Provider connection and session boundaries

- Let the user choose a configured provider for a session and show the installed CLI's availability and connection state. Show account, usage, or billing details only when the vendor CLI exposes them reliably; do not infer subscription billing from the selected provider alone.
- A session fixes its provider for all of its agents. The first implementation enables Codex; Claude becomes selectable only after its live integration gate passes. Per-agent provider overrides are deferred.
- The first release discovers and launches the user's installed Codex CLI. Later Claude integration must launch the user's unmodified Claude Code CLI. Each vendor tool handles its own sign-in; the workstation must not read or copy provider credentials. A separate API-key integration is deferred.
- The Electron renderer is sandboxed and communicates through a narrow, validated IPC bridge. The Node main process owns local repository access, provider process supervision, and persisted workstation sessions. Each agent run links to its provider session ID. Provider-specific streaming, approvals, cancellation, and resume behavior must be validated in a focused integration spike before the full UI depends on them. See [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security/), [Codex app-server](https://learn.chatgpt.com/docs/app-server), and [Claude CLI reference](https://code.claude.com/docs/en/cli-reference).
- Codex has a documented app-server interface for client applications and a documented ChatGPT-plan OAuth flow for open-source, locally hosted apps. The plan-sharing flow does not grant access to existing ChatGPT conversations. Its current preview limits must be checked before committing to a feature that depends on hosted tools or persistent server-side conversation state. See [Codex app-server](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server), [plan usage overview](https://developers.openai.com/siwc/token-sharing-open-source), and [preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations).
- Claude Code can be run as an unmodified binary with the end user authenticating directly, subject to Anthropic's terms. Anthropic says developers building products with the Claude Agent SDK should use API-key or supported cloud-provider authentication; a third-party app may not route requests through a user's consumer subscription credentials on their behalf. The permissible integration therefore depends on whether this remains a personal local tool or becomes a distributed product. See [Anthropic's Claude Code legal and compliance guidance](https://code.claude.com/docs/en/legal-and-compliance) and [Claude Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview).
- Local model support is deferred. Codex documents local Ollama and LM Studio options, but support for a particular local model and the agent features this product needs would require validation. Claude local-model support is unverified. See [Codex advanced configuration](https://learn.chatgpt.com/docs/config-file/config-advanced).
- The first-release session history is authored and owned by this workstation.
- A plain `AGENTS.md` per subagent is not a native cross-provider agent definition. Codex uses `AGENTS.md` for project instructions and loads custom subagents from TOML files under `.codex/agents/`. Recent Claude Code releases can also read `AGENTS.md` as project guidance in some configurations, but load custom subagents from Markdown files with YAML frontmatter under `.claude/agents/` or from a session's `--agents` configuration. See [Codex custom agents](https://learn.chatgpt.com/docs/agent-configuration/subagents), [Codex `AGENTS.md`](https://learn.chatgpt.com/docs/agent-configuration/agents-md), [Claude project instructions](https://code.claude.com/docs/en/memory), and [Claude custom subagents](https://code.claude.com/docs/en/sub-agents).
- Keep vendor-neutral role specifications in the workstation, then load or translate them through each provider adapter. Do not assume placing an `AGENTS.md` in a target Git repository creates the intended specialist on both providers.

## 5. Quality requirements and acceptance criteria

- **Visibility:** The user can identify the current stage, each running agent's task and state, and the reason for any wait or failure without reading raw logs.
- **Traceability:** Every completed task links to its output and verification evidence.
- **Correct routing:** A user answer reaches the waiting task and is reflected in the plan or task outcome.
- **Reliable state:** Refreshing or reopening a session preserves its plan, statuses, questions, and artifacts.
- **Accessible UI:** Keyboard navigation, readable status labels, and non-color-only state cues are required.
- **Honest completion:** The orchestrator reports skipped, failed, or unavailable checks instead of claiming success.
- **Failure recovery:** The user can inspect a failed task and retry or revise its assignment without losing the session history.
- **Completion gate:** A feature is complete only when its stated acceptance criteria are met, applicable repository checks pass, the changed browser behavior has been verified, and the independent reviewer has no blocking findings. Failed or unavailable checks remain visible and keep the work incomplete unless the user explicitly waives them.
- **Check waiver:** Only the user may waive a specific failed or unavailable check. The waiver records the check, reason, actor, and time in the audit trail and final report. A result with any waiver is labeled **completed with waiver**, never an unqualified pass. A check waiver does not waive a blocking code-review finding.
- **Project folders:** Open plain folders and existing local repositories. Show the Git status in the header when a project has no Git metadata or no commits. Record the Git base commit or the approved folder contents for diff and review.

### 5.1 Parallel work and integration

The workstation supports concurrent code-writing tasks under these settled rules:

1. **Session isolation:** Start each session from a recorded Git base commit in its own branch and worktree. Do not switch the user's original checkout. If the original checkout has uncommitted changes, pause before session setup and let the user choose to start from the last commit, include a reviewable snapshot of selected changes, or cancel. Apply an included snapshot to the session baseline before task branches are created. Do not silently include ignored files or credentials. Record the selected baseline and snapshot. Git worktrees provide separate working directories; a branch name alone does not isolate files or the index. See [Git worktree documentation](https://git-scm.com/docs/git-worktree).
2. **Task isolation:** Give each concurrent writing task a unique task branch and worktree from the current session integration baseline. Branches belong to tasks, not permanently to agent roles. The session branch has one integration owner.
3. **Launch gate:** Start every eligible writing task; the first release has no fixed numerical writer cap. Eligibility requires satisfied dependencies, stable shared contracts, separate file ownership, and runtime setup that avoids port, database, build-cache, or other resource collisions. Show ineligible tasks as queued or blocked with their reason, rather than applying a hidden cap. Separate worktrees do not isolate machine resources or provider capacity.
4. **Serial integration:** Commit task results on their task branches, then integrate them one at a time into the session branch in dependency order. Integrate automatically when Git reports no conflict. On a conflict, pause integration, preserve both task branches, surface the conflicting files, and assign one owner to resolve the choice; do not silently select one behavior. See [Git merge documentation](https://git-scm.com/docs/git-merge).
5. **Combined verification:** Rerun applicable checks and the end-to-end browser verification on the integrated session branch. The independent reviewer inspects the combined diff. A clean Git merge establishes only that the text integrated, not that independently written parts work together.
6. **Recovery:** If combined checks fail after a clean integration, keep the integration commit, record the verification attempt as failed, and create a fix task from the latest session revision. The session remains active while the fix is underway. Mark its final outcome failed only if work stops without passing integrated verification or an explicit user waiver.

For a button that calls an API, the orchestrator first establishes the endpoint path and method, authentication, request and response fields, and error behavior. Ideally it commits a shared schema or API specification to the session branch before launching the Web and Backend agents from that baseline. They may then implement in parallel with separate ownership. If the contract is still being discovered or the change is small, one implementer owns the whole frontend-to-backend slice. A contract change during implementation pauses affected agents until the contract and plan are updated. Cloud preparation can overlap with implementation only when its interface and configuration are known; deployment follows combined verification and its separate approval.

Worktree setup can require project-specific ignored files, dependencies, ports, or build caches. The first release must report setup failures and resource conflicts, offer cancellation, and keep the task state visible. The approval policy in §4.5 governs commands and external actions in every worktree.

### 5.2 First-release acceptance scenario

In an existing local Git web project, the user selects Codex, asks for a simple user-facing feature, and sees a plan with assigned agents and completion checks. The workstation creates a session branch and worktree without changing the original checkout. The user can open each agent's task and progress, answer a routed question, and inspect the combined diff. After any parallel task branches are integrated, applicable repository checks, browser behavior verification, and independent code review run on the combined result. The final report identifies the delivered changes and links to each check result. Closing and reopening the app preserves the session and its evidence. When Claude integration is enabled later, the same core scenario must pass through its CLI; provider-specific gaps are recorded rather than hidden.

## 6. Approved skill policy and role mapping

Skills are enabled only when their actual workflow fits a role and task. The workstation's role specification defines standing behavior; a skill supplies a specialized procedure. A skill visible in this Codex session is not automatically installed or usable in Claude Code. Codex project skills live under `.agents/skills/` and custom agents inherit available skills; Claude project skills live under `.claude/skills/` and an agent file can preload named skills. The app must map desired skills to each runtime, validate availability and required tools, and show a missing skill rather than silently claiming it ran. See [Codex skills](https://learn.chatgpt.com/docs/build-skills), [Codex custom agents](https://learn.chatgpt.com/docs/agent-configuration/subagents), [Claude skills](https://code.claude.com/docs/en/skills), and [Claude subagent skill preloading](https://code.claude.com/docs/en/sub-agents). Approved mapping:

| Role | Candidate skill | Assessment for the first workflow |
| --- | --- | --- |
| Product and UX | `product-design:audit` | Conditional: assess an existing product flow; availability must be verified for the selected provider. |
| Product and UX | `product-design:ideate` | Conditional: create visual alternatives only when requested and supported by the selected provider. |
| Web frontend developer | `frontend-design:frontend-design` | Conditional: new visual design or substantial UI reshaping, not every small edit. |
| Web frontend and backend developers | `context7-mcp` | Standard when code depends on an external library or API; fetch current documentation. |
| Architecture | `codebase-design` | Conditional: module boundaries or substantial restructuring. |
| Test and QA | `mattpocock-skills:diagnosing-bugs` | Conditional: hard bugs with a reproducible failure loop. |
| Code reviewer | `code-review-and-quality` | Standard for independent review across correctness, simplicity, architecture, security, and performance. |
| Code reviewer | `two-axis-review` | Deferred: requires a fixed Git comparison point and issue-tracker setup. |
| Release and operations | `base-config:pr-creator` | Deferred: its scripted PR and merge workflow must be adapted to the approved action gates before use. |

The role and skill policy has been reviewed with the user. The six approved [role files](agents/README.md) name their allowed skills and triggers. No global Codex or Claude skill installation has been made. The workstation will check skill and tool availability in the selected CLI, disclose a missing capability, use a suitable disclosed fallback when possible, and pause only when the capability is essential. Mobile and macOS engineering skills can be considered when those platforms enter scope.

## 7. Implementation feasibility gates

1. **Execution restriction:** The [Phase 0 probe](phase0/RESULTS.md) validated Codex streaming, approval denial, cancellation, resume, and scoped edits. A writable-mode outside-root tool attempt and a restricted runner for unattended local checks remain unproven. Agent commands cannot exceed the PRD policy while these gaps remain.
2. **Provider and skill delivery:** Codex discovered a project skill and accepted thread-scoped role instructions, but invoking approved skills in the full workflow still needs verification. Claude's live access failed in Phase 0 and its adapter and skills remain deferred. The workstation does not change global provider configuration automatically.

## 8. Explicitly deferred

- Installing or enabling skills in global Codex or Claude configuration.
- Implementing the full app before provider event handling and command restrictions have been validated with focused spikes.
