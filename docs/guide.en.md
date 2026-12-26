# QuestBoard

[简体中文](guide.md) · **English**　 |　 [Quick start](#quick-start) · [Updates](#updating-questboard) · [Add a project](#add-a-project) · [Agent setup](RUNNERS.md#english) · [Parallel development](PARALLEL.md) · [MIT](../LICENSE)

**A local board for game development, from the first brief to review.** Describe a ticket with reference images and acceptance criteria. Claim it yourself or choose an agent per ticket. Review screenshots, feedback and revisions together on the same card.

![Sample game tickets, progress and deliveries](board-en.png)

## Quick start

### Your first five minutes

1. **Install [Node.js 24 or later](https://nodejs.org/en/download)** with npm on PATH. The basic board runs without Git, a game engine or an agent.
2. **Open the board.** Get `QuestBoard-*.zip` from Releases or use **Code → Download ZIP**. Extract everything to a writable folder. On Windows, double-click `Start-QuestBoard.cmd`. The first launch downloads dependencies and opens your browser. Keep the terminal open.
3. **Add a project.** Explore the sample or click the project name → **New project**. Select an existing folder or enter a name, engine and genre to generate a setup ticket.
4. **Optionally dispatch a ticket.** Install and sign in to one CLI below, then restart the board. Link a trusted project in **Agent Center → Settings**. Open a ticket, choose a provider, review permissions and confirm dispatch. Enable scheduling after each restart.

| Provider | Startup discovery | If missing |
| --- | --- | --- |
| Codex | PATH or the CLI bundled with the Windows desktop app | Set `QUESTBOARD_CODEX_BIN` to the CLI path |
| [Claude Code](RUNNERS.md#dispatch-to-claude-code) | PATH and user install folders | Set `QUESTBOARD_CLAUDE_BIN` to the CLI path |
| [Google Antigravity](RUNNERS.md#接入-google-antigravity) | Automatically registers `agy` via ACP | Check `agy login --status` or configure `runners.json` |

The terminal reports executable discovery. Each provider manages sign-in, quota and tool permissions. Manual configuration takes priority. Dispatch can cost money and modify files. Use a trusted machine. Display names do not authenticate users.

<details>
<summary>Terminal startup and troubleshooting</summary>

Check that `node --version` and `npm --version` work in a new terminal. Run these commands in the extracted folder. Later launches only need `npm start`. If installation fails, check npm connectivity and write permissions.

```sh
npm ci --omit=dev
npm start
```

</details>

Open the address printed in the terminal. The default is [the local board](http://127.0.0.1:4317/). Press Ctrl+C in the terminal to stop the service. To run a second instance on the same computer, set up [preview mode](#preview-mode) first.

Select **EN** in the upper right to switch to English, or **中文** to switch back to Simplified Chinese. Your browser remembers the language for that site. The interface and built-in sample change languages. Your project names, tickets, comments and delivery records stay in their original language.

## Updating QuestBoard

**Users on v1.0.x or v1.1.0 need one manual upgrade.** You can go straight to a version with built-in updates (v1.2.0 or later). After that, Windows ZIP installations can update from the version number in the top right. Git checkouts, preview installations and other operating systems use manual upgrades.

### Manual upgrade

1. **Stop and back up.** Pause scheduling, wait for jobs, deliveries and chats to finish, and save unsent work. Press `Ctrl+C` in the launcher window to stop the service. Back up all of `data/`, including the database, attachments and settings. If you use `QUESTBOARD_DATA`, back up that directory instead. Preview installations always use `data-preview/`. Keep your environment variables and external configuration. Leave your game projects and neighboring `.qb-*` workspaces in place.
2. **Replace the application.** Rename the old installation folder to keep a backup. Download `QuestBoard-*.zip` from [GitHub Releases](https://github.com/YzQND/QuestBoard/releases/latest) and extract it to the original path. For example, if your launcher was `D:\QuestBoard\Start-QuestBoard.cmd`, it should still be there after the upgrade.
3. **Restore data before the first launch.** Copy the entire old `data/` folder or custom data directory back to its original location. Keep external data in place. For a preview installation, preserve the `.questboard-preview` marker and its separate `data-preview/` folder. Leave old program files and `node_modules/` behind.
4. **Start and verify.** On Windows, double-click the new `Start-QuestBoard.cmd`. Alternatively, run `npm ci --omit=dev` followed by `npm start` in the new folder. QuestBoard updates the database schema on startup. Use your usual browser and address to check projects, tickets, attachments and execution settings before enabling scheduling. If you see only the sample project, stop the service and check your data path.

**Git users** should complete step 1, skip steps 2–4 and run the following commands on a clean `main` branch. Save the commit ID printed by the first command. If the pull fails, resolve local differences before continuing.

```sh
git rev-parse HEAD
git pull --ff-only
npm ci --omit=dev
npm start
```

**Manual rollback.** Stop the service and set aside any data created since the upgrade. Return the old installation to its original path. For a clean Git checkout, use `git switch --detach <previous-commit>` and reinstall dependencies. Replace the data directory with its pre-upgrade backup before restarting. The board will show records as of that backup.

### One-click updates

Click the version number in the top right and choose **Check for updates** to see the latest stable GitHub release and its notes. **Automatically check for updates** is on by default except in preview mode. Installation always requires confirmation. Pause scheduling, save unsent work and wait for jobs, deliveries and chats to finish. Choose **Update now → Update and restart** and keep the launcher window open.

QuestBoard downloads the ZIP, verifies its SHA-256 checksum and installs dependencies in a temporary folder. It then stops the service and backs up the application (`program/`) and data (`data/`) under `.questboard-backups/<backup-id>/` in the installation folder. It replaces the program files and restarts. If the new version fails its startup check, the updater automatically restores the old application and data. Scheduling is paused after restart. Check your version and projects before enabling it. If automatic rollback is interrupted, stop the service, check the launcher window for the backup location and restore the old files from `program/` and the board data from `data/`. Backups include local settings. Keep them private and remove older backups once you have verified the new version.

## Add a project

Open the project menu in the upper left and select **New project**. If you already have game files, choose **Existing project**. If you are starting with an idea, choose **New game** to prepare a setup ticket.

![New game form with inputs for the project, engine, genre, gameplay and folder](project-en.png)

### New game

Only the first three fields are required. Pick an engine and genre from the suggestions or enter your own.

| Field | Required | Example or guidance |
| --- | --- | --- |
| Project name | Yes | Windswept Isles |
| Game engine | Yes | Godot 4 |
| Genre | Yes | Platformer |
| Core gameplay | No | Glide between islands and collect parts to repair an airship. |
| Empty project folder | No | Choose an existing, empty folder for the game. |

Select **Create setup ticket**. QuestBoard creates a trackable **P0 setup ticket** in the current language and shows a prompt you can copy. This step does not start a model or write to the game folder.

- **Use your own agent.** Select **Copy setup prompt** and give the prompt to an agent with access to the local board. If you left the folder blank, open the agent in an empty folder first. You can copy the prompt again from the ticket.
- **Dispatch from the board.** Select **Open ticket → Dispatch**. If you skipped the folder, first link an empty folder in **Agent Center → Settings**. Check the provider and permissions, then follow the [scheduling steps](#agent-center).

The ticket asks the agent to create a project in the chosen engine, an entry scene and a playable loop. It also asks for a game design document in `docs/design.md`, role-specific standards in `docs/standards/`, an `AGENTS.md` guide and instructions for running the game. The agent should test startup, interaction and restart, then report observed results or blockers on the ticket. Review the delivery and request changes as you would on any other ticket.

### Existing project or blank board

- **Existing project.** Choose the root folder of your game and select **Link project**. The board uses the folder name by default. Enter a different board name if that name is taken. QuestBoard links the local folder and recognizes existing standards in `docs/standards/`. Linking creates no setup ticket, starts no agent and leaves your files in place without uploading or editing them.
- **Blank board only.** Under **New game**, enter just the project name and select **Blank board only**. You can add tickets and link the game folder later.

**Browse** opens a folder dialog on the computer running QuestBoard. Windows and macOS use system tools. Linux requires Zenity. You can also paste an absolute local path. Keep the game folder and QuestBoard in separate directory trees.

## Discuss ideas

Select a project and open **Discuss ideas**. Sign in to the chosen CLI locally before sending a message. Pick a provider, model and supported reasoning level. Messages use that provider’s quota. Start a new chat to switch providers. Search, rename, archive and delete chats by project. Deleting the local chat removes its attachments and links from tickets. Published tickets remain. The provider manages its own session history.

**Pure mode** next to `#` starts off. In Pure mode, QuestBoard sends your message and the materials you select. It skips role instructions, the producer guide, project rules and pinned references. Both modes include board tools so you can look up tickets, draft and revise them, and publish when you’re ready. The provider’s project rules, tool permissions and session history still apply. Switching modes starts a fresh chat and keeps your previous chat and unsent input. The browser remembers your choice per project.

QuestBoard may start a new provider session when upgrading an older chat or when Antigravity switches between the main project and a temporary folder. Regular mode includes recent discussion. Pure mode does not replay previous messages.

**Agents can edit files in both modes.** Check access below the message box. QuestBoard checks write access for Codex, Claude Code and Antigravity at the start of each turn. Chats use the linked project's network setting. Agents can read and search the project with native tools.

- When the main project is idle, one chat can edit it with native tools for the turn. Other chats can still discuss and publish tickets. Conflicting writes and new task branches wait until the turn ends.
- While a task branch is active or a write conflict exists, agents save edits through the board's file tools. These check file ownership and version on each save. From the first branch starting until the last merges or is withdrawn, agents can write only under `docs/` at the project root. A new ticket waiting in the queue does not trigger this restriction.
- Chat edits belong to the producer. QuestBoard does not commit or push them automatically. With isolated workspaces enabled, review and commit selected files under **Project & versions → Local changes**.
- Without a linked folder, network access is on by default. Each chat gets a separate `chat-workspaces/<chat-id>` folder in the data directory. Documents there survive chat deletion.

1. **Explore an idea.** Ask for two approaches to a feature. Regular chats provide paths to the producer guide, project instructions and pinned files for the agent to read on demand. Use **Context** to preview documents or pin project-relative paths.
2. **Add references.** Use `@` for a project file or folder path and `#` for a ticket. Regular chats send ticket IDs and titles so the agent can look up details. Pure mode includes details for tickets you explicitly select. Each message can include up to six PNG, JPEG or WebP images sent directly to the provider. Other uploads are copied to `chat-attachments/<chat-id>` in the data directory. Agents read these files by path. Supported formats depend on the provider. Each attachment is limited to 8 MiB and the model may impose additional limits. Share only material the provider may process.
3. **Review a draft.** Try “Check for overlap and split the second design into two drafts with suggested prerequisites.” Request revisions or edit the card to adjust priority, acceptance criteria and images. You can publish the latest batch.
4. **Publish.** Choose **Publish to board** or say “Publish this draft.” You can request direct publication in the first message. Check for a card with a real ticket number. Regenerating a reply can only draft tickets.
5. **Dispatch manually.** Select **Dispatch** and choose the execution provider, model and resources independently. Select any suggested prerequisites you want in a compatible isolated workspace. Use **View design chat** in ticket details to return to the conversation. You can still use **New ticket** or N on the board.

Chat remains available while scheduling is paused and uses no worker slot. The board's file tools save UTF-8 text up to 512 KiB. Read a changed file again before editing it. Stopping a reply leaves saved files and published tickets intact.

Ordinary UI tests use an offline driver. Run `node src/chat-ui-check.mjs --live` for Codex or append `--antigravity` for Antigravity. Live tests use provider quota, a temporary project and an in-memory board. They check file references, images, document edits, drafts and publication, then stop after manual queueing.

## Try your first ticket

- On first launch, QuestBoard seeds **Isles Above the Clouds (Sample)** with its own queue. The sample claims expire after 60 minutes without renewal. To start with an empty board, set `QUESTBOARD_NO_SAMPLE=1` before first starting an empty database.
- Switch projects in the upper left. Select your avatar in the upper right to set this browser’s display name. Press `N` to add a ticket, describe how to verify it, and paste, drop or select reference images. Press `/` to search.
- To remove a ticket created by mistake, select **Delete** at the bottom of its details and confirm the ID and title. Only open, undispatched tickets can be edited or deleted. Deleted tickets, attachments and job history disappear from the board and Agent Center. The database retains the records and never reuses their IDs.
- On an open ticket, select **Copy for agent** to assign that specific task. To let agents pick from a queue, use **Connect agent** and copy instructions for a category. Give prompts only to agents authorized to work on the project. To work on a ticket yourself, select **Claim** and keep using the same browser, site and display name.
- Select **Request changes** or **Reopen** to explain what needs work and attach references for this round. On the open ticket, **Edit revision notes** lets you refine the notes and add images for the current round. **Edit** lets you update the original brief and its references. The activity history keeps each round’s feedback and delivery separate.
- Select an image under **Delivery** to view or download the original. Attach up to six PNG, JPEG or WebP images per submission, each up to 8 MiB and 36 megapixels. In the CLI, repeat `--image` on `agent.mjs submit` to attach screenshots or on `agent.mjs reopen` to add revision references.
- Manual claims expire after 60 minutes without renewal. The token expires immediately. For a linked project, verify that the claimant and external processes have stopped writing, then release the claim under **Control center → Manual claims**. Tickets without a project folder return to the queue automatically.
- Both `agent.mjs accept` and `agent.mjs reopen` require `--revision`. Use the revision returned by `agent.mjs get` when you reviewed the delivery. If the ticket has changed, review it again before deciding.

## Parallel development and review

**Try the offline demo first.** With Git and the project dependencies installed, run `npm run demo` in the project root or double-click `scripts/Start-Parallel-Demo.cmd` on Windows. A temporary repository and an in-memory board on a random port demonstrate two tickets editing the same line of code, automatic integration, conflict resolution and review. The demo uses a simulated agent and requires no running game engine.

Projects share one working directory by default. To let agents edit the same source concurrently, enable **Isolated workspaces** for the project in **Settings**. Each ticket gets its own Git worktree. Open **Project & versions** for deliveries, local changes and project files. Read the [worktree requirements and recovery guide](PARALLEL.md) (in Chinese) before using this on a real project.

Transient Git timeouts, index locks and sharing violations trigger up to three automatic retries after 5, 15 and 45 seconds. The scheduler releases the verification slot during backoff and never deletes locks. If the target branch advances, QuestBoard rebuilds and verifies the frozen delivery against the new commit. While scheduling is enabled, it checks for external commits every 30 seconds on eligible candidates blocked by legacy status errors, persistent locks or local edits. Branch switches, rewritten history, binary conflicts, uncommitted edits and persistent errors require review. Manual verification remains manual.

1. **Merge the changes.** With scheduling enabled, QuestBoard combines changes from isolated workspaces, checks out the candidate in a verification workspace, runs the configured checks and merges passing changes into the local target branch, usually `main`. Nothing is pushed. Without a validator, pre-merge checks cover only Git revisions and the working directory. A manual validator still requires a human decision. Unstaged drafts in `docs/` stay local when they do not overlap the delivery. Check **Project & versions** for conflicts, failed checks, files in use or other changes in the target project.
   - For Unreal Engine (UE), you can configure a local post-merge build in `data/builders.json`. Each entry in the JSON array specifies an absolute `project` folder, an absolute trusted `program` and a fixed string array `args`. The optional `timeoutSeconds` defaults to 1800. The build script must wait for its child processes to finish. Restart the instance after setup. Only enable builds for trusted projects. Without an automatic build, rebuild the main project yourself after code changes before reviewing the result.
   - If a configured main build fails for a newly dispatched isolated job, QuestBoard preserves the merge and holds its agent slot. Check the build log, resolve any local issues and choose **Project & versions → Integration → Retry main build**. QuestBoard checks that the latest target revision includes the merge, then builds that revision without repeating the merge. To fix code, select **Request changes** on the original ticket and dispatch the revision. It uses the same slot.
2. **Review the result.** Merged tickets stay **In review**. Check the actual result, then select **Accept** on the card or in the ticket. Acceptance requires no written explanation. If you request changes, the agent continues from the latest target revision with previously merged work intact.
3. **Automatic cleanup of build caches and debug symbols.** After acceptance, when the scheduler is enabled and the project is idle, QuestBoard removes eligible UE caches and Git-ignored symbols only from that round’s isolated workspace. It checks `UnrealEditor-<module>.pdb` directly under `Binaries/Win64` in the project and source plugins against Git-tracked module build files. It also checks `Intermediate/Build/BuildRules/<project>ModuleRules.pdb` against the tracked project name. Both require a matching DLL. If you may need to debug this build later, back up its symbols and matching DLLs outside the workspace before accepting. Cleanup keeps DLLs, the workspace, branch, game files and review images. Find cleanup results under **Project & versions → Integration**, in the task workspace and job timeline. Temporary locks or timeouts trigger up to three retries when the project is idle. Read-only files and files with insufficient permissions stay in place. The job timeline records the cause.

## Role-specific standards

Built-in categories include Programming, Narrative Design, Level Design, Animation, Environment Art, Technical Art, UI, World Building, VFX, Audio, QA and Other. Type a custom category if needed. Older tickets keep their categories until you edit them.

1. Place one Markdown file per role directly in the game’s `docs/standards/` folder. For example, `Environment Art.md` can reference local images relative to the document. QuestBoard first matches the category name, then tries the built-in role’s name in the other language. It also recognizes names such as `场景美术.md` and `场景美术制作标准.md`. Custom role names match filenames case-insensitively. Keep only one file per role. Only nonempty regular files at the top level are recognized.
2. Link the game folder in **Agent Center → Settings**. You can change the standards folder relative to the project root and preview the detected documents. Dispatch works even if the folder does not yet exist.
3. In **Dispatch**, select the current role’s document or expand **Other standards** to select additional or alternative roles. Nothing is selected by default. Switching tickets resets the selection. **Copy for agent** and **Connect agent** have independent selections.
4. The prompt lists the selected project-relative paths and asks the agent to read each document and inspect its reference images. Project maintainers keep the files in the game repository. Manually copied prompts use the files available when the agent runs.

Dispatched jobs retain the selection. Hover over a document name to see the path, modification time and file size. QuestBoard rechecks the Markdown files before starting queued work or resuming after a phase change. If a document has changed, review it and dispatch again. Update the Markdown when images change because the images are not tracked separately. If a running job pauses for this reason, check its workspace before handing it off and dispatching it again.

## Game engines and agent providers

**Choose an engine per project and an agent per ticket.** In a Godot project, for example, dispatch camera code to Codex and route a scene art ticket to an external art client over MCP. Each ticket keeps its assignment, deliveries and revision history. Existing tickets start with no provider restriction.

- Check the engine in **Agent Center → Settings**. Automatic detection reads root-level markers when linking a folder or saving settings again. Supported profiles include Unreal Engine, Unity and Godot. For other engines, use the generic profile or keep the name entered at project creation. The agent sets up the project, runs the editor, builds and tests the game. QuestBoard records the engine, coordinates access and can run a configured project validator.
- Select **Agent provider** when creating or editing an open ticket. Choose Codex, Claude Code or a configured ACP agent and confirm a dispatch, or choose an external MCP client and use **Copy for agent**. Edit an open, unreserved ticket to change providers. Explicit manual claims by ID remain available. The CLI `claim-next` command skips tickets with a provider assignment.
- Codex and [Claude Code](RUNNERS.md#dispatch-to-claude-code) are built in. Claude Code uses your signed-in CLI and may consume usage or incur charges. Changing providers starts a fresh session with the ticket history and feedback.
- Claude Code and [ACP agents](RUNNERS.md#add-an-acp-agent) use their own tools to edit files, run commands and verify changes. Neither requires the Codex CLI. QuestBoard supplies ticket data and grants over MCP. Review [native tools and permissions](RUNNERS.md#native-tools-and-permissions) before dispatch and use trusted agents and projects only.
- Connect external clients using the [local MCP server](MCP.md#english). Configure the client to run `node mcp.mjs --project 1 --actor Artist --ticket 42` from the QuestBoard folder, replacing the example identity and IDs. Name individual clients in `agents.json` in the data directory. MCP clients manage their own models, processes and file permissions. They submit text results via manual claims, which reserve the whole linked project and its editor slot. Use Agent Center for tickets with a pending isolated workspace.

## Agent Center

1. Select your project and open **Agent Center → Settings**. Set the absolute path of a trusted game project, choose the engine and scheduling mode, and optionally save model and reasoning preferences. Finish or cancel queued and active jobs before changing settings.
2. Choose **Dispatch** from a ticket or Agent Center. **Manual** mode allows one-off dispatches. **Hybrid** mode also lets you authorize individual tickets for the automatic queue. Each authorization applies only to the current revision. Creating, reopening or failing a ticket does not start a job. A new comment while a job is queued invalidates the authorization and requires another review.
3. **Request resources per phase** is the default for Codex and Claude Code. The agent starts with read-only analysis, requests the relative paths it needs and requests the editor slot before compiling, using the editor or testing in the game. Explicit phase requests to write `.uasset` or `.umap` files include the UE slot automatically. For whole-job reservations, enter one project-relative path per line or leave the list empty to reserve the entire project. ACP supports whole-job reservations only.
4. Review dispatched jobs across projects, then select **Start scheduler**. The scheduler starts paused each time the service starts. Starting and pausing apply to all projects. Pausing lets work already in progress continue. One-off jobs go first. The remaining queue runs from P0 to P3 in submission order within each priority, skipping jobs with conflicting resource requirements.
5. Follow public messages, tool status and results in the timeline. Use **Send instructions** when available. **Stop job** retains reservations. Add context and resume if the provider supports it. For a manual takeover, confirm the external process has stopped, then select **Hand off**. This pauses scheduling globally and returns the ticket to the queue. Claim it manually before restarting the scheduler.
6. When dispatching after **Request changes** or **Reopen**, choose **Resume session** (the default when available) or **New session**. Resuming requires a recoverable session from the most recent delivery, with the same provider and project folder. If resuming fails, QuestBoard shows the reason and waits for your decision.

Each revision gets its own job record. Resuming keeps the earlier conversation, but the agent must reread the latest feedback and permissions. Model and effort preferences apply only to a matching provider. Otherwise, the selected provider supplies defaults. You can override both for this dispatch. Choose standards and resource scopes again for each round.

### Models and reasoning effort

- The current provider supplies the choices. Select **Provider default** to use its settings. Each model lists the effort levels it supports. Providers that do not offer a choice use their own defaults.
- Override the project defaults for a single dispatch. If the new model does not support the previous effort level, the dialog explains the change and selects the new model’s default. You can choose a different level before confirming.
- QuestBoard saves the selection at queue time and keeps it through phase changes and resumptions of the same job. Global Codex settings stay unchanged. For manually copied prompts, the receiving client controls the model and reasoning effort.

### Resource reservations and interruptions

Open **Agent Center → Settings → Concurrency limits** to set capacity across all projects on this board. The defaults are **3 agent slots** (1–32) and **2 UE slots** (1–16). Select **Save limits** to apply them independently of project settings, even during a job. Lower limits apply to new allocations. Jobs already running continue, so usage at the top of Agent Center can temporarily exceed a new limit.

**Newly dispatched isolated jobs** use no agent slot until they first start. Each holds one slot across phases through merge and any required automatic main build. Regular jobs with no file changes release the slot on submission. Manual acceptance uses no slot. Pre-merge revisions and linked merge tickets share the same slot. Agent Center lists these reservations and their current stages. Select a ticket in the current project to open its job or delivery. Shared workspaces, manual claims and jobs dispatched before the upgrade, including queued jobs, keep their original rules.

Isolated workspaces allow concurrent edits to the same text in separate folders. Modified binary assets remain locked until merge or withdrawal. Manual reservations and editor slots still apply.

Select **Prerequisites** when dispatching a new isolated ticket that needs earlier changes. Dispatch each prerequisite separately. The dependent job waits without a slot or checkout until every prerequisite merges and passes required builds or delivers without changes. QuestBoard checks the prerequisite commits at checkout, integration planning, verification and merge. After an undo and redo, the target branch must include the redo commit. A failed main build pauses fresh starts for that project until a successful retry or repair.

When you dispatch a reopened ticket, review the preselected prerequisites from its last regular delivery. You can change or clear them. For a merge repair, select the original ticket as the prerequisite. If a prerequisite reopens, frozen deliveries wait and rebuild their candidates when it becomes valid again. An upstream job may use idle execution capacity even when all slots are reserved. The running limit still applies. If both jobs need the same locked asset, narrow the request or withdraw the affected delivery in Agent Center.

A review with no file changes is tied to the versions in its checkout. If a prerequisite changes or the reviewed delivery is undone, verify again before submitting or accepting. Select the original ticket as a prerequisite. Its status accounts for undo and redo operations. If a returned branch lacks a new prerequisite commit, withdraw the previous delivery in **Project & versions** and dispatch again from the current target. The old branch is kept.

Agent Center shows reserved slots, active executions, dependencies, asset owners and editor, build and verification usage. When an asset wait cycle forms, the latest dynamic request is withdrawn. Its session gets one read-only turn to replan. A repeated cycle pauses the job. Withdrawal preserves edits and their locks. A linked repair can use assets locked by its frozen parent within the repair's approved scope.

If Agent Center cannot confirm that a writable chat or main build has exited, check the original process and its children on this computer. Once they have all stopped, select **Review write lock** and confirm release. Restarting the service or enabling scheduling preserves this lock. Retry a failed build separately after release.

In isolated workspaces, request known binary files by path. If a tool generates or edits additional assets in an authorized directory, QuestBoard checks them before a phase change, resume or delivery. It acquires the missing locks together and continues if the target branch is unchanged, the affected assets still match the task baseline, and no local edits or other tickets overlap them. Unrelated commits can proceed. If a check fails, the workspace stays intact and the job log explains why.

When you enable dispatch after an upgrade, QuestBoard checks jobs previously held for missing individual file locks once. A successful check resumes the original session. Other paused jobs still require manual resumption.

**Workspace sync.** For regular isolated jobs requesting resources per phase, QuestBoard attempts to sync when target changes affect the files needed for a phase. It backs up recorded local changes and attempts a three-way merge for text edited on both sides. Conflicts, edits to the same binary file, unrecorded changes in the workspace or blocking changes in the main project leave the session and its edits intact. Only unused asset reservations from that attempt are released.

Check the job timeline and close tools using the workspace. Select the job **On hold** and choose [**Sync safely and resume**](PARALLEL.md#安全同步并恢复) (details in Chinese) when available. You can add instructions before confirming. Once checks pass and resources are available, the original session resumes and uses model credits as usual. Review the merged changes and run the relevant tests again.

If edits overlap on the same lines, review the files and choose **Resolve conflicts and resume**. QuestBoard backs up the edits and lets the original session resolve only the listed text files in its workspace. Conflicts detected during integration after delivery still generate separate repair tickets.

- Only recognized Unreal Engine jobs in isolated worktrees with independent resources can use UE slots in parallel. Shared workspaces, unidentified engines, whole-project reservations, manual claims, verification and merging still require exclusive access. Unity, Godot and generic profiles reserve one editor slot per project. Overlapping project paths or shared writable folders still conflict, with [limited exceptions for UnrealBuildTool caches](PARALLEL.md#日常操作) (in Chinese).
- Agent Center shows each assigned UE MCP port in the queue and job details. Verify the workspace and editor process. Use the current `grant.mcpPort` and `grant.mcpUrl` with the token from that workspace. Never fall back to port `3000`. Isolated UE jobs share one build slot. Call `questboard_build_slot({"action":"acquire"})` and start the build only when `acquired` is true. Retry later if it is false. Call `questboard_build_slot({"action":"release"})` once the build and its child processes exit.
- Older Codex threads that cannot register new tools receive `grant.buildSlot = "reserved"` and keep exclusive access during that UE phase. Regular boards use ports 3001–3099 and preview boards use 3101–3199. The UE plugin must honor `MCP_NATIVE_PORT`. ProjectPT agents can use `grant.uePython` to launch legacy Python clients at the assigned address.
- Dynamic jobs reserve resources for one phase at a time and can release the editor before continuing development or finishing up. Manually assigned resources stay reserved for the entire job. Manual claims on linked projects reserve the entire project and its editor slot. QuestBoard cannot enforce these reservations on unlinked projects, other editors or external processes.
- With managed Git commits, a shared checkout keeps unfinished files reserved through phase changes and resource waits. Without managed commits, overlapping paths explicitly requested in consecutive phases stay reserved until the next grant.
- At a normal phase boundary, QuestBoard closes the execution connection, releases phase resources and grants the next set in request order. Waiting makes no model calls. Newly dispatched isolated jobs keep their agent slot. Once conflicts clear, the agent resumes the same session and reads the new grant. A job **On hold** after a stop or interruption keeps its reservation and existing locks. Check the workspace before resuming or confirm all external processes have stopped before handing off.
- Each phase change can consume additional usage. Repeated requests for the same resources or more than 12 consecutive phase changes put the job on hold.
- Agent Center handles claims, renewals and results. Each turn can run for up to two hours. Service crashes, interruptions or invalid delivery reports can leave resources reserved until someone checks that the old process has stopped. People review completed work. Reserve the entire project for broad refactors, repository-wide Git operations or uncertain asset dependencies.
- Manual and automatic dispatch share the [prompt builder](../public/prompt.js). Regular prompts include the guide location, project, role, ticket ID or queue scope, optional standards and delivery goal. See the [agent guide](../QuestBoardForAgent.md) (in Chinese) for Git workspace rules. Each turn, a dispatched agent reads the ticket and permissions. Current revision images are listed in `reopenImages` independently of activity pagination. The agent retrieves images by ID. Keep credentials out of tickets, instructions and model names.
- For automatic deliveries, the optional `images` array in a `review` response contains workspace-relative image paths. QuestBoard validates the whole set before committing to Git and stores the originals in the database with that delivery. Images remain available after the workspace is removed. Put review screenshots in an authorized folder ignored by Git. Keep `files` limited to project changes. If an image is invalid, QuestBoard preserves the workspace and reports the image number. Check the problem, then use **Resume** to correct the list. Text paths in old deliveries are not imported as attachments.

### Project permissions

Configure command network access, Git commits and cache folders for each project in **Settings**. New settings enable networking and automatic commits by default. Existing projects keep their permissions on upgrade. Link only trusted local projects. Network access allows commands to reach internal and external services. Keep private data out of outgoing requests.

- Each turn’s `grant` specifies network permission, write scope and editor access. Path locks and editor slots coordinate concurrent jobs. Claude Code and ACP can use native tools autonomously. Actual access depends on the provider and system account. Configure the platform and operating system for enforced isolation.
- Read-only phases forbid writes. Write phases may use the system temporary directory. Jobs receive extra cache folder grants only with write access and the editor slot. Actual access depends on the provider. Specify existing, dedicated cache folders, one absolute path per line.
- Automatic Git commits apply to dispatched jobs with a regular Git repository at the project root. After the runner exits and before releasing the write lock, QuestBoard commits the agent’s explicit list of files to the current local branch and records the commit ID on the ticket. It does not switch branches or push. Handle version control yourself for manual claims.
- QuestBoard uses a separate Git index and checks preexisting changes, staged files and branch history. An out-of-scope change, conflict or incomplete file list puts the job on hold. Disable automatic commits and commit manually for repositories that depend on external filters, shared worktrees, required signatures or mandatory commit hooks. QuestBoard does not run project-defined Git hooks.
- Each file is checked for conflicts from the first revision at which write access was granted. A folder grant covers its descendants. New grants do not invalidate earlier legitimate commits, and requesting the same scope again does not bypass earlier checks. Older jobs without a scope history still use the original baseline.
- After a restart, completed phases waiting for resources keep their requests and order. They continue when scheduling resumes. Interrupted jobs keep their reservations until reviewed.

### Using Codex

QuestBoard names a new dispatch session with the ticket number and title. When the game folder uniquely matches a single-folder Codex project, QuestBoard uses the experimental project interface in App Server to link it. If the match is ambiguous or the interface is unavailable, use **Open session**. Desktop sidebar updates may take time. Resuming preserves the original session title and project.

The Codex provider uses the official [App Server](https://developers.openai.com/codex/app-server/) and your local ChatGPT sign-in. Set `QUESTBOARD_CODEX_BIN` to a trusted CLI executable or let QuestBoard look on PATH. On Windows it also checks the installed desktop package. Each phase uses the sandbox permissions granted for that phase, without automatic privilege escalation. View sessions through desktop links and use Agent Center to steer running jobs.

Dispatch starts only after the provider confirms that included subscription usage is available. Sign-in, quota, service or policy failures during execution pause that provider. Other providers continue within shared resource limits. If all managed providers are paused, the scheduler pauses too. Check the issue before restarting scheduling to clear provider pauses. Failed jobs still require individual attention. Shared failures such as an unconfirmed shutdown or a database error can pause all scheduling. QuestBoard does not rotate accounts, bypass limits, retry failed jobs automatically or fall back to API keys. Local concurrency limits do not guarantee provider capacity. Do not share accounts, expose a public service or use a local login to host a service. Observe the [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/) and the limits on your account.

## Connect an agent manually

Give the copied prompt to an agent working in the target game folder. The prompt points to [QuestBoardForAgent.md](../QuestBoardForAgent.md) in the current installation. This Chinese-language guide covers claiming a specific ticket or choosing one by category, renewals, delivery, CLI examples and the HTTP API. Confirm that the agent can read the guide and reach the correct local service.

## Isolated scheduling lab

Run `npm run lab` from the repository root for an offline check. The lab uses an in-memory database, temporary folders and three simulated tickets, independently of the web service. Follow public events in the terminal or open `test-results/agent-lab-simulated.html` in a browser for the timeline. The lab simulates exclusive editor access without launching the engine.

**Live mode consumes account usage.** Running `npm run lab -- --provider codex --live` invokes local Codex using your signed-in ChatGPT account. Sign in first. The lab stops if it cannot confirm included usage. Set `QUESTBOARD_CODEX_BIN` to choose an executable or use the one on PATH. Add `--model MODEL` to override the local model. Two sessions are temporary. A third tests reconnection and is archived on a best-effort basis. Results go to `test-results/agent-lab-codex.html`.

### Add a provider

For ACP clients, [configure a local agent](RUNNERS.md#add-an-acp-agent). For a custom protocol, load a trusted module at startup. See the [adapter guide](ADAPTERS.md#english) and [offline example](../examples/adapter.mjs). Run `node examples/adapter.mjs` without a model or account.

## Data and settings

Use QuestBoard only with trusted local processes. Any local client can view projects, comment on tickets and accept work. Do not expose the service to the public internet. Before connecting an external model, confirm that your project permits sharing the relevant tickets, images and source code with that provider.

In regular mode, the database and attachments live in `data/` under the installation root. Stop the service before backing up the entire data folder. If you choose a custom data location, use a separate directory outside the repository. Keep databases, validator settings, credentials and real project screenshots out of version control.

| Variable | Purpose | Default |
| --- | --- | --- |
| `QUESTBOARD_DATA` | Data directory in regular mode | `data/` under the installation root |
| `QUESTBOARD_PORT` | Service port in regular mode | `4317` |
| `QUESTBOARD_URL` | Override the CLI service address in regular mode | Localhost on `QUESTBOARD_PORT` |
| `QUESTBOARD_NO_SAMPLE` | Set to `1` to skip the sample in an empty database | Load the sample |
| `QUESTBOARD_CLAUDE_BIN` | Absolute path to the official Claude Code executable | Auto-discover |
| `QUESTBOARD_ADAPTERS` | Absolute path to a trusted local `.mjs` adapter module | No third-party module |
| `QUESTBOARD_NEXT_PORT` | Independent preview port | `4327` |

### Preview mode

To try a second instance, make an independent copy of QuestBoard. Before launching it, create an empty file named `.questboard-preview` in the **root of the copy**. Git ignores this local marker, so a fresh clone starts in regular mode.

Run `npm start` in the copy or double-click `Start-QuestBoard.cmd`. The preview uses its own `data-preview/` folder and defaults to [the preview board](http://127.0.0.1:4327/). Both the service and the CLI in that installation ignore regular address, port and data settings. To change ports, set the same `QUESTBOARD_NEXT_PORT` in both environments. Choose an unused port other than `4317`.

Instances cannot coordinate resource locks. Give each its own game projects, database, UE instances and writable caches. To return to regular mode, stop the preview service and remove the marker file.

## Development and tests

Set both package versions with `npm version <version> --no-git-tag-version`. Run `npm run release` in a Windows Git checkout. Attach `QuestBoard-v<version>.zip` and `QuestBoard-v<version>.zip.sha256` from `dist/<timestamp>/` to the matching stable `v<version>` release. The updater uses both filenames exactly as generated. Packaging includes untracked, non-ignored files in the project source directories. Review `git status` and the archive, then test startup in a clean directory before publishing. Keep source in the repository and attach the ZIP and checksum to a GitHub Release.

Use an independent development copy to install all dependencies and run the test suite. Integration tests require Git. Browser tests use an installed copy of Microsoft Edge by default. Set `QB_BROWSER=chrome` to use Chrome.

```sh
npm ci
npm test
npm run test:ui
```

On Windows, run `npm run test:update` to test upgrades and rollback after a failure using a temporary installation and test packages. No GitHub release is needed.

Tests use isolated databases and save screenshots to `test-results/`. The generated sample art includes four WebP images and the [original prompt](../sample/PROMPT.txt) in `sample/`. The sample project icon is `public/island.webp`.

## License

QuestBoard is available under the [MIT license](../LICENSE).
