# Agent Workstation

The desktop app saves Git projects, chats, task records, audit events, layout, and terminal history on this computer. The [approved design preview](PHASE_1_REVIEW.md) is available from the sidebar.

## Run and verify

For personal use on an Apple silicon Mac, extract and open the [signed Agent Workstation 0.1.1 bundle](release/Agent-Workstation-0.1.1-macos-arm64-0m3K32/Agent-Workstation-0.1.1-macos-arm64.zip). The workstation needs Git, a signed-in Codex CLI, and Node.js available at `/opt/homebrew/bin/node` or `/usr/local/bin/node` for the approval-gated local check. Node 26.0.0 passed release verification. The app searches its inherited `PATH`, `~/.local/bin`, `/opt/homebrew/bin`, and `/usr/local/bin` for Codex. Run `codex --version` and `codex login status` in Terminal to check your installation. Codex uses its existing sign-in.

To build from source, dependencies and their install scripts require the review described in the PRD. Use Node 22.12 or later and macOS with Xcode command-line tools for the native PTY build.

With dependencies already set up, open a development copy from the terminal.

```sh
cd /Users/martin/Desktop/Projects/ChewoV2/app
npm run dev
```

The command rebuilds and restarts Electron on source changes. The development app saves its own projects, chats, and settings in `app/.dev-profile`. Active agent runs and terminals end when Electron restarts. Press Control-C to stop the watcher. Use `npm run dev -- --narrow` to test the minimum window size.

For initial setup and the verification suite, run the following.

```sh
cd /Users/martin/Desktop/Projects/ChewoV2/app
npm ci --no-audit --no-fund
npm run rebuild:native
npm run check
npm test
npm run test:terminal
npm run test:provider
npm run test:workflow -- --from-chat --parallel
npm run smoke
npm start
```

`npm test` covers saved state, file boundaries, Git isolation, approval enforcement, credential-like input rejection, and workflow failure recovery. `npm run test:terminal` verifies real PTY teardown, sibling isolation, restart persistence, and the terminal controls in both themes at 860px. `npm run smoke` checks Electron startup in a disposable profile. The provider and workflow tests use the signed-in Codex CLI and send synthetic fixture data. Add `--pending-check` after `--parallel` to leave the check approval for the desktop. The script prints a disposable profile path that can be passed to the packaged executable with `--user-data-dir`.

`npm run package:macos` makes a signed app, zip, and SHA-256 file under `app/release` using an available Developer ID Application or Apple Development identity. `npm run package:macos -- --ad-hoc` makes a labeled local development build. The release was signed with Apple Development for use on this Mac.

## Local behavior

Choose a local folder with **+** beside Projects. The header shows **Git not initialized** for plain folders and **Git has no commits** for repositories without a first commit. The app restores the active project, chat, and theme on launch. New chats begin without a branch. The Codex adapter uses the installed, signed-in CLI version 0.171.0. Chat prompts are sent to Codex, and replies and conversation IDs are saved locally.

Start a chat with a project or **No project**. Choose the project and mode in the composer before sending the first message. The Codex CLI starts when you send. With a project selected, **Ask** mode answers questions using scoped project files. In **Auto** mode, describe the change you want and review the orchestrator's plan in the chat. If the project has a Git commit, the first turn starts a session branch and worktree at the project’s current local commit. Use **Session worktree** before the first turn to explicitly include selected local edits. For other folders, approval applies scoped edits directly to the project, one writing task at a time. The app records the diff and checks the folder contents before editing and verification.

For concurrent Web and Backend work, the plan records separate files and a shared interface. Agents use targeted text patches for existing files and can read large files in chunks. They return full contents for new files or deliberate rewrites. The workstation stages approved edits in the shared worktree and commits the combined changes after independent review passes. Review the exact local test command and record browser evidence on the committed preview when those checks are available. After the required checks pass or are waived, the workstation pushes the session branch and opens a GitHub pull request. This uses GitHub CLI authentication and the base branch’s configured GitHub upstream, or the same branch on `origin`. The completion card links to the PR and offers a retry if publication fails. A missing check stays pending unless you explicitly waive it. Questions remain in the transcript after they are answered or closed.

The file tree refreshes every five seconds; an open text file refreshes every 1.5 seconds or when **Refresh** is pressed. Browsing is limited to 1,200 entries and six levels. File reads are limited to 512 KiB, stay inside the selected project, and omit `.git`, dependency/build folders, common credential files, and symlinks from the tree.

The **+** button in the main header opens a user-operated shell in the right rail. **Send to main pane** moves the same live process into the center. New terminals then open as tabs. **Main chat** returns to the conversation, and the terminal-count button reopens the pane. **End terminal** is available in both panes. Ending a terminal, exiting its shell, or closing the app stops the PTY and retains up to 256 KiB of output and the exit reason in the saved workspace. Only live terminals appear in the workspace, including after reopening. Terminal commands run with your user permissions.

In a project chat, agents can request shell commands, including `gh issue list`. Chewo shows the exact command and working directory. Select **Run command** to execute it with your terminal permissions and return the output to the agent. **Run shell automatically** in the chat header applies to new commands in that chat and still records their output. New chats ask before running commands. Chewo reconnects to the saved Codex thread when the connection drops.

## Data and backup

The app stores `workspace-state.json`, worktrees, provider working data, and Electron preferences under `~/Library/Application Support/agent-workstation` on macOS. The app writes the workspace state atomically with owner-only permissions. Saved terminal output is part of the workspace state.

To back up, quit Agent Workstation and copy or snapshot the whole data folder and each linked Git repository, including its Git metadata. To restore to the same Mac, quit the app, preserve a copy of the current data folder, and restore both the backup data folder and repositories at their original paths. Git worktree links reference those paths. Check `git worktree list` from each original project and reopen the app to confirm the session evidence is intact. Codex sign-in is managed by the CLI separately.

## Current scope

The local release uses Codex CLI 0.171.0. Claude remains unavailable because the signed-in CLI could not complete a turn. The integrated verification flow supports static HTML at the reviewed Git commit and a sandboxed JavaScript test using Node's built-in test runner. App-managed dependency installation, merge, deploy, and local models are outside this release. If a requested provider skill is unavailable, the role can report a manual fallback, as the Reviewer did in the release fixture.

## Window review

1. Add two disposable Git projects. Create two chats in one and a chat in the other; send messages, switch projects, adjust the right rail, switch theme, quit, and reopen. Confirm project, active chat, messages, rail width, and theme return.
2. Open a file, edit it outside the app, and confirm the main pane updates. Confirm folders form the correct hierarchy and the main header remains visible.
3. Start two terminals, type `pwd` in each, move one to the main pane, switch tabs, return to chat, and reopen the terminal pane. Confirm each process and output remains distinct.
4. End a right-rail terminal using the keyboard. In the main pane, type `exit` in the active terminal and confirm a live sibling is selected. End the last main-pane terminal and confirm Main chat returns. Quit with another terminal still running and confirm it does not reappear on restart.
5. Repeat the terminal controls in light and dark themes at the 860px minimum width. Check that keyboard focus is visible on **End terminal** and that the right-rail separator still responds to arrow keys.

The Phase 2 window review passed at normal and narrow widths. [Phase 2 report](../PHASE_2_REPORT.md)
