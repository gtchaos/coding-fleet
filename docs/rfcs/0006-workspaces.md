# RFC 0006 — Projects, workspaces and agent sessions

**Draft** · The proposed decision covers §§1–7 and P0–P4 in §9. Section 8 is informational. The continuity choices in §§5 and 7 are proposals for owner acceptance.

[RFC index](README.md) · [Terms](../glossary.md#proposed-terms-in-rfc-0006) · [Fleet Mobile proposal](https://github.com/gtchaos/coding-fleet/pull/344)

## 1. Start with the user

Run `fleet` in a folder and ask a question. Save the conversation there without setting up a Project. Return later from recent conversations. To work with a recurring teammate, open its Home directly. Both paths keep the blank composer one action away.

Suppose a change to checkout touches Storefront's Web and API repositories. Select **Storefront → New workspace**, include both repositories and name it **Checkout**. Review the proposed bases and the shared Notes folder before creating anything.

```text
Storefront                 This Host
  Main                     Primary checkout
  Checkout                 Last used · 1 decision · 2 shells
    Web       main         ~/work/checkout/web      Primary
    API       develop      ~/work/checkout/api
    Notes                  ~/shop/notes             Shared edits
```

Here `main` and `develop` are starting bases. Each repository gets its own worktree. Open a shell in each checkout, ask a question in Web and start a Run across both. Switch back to Main while it runs. On returning to Checkout, find the same draft, decision and terminals. Start the joint Run locally. A phone paired only to Web with terminal access can reconnect to the Web shell. Fleet hides the API terminal and joint Run from that Device, including in Activity. This limits Fleet API visibility. A terminal already gives full Host account access. Fleet Mobile would need a separately approved grant covering every selected root, with revocation and stream checks for each, before it could show or control a joint workspace Run.

This draft builds on [Conversations and Runs](0002-conversations.md#five-lifetimes-in-fleet) and [Fleet Server](0004-fleet-server.md). It changes no running installation.

## 2. Model

| Concept | Identity and responsibility |
| --- | --- |
| Project | Optional collection of sources and defaults for future workspaces. An empty Project is valid. |
| Project source | A Git repository or plain folder on a Host. A source belongs to at most one Project and can appear in several workspaces. |
| Workspace | Stable place to work on one Host. Owns the grouping of conversations, Runs and terminals. It may be independent of a Project. |
| Workspace root | An active root identifies one verified directory for one source. An active workspace has one primary root and may have additional Git roots. Imported roots can await local verification. Retired roots retain local history only. |
| Shared folder | A link to an existing folder root. Edits are visible in every linked workspace. |
| Bot | Recurring teammate with a stable profile identity, optional Project preference and separate workspace access. |
| Agent and Session | A configured native tool and route can serve many sessions. Each session keeps its exclusive writer keyed by tool, native storage scope and session ID across the profile. |

**Project settings describe what is available. Workspace creation records what was selected.** A Run pins the participating subset and its origin before execution. A repository added tomorrow appears in the next creation preview. Existing workspaces, sessions and schedules keep their original targets.

```text
Storefront
  Repositories and folders    Web, API, Notes
  Main                        Web main checkout
  Checkout                    Web worktree + API worktree + shared Notes
  API investigation           API worktree only

No project
  Personal notes              One plain folder
```

A single directory still works on its own. All owned checkouts in a workspace belong to the same Host. Every resource records an exact execution target. A Project label, workspace selection or Bot preference conveys no rights.

Orca separates [Project and Host setup](https://github.com/stablyai/orca/blob/143a9b28/src/shared/project/project-types.ts#L30-L116), [repositories and folders](https://github.com/stablyai/orca/blob/143a9b28/src/shared/project/project-config-types.ts#L5-L26) and [checkout identity](https://github.com/stablyai/orca/blob/143a9b28/src/shared/worktree/identity.ts#L3-L32). Fleet adopts that distinction within a Host profile. Keep Host catalogs independent. Cross-Host project sync, portable Agent defaults and project-wide secrets are outside this proposal.

## 3. Enter and organize

### Discovery

1. Canonicalize the selected directory. Inside Git use the checkout root, its per-worktree Git directory and the Git common directory. Outside Git use the opened folder. Resolve symlinks. Distinguish an inaccessible location from a confirmed plain folder. Opening a blank chat or running diagnostics creates no catalog entries.
2. Match the verified directory to its current workspace root. From an additional checkout, enter its workspace with that checkout selected. From a shared folder, enter the folder's own workspace. Never guess which link the user meant. A Git common directory identifies a repository. Sibling checkouts share that source. A second clone is a distinct source. Branch changes preserve the root. Generated task, integration and fork checkouts stay under their Run.
3. On first save, Run or **Keep workspace**, commit the missing source, workspace and primary root with the action. A new source appears under **No project** unless grouped explicitly. This label is a filter. Opening a repository in a Project directly never provisions the other repositories.

A shell can exist before the first save. [RFC 0004](0004-fleet-server.md#in-place-store-upgrades) keeps shell-only activity independent of SQLite. Runtime uses the verified physical root to list Daemon inventory. Saving the workspace associates that same live inventory with the picker. Match the original root and directory identity, including the checkout evidence for Git, before offering a terminal. A listing from a previously selected location cannot be reused. No PTY restart, extra process or copy of the screen is needed. An unsaved place remains reachable through its folder or paired endpoint.

### Project settings

- **Repositories and folders** lists each source, its kind, Host location and optional Git remote and base ref. Identify the initial source and allow a different primary when creating a workspace. **Add** offers an existing disk location or a known source. Display missing remotes honestly. A local Git repository can use a local base.
- Keep global defaults for input, terminals and Git in profile preferences. Project defaults cover source inclusion and base choices. Show the effective choices before creation. Future setup scripts and environment variables need a separate execution policy. Resolve any secret references on the Host. Browsing settings, adding a source and creating a workspace never run repository scripts.
- **Move** and **Remove project** preview the affected sources and workspaces. Moving a source changes future defaults only. Keep existing workspace compositions intact. Removing a Project ungroups its sources and workspaces and clears Bot preferences for it. Verify the expected grouping revision and affected IDs at commit. Never move files or redirect submitted work.
- **Rename** and **Hide** affect navigation. Keep hidden work accessible by path or **Show hidden**, including pending decisions. **Pin** keeps a workspace prominent. It grants no cleanup permission.

### Choose a workspace

**Main checkout** opens the Project's default repository at its verified main checkout, regardless of branch name. For a default folder, offer **Open folder**. **Last workspace** resolves the last successfully opened workspace ID on that Host. Neither option creates a worktree. If the choice is stale, show the reason and reopen the picker. Do not substitute Main. Remember the choice per client and Project.

**New workspace** shows selected repositories, a count such as **2 of 3**, the primary source, per-repository base and destination, and any shared folders. Resolve each selected Git ref to a commit before allocation. Create a linked worktree for each selected repository. Choose one selected repository as primary whenever Git is involved. A folder by itself opens directly. Additional folders link to verified locations with a visible **Shared edits** warning. Never treat a shared folder as an isolated checkout or a governed Git source.

Use a durable creation receipt with a unique request ID. Verify access, source revisions and disjoint destinations first. Reserve every destination against concurrent discovery, first saves and launches until completion. Provision outside SQLite transactions. Recheck all identities before publishing the complete workspace in one transaction. Keep partially created environments out of the picker. Retries reconcile the original receipt. On failure or crash remove only proven, clean allocations from that request after checking live owners and ignored files. Preserve changed or ambiguous directories for local recovery. Never remove a linked folder or source checkout.

### One source list per Run

**New workspace** prepares a reusable environment. Selecting it changes context. [`/project web,api`](../guide.md#multi-repo-projects) selects sources for one Run. Preserve the picker, `/project -`, CLI `--members`, ordered launch retries, JSON results and [phone workflow](../remote.md#multi-repo-tasks-from-a-phone). Sending the first request with a selection starts the Run. It does not register a named Project or convert an existing folder Conversation.

Both entries resolve one ordered selection through Runtime and commit it to [`run_sources`](#7-store-and-recovery) before dispatch. Preserve two ways to choose sources.

| Entry | Origin and selection |
| --- | --- |
| Saved workspace | Pin the starting Git root and selected Git roots of that workspace. Recheck each root and base. A joint Run through this entry is local in P0–P4. |
| Parent picker, CLI or phone | Pin the non-Git parent as origin. Verify 1–16 direct real clones and their local HEADs. Keep the [task folder and isolated worktrees](../../src/runtime/orchestration/project.ts) under the Run. No parent file or linked folder becomes a Git source. |

Use the same source rows for launch, resume, diff, review, audit and delivery. Verify the selected checkout for a read and the full selection before a turn or shell. Never fall back to the parent on failure. Preserve the parent workflow's existing `projects` checks, including `code` for review. Its task cannot publish or merge. Each repository still requires a separate governed Run for delivery. Workspace selection likewise grants no publication rights. Require independent evidence for every governed repository.

At P1.2 remove the persisted `Run.project` representation. Derive the existing project response from the origin, task folder and ordered rows when a caller needs it. No dual writes or metadata fallback. Preserve the recorded task folder, branch and source ordering on existing Runs.

## 4. Identity and location

Use opaque, independently generated IDs. Clients qualify workspace IDs with Host identity. Changing a label, branch or Project preserves the root. A move has no automatic continuity in P0–P4.

| Event | Runtime behavior |
| --- | --- |
| A shell changes its working directory | Keep its original root, terminal ID, Daemon epoch and child. |
| A directory is unavailable | Show saved history locally. Disable execution there. A failed permission or I/O check proves no deletion. Keep the [Daemon's separate grace period](../../src/runtime/terminal/daemon/lifetime.ts) for ordinary shells. |
| A different directory replaces a saved path | Keep the original record offline. Create a distinct workspace for the new directory. No inherited history, grants, queued input or session. |
| Git is initialized in a folder | Retain the folder's history under its original root. Register the new Git source on first Git work. Show both contexts distinctly. A folder chat gains no Git authority. Let the local owner list and stop surviving folder shells by their original terminal IDs and epochs. A new grant cannot take them over. |
| A directory is copied or moved across filesystems | Start a new workspace. Keep the previous history locally accessible. |

A changed canonical path requires a new root. Leave the previous history accessible locally. Identity-preserving relocation is deferred to §8.

## 5. Runtime contract

### Resolve the target before every operation

Runtime owns discovery, target resolution and admission. Store commits the result. TUI, Server, CLI and Jobs call the same operations. The Terminal Daemon owns PTYs and screens, with no access to Device records or the work database.

| Operation | Target and result |
| --- | --- |
| Browse local work | Read indexed summaries for the profile. Fetch titles, pending decisions and active owners without loading transcripts or full Run records. Probe unavailable roots independently. |
| Select a workspace | Resolve the Host, workspace and selected root. Default to the primary only on a fresh local selection. Return authorized summaries. A stale selection asks the client to refresh. |
| Start work | Pin the resolved target before setup. A first save from a blank view carries the observed directory evidence. Competing first saves at the same location resolve to one root. |
| Access a resource | Resolve its owning root and resource ID, then check caller, action and target together. Preserve the native reservation, Run attempt or controller generation required by that action. |
| Retry a mutation | Match caller, original target, action ID and payload. Reauthorize before returning the recorded outcome. Never resubmit a possibly delivered action against a different selection. |

Discover filesystem and Git evidence outside the SQLite write lock. Compare the expected root and action preconditions inside the committing transaction. Recheck physical identity before external effects. For an admitted operation whose target disappeared, settle against the original receipt. Keep an uncertain outcome visible until reconciled.

### Work stays with its origin

- Save each Conversation and its queue at one root. A linked Run starts there with a fresh leader. Capture the origin before creating isolated worktrees. The location of a task, the current branch and the agent's working directory cannot change the owner.
- A Run has a global ID. Resolve short names only within the selected workspace. A Project view may aggregate already authorized results locally. Selecting a result opens its exact workspace. Exclude the shared Git common directory from Run lookup. Separate workspaces can each have a Run named `fix-login`. Two roots inside Checkout share one short-name namespace. For remote operations use opaque IDs and scope any supported short-name lookup to the authorized root. Avoid exposing hidden names by allocating remote short names on the Host.
- Keep joint workspace results and native context in the joint Run. A Device paired to a single Git root cannot read it. Filter linked summaries, cards, notifications and counts before delivery. Never insert joint output into a single-root Conversation. A parent-authorized task follows the narrower operations in §3.
- Resolve an automation against its pinned source and destination at claim and submission. A fresh Conversation uses the authorized destination. Project grouping, current selection and labels have no effect on unattended jobs.
- Keep standalone native panes and managed assignments distinct from ordinary shells. Attach using the exact reservation. A managed worker remains scoped to Run, task and attempt. Keep approval, audit, exact commit and publication checks independent of the picker.

### Run IDs across processes and Git

Allocate the global Run ID before creating any directory, branch or child. Bind it to the launch receipt so concurrent retries recover the same ID. The short name remains a workspace-local selector for people. Two workspaces may choose the same name even when their worktrees share Git storage.

- Key new Run data directories, [worker checkout parents](../../src/store/plan.ts), fork locations and generated integration refs by the full Run ID. For new [worker branches](../../src/runtime/orchestration/workers.ts) use `fleet/<run-id>/tasks/<task-id>` with the existing retry suffix. Use `fleet/<run-id>/project` for the parent task branch in each selected repository. Use the exact stored refs for collision checks, retries, recovery, review, delivery and cleanup. Never rename an existing branch or move a saved checkout on upgrade. Keep explicit integration branch choices and reject conflicting ownership.
- Pass `FLEET_RUN=<run-id>` to live and background leaders, workers and reviewers. Update native briefs, CLI resolution, RPC forwarding, [Jobs](../../src/runtime/jobs/operations.ts) and controller comparisons together. A managed command resolves the ID first, then validates role, turn, assignment and recorded checkout. Reject mismatched flags or stale attempts. A short name, common directory or environment value alone cannot establish authority. Preserve human `--run NAME` and `-f NAME` and keep Fleet identity out of pinned check commands.

### Remote isolation

The Device registry remains outside work snapshots. Runtime derives the target from the active Host, origin, grant and credential revision. A pairing covers one physical root. Compare verified scope with that root before any durable lookup. Never expand a grant to the whole composition or combine separate Device credentials. Apply this filter to secondary roots, shared links, Bot Home, related Run references and counts. For a shell-only request, derive that scope directly from filesystem evidence without opening SQLite. A newly saved workspace needs no new pairing when that evidence is unchanged. Catalog IDs never enter the pairing digest.

### Carry forward verified Device grants

**Proposed decision.** Preserve valid pairings. Keep [the existing target digest](../../src/devices/scope.ts) stable for Device IDs, queued actions and [stored source references](../../src/devices/source.ts). At P2 extend the Git grant with a scope version and the verified per-worktree Git directory path and identity. The old digest already covers origin, working directory path and identity, home and Git common directory identity. For Main the two Git directories coincide. Leave plain-folder grants unchanged. P4 makes no scope change.

1. On the first authenticated Git request, Server passes the credential and Host-resolved target to [Devices](../../src/devices/registry.ts). Check the old token, Host, Device, origin, page, exact target, expiry and revocation. A Device ID, invitation or saved Job alone cannot upgrade a grant.
2. Under the registry lock, reread the same grant and revision, recheck the credential and fresh filesystem evidence, then atomically add the Git evidence once. Preserve the token digest, ID, revision, capabilities, Agent policy, issue time and expiry. This operation does not renew the grant. Issue new Git grants with the evidence from the start. Expire pending invitations from the previous Server.
3. Every grant consumer must enforce the extra evidence, including renewal, queued work, RPC, streams and terminal writer acquisition. An old grant awaiting authentication cannot execute queued work. A concurrent upgrade must match the winner. A changed revision, failed save or unavailable directory denies that attempt. A replacement cannot overwrite a recorded identity. Require a fresh pairing on confirmed mismatch. Keep local revocation available even when the directory is offline.

Device verification stays outside SQLite, including for shell-only access. It cannot verify a saved work origin. Before the first check, a linked checkout redirected within the same common directory can satisfy the old scope. Afterwards both identities must match. Re-pairing every Git Device would avoid accepting that ambiguity at the cost of disconnecting unchanged installations.

### Registry format and live shells

**P2 keeps compatible shells running.** With verified inventory, a managed update from `910fbd0` requires no shell closures for this change. The three values have different jobs.

| Value | P2 decision |
| --- | --- |
| [Registry file](../../src/devices/registry.ts) `grantVersion` | Advance 1 → 2 atomically with the first write of new Git evidence, even if the first authentication happens long after installation. New registries start at 2. |
| `grantReaderVersion` and [`fleetTerminal.grants`](../../package.json) | Keep both at 2. The [supervisor](../../src/server/supervisor.ts) compares this terminal compatibility marker during update and rollback. File schema support is checked separately. |
| [Terminal IPC](../../src/runtime/terminal/protocol.ts) and `fleetTerminal.protocol` | Keep both at 4. Preserve the owner key, terminal ID, epoch, child and lease protocol. |

Since [#341](https://github.com/gtchaos/coding-fleet/pull/341), [Runtime](../../src/runtime/terminal/service.ts) checks Device grants before remote terminal operations. The [protocol 4 Daemon](../../src/runtime/terminal/daemon/inventory.ts) receives only an opaque Device ID and revision for writer and receipt isolation. It never opens the registry. A surviving Daemon therefore needs no reload when the file changes. Reattach through the new Runtime after authorization. Never infer access from a surviving PTY or lease.

Follow [RFC 0004 maintenance](0004-fleet-server.md#maintenance-boundaries) at deployment and again before the first format write. Replace incompatible grant readers before conversion. Under the terminal election fence use the [read-only inventory probe](../../src/runtime/terminal/client.ts) to verify protocol 4 or confirm no Daemon is present. Keep the result valid through the atomic write. Do not wait for a reader to drain while holding either lock. A legacy protocol 3 Daemon can read grants. For that case or unknown inventory, retain the [existing drain or refusal](../../src/server/maintenance.ts) and leave the registry untouched. Never kill a shell. Flag this exception in the upgrade preview.

Under the registry lock atomically replace the file at its existing location. Preserve the [separate location migration rule](0004-fleet-server.md#grant-lifecycle). Mark remaining legacy targets as pending until their original proof is verified. Preserve folder verification and revocation records. A version 2 Git grant marked upgraded but missing evidence must fail closed. Never reinterpret it as pending. An older Server or Runtime that cannot read format 2 reports authorization unavailable. Require the target Server to validate the actual registry before declaring a managed switch or rollback successful. After conversion, a format 1 reader fails that check even if its terminal markers match. Never downgrade the file or interpret a read failure as revocation.

### Terminology at cutover

| Current wording | Required wording at P2 |
| --- | --- |
| [RFC 0004](0004-fleet-server.md) and [contributor guide](../../AGENTS.md) refer to workspace shells | Each shell belongs to its verified workspace root. Revocation releases access and keeps the child available there. Native panes stay private. |
| [Phone guide](../remote.md) and `fleet serve --workspace` describe a paired workspace | One verified root per pairing. History, status, counts and future work stay scoped to that root. |
| Workspace Agent policy and `--agent-policy` | Apply only to the selected root and admitted route. Keep the full-account warning and `--allow-all` behavior. |
| [RFC 0001](0001-fleet-bots.md#identity-and-scope) and Fleet Mobile use workspace binding | Reserve **binding** for a Bot's authorized association or a recipient's Conversation. Pin the Bot's authorized root and generation. Grouping roots never broadens that association. |

Update the glossary, guides, command help, policy prompts and examples together at cutover. The existing guides describe shipped behavior until then.

Apply one target check to lists, counts, search, streams, direct ID lookup, attachments, receipts, decisions, writes and reconnects. Query by owner and ID together. An out-of-scope ID has the same response as an unknown one. Count and paginate **after** applying scope. Recheck before delivery and after waiting for a writer. An authorized detail view cannot make its linked resources visible by association.

A Device paired to Checkout's Web root receives only resources authorized there. Status alone exposes no catalog paths, sibling names, thread titles or message content. Keep the [pairing capabilities and full-account warning](0004-fleet-server.md#5-client-managed-hosts-and-direct-access). These rules govern Fleet's APIs. A terminal grant permits arbitrary commands as the Host user. Removing access ends the Device's control and leaves live work available to another authorized client.

### Navigate by intent

Keep blank chat on bare `fleet`. Show recent conversations with title, Project if any, workspace, state and last activity. Put pending decisions first in Activity. Previewing leaves unread state intact. Open a result at the exact authorized conversation, Run or attempt. A Project filter narrows the view. Only opening a target changes where the next message goes.

Keep setup in Project settings and global preferences in profile settings. On narrow terminals open one searchable view at a time. Host selection precedes resource selection. The Web client stays on its serving origin.

For [Bot references](0001-fleet-bots.md#identity-and-scope), keep the Bot ID separate from its optional Project preference and active workspace binding. **Independent** leaves the preference unset. Opening Home requires authority for the exact root. Changing preferences cannot move Home, memory, Sessions or Automation. Rebinding advances the generation.

### Selection and return

- Use `/workspace` for the local picker, `/agents` for participants and `/ps` for terminals. In the workspace picker, group active and resumable sessions by tool on demand. Two Codex sessions retain their distinct owners. Observe a busy turn. Never start a replacement on failed attach.
- In `/resume`, start with **This workspace**, offer **This project** when grouped and **All** for the local profile. Show the source and workspace beside ambiguous names. Previewing or cancelling changes no selection or read marker.
- Validate and subscribe to the new target before leaving the current view. On failure retain the old view, draft and input owner. On success release the old viewer. Never change the process-wide working directory.
- Keep drafts, scroll and focus local to the workspace, root and thread, including the blank composer. Promote a provisional draft only on the matching save receipt. Tag subscriptions with a per-view generation. A late frame from the first visit to A cannot update the second visit after A → B → A.
- Web presents the independently paired target on its own origin. A future native client can group independently authorized targets locally using Host-qualified IDs. The Host never proxies another Host's credentials.

## 6. Permissions and implementation boundaries

### Lessons from Orca

We reviewed the following paths at Orca `143a9b28`. This is a source comparison. It describes separate layers with different callers.

| Orca mechanism | Fleet decision |
| --- | --- |
| [Local filesystem roots](https://github.com/stablyai/orca/blob/143a9b28/src/main/filesystem/access/filesystem-allowed-roots.ts#L171-L198) include local repos, folder workspaces, local source paths from Projects and task folders. Orca checks the owning Host before including a source path. | Resolve sources on the owning Host. Keep the broad local picker separate from a Device's one authorized workspace. A visible project supplies no file rights. |
| [Path authorization](https://github.com/stablyai/orca/blob/143a9b28/src/main/filesystem/access/filesystem-auth.ts#L75-L181) checks the requested and canonical paths and handles missing descendants and link operations separately. A [runtime read exception](https://github.com/stablyai/orca/blob/143a9b28/src/main/runtime/files/runtime-read-authorized-path.ts#L15-L27) covers certain links in registered folders. | Check the object for the requested operation. Omit the link exception for remote Fleet access. A link in one workspace cannot expose a sibling. |
| [Caller scopes](https://github.com/stablyai/orca/blob/143a9b28/src/main/runtime/rpc/callers/rpc-caller-scope.ts#L75-L102) distinguish phones, shared teammates and owners. [Agent launch](https://github.com/stablyai/orca/blob/143a9b28/src/main/runtime/rpc/methods/agent-launch/agent-launch-target-authorization.ts#L9-L25) separately checks permission to create the requested worktree or folder. | Check the authenticated caller and every effect of a composite action. Starting a chat cannot implicitly add a folder, create a sibling workspace or pair a device. |
| [Repository trust](https://github.com/stablyai/orca/blob/143a9b28/src/shared/agent-launch/permissions/agent-workspace-trust-decision.ts#L1-L24) can be shared by worktrees. The [session permission descriptor](https://github.com/stablyai/orca/blob/143a9b28/src/shared/agent-session/options/permissions/structured-agent-session-permission-option.ts#L65-L99) distinguishes saved intent from the mode a child reports. [Session ownership](https://github.com/stablyai/orca/blob/143a9b28/src/main/runtime/agent-session/ownership/agent-session-owner-proof.ts#L123-L148) uses separate evidence. | Keep native trust, permission to invoke a Fleet action and ownership of a live writer independent. Never copy a Device grant or resume authority from a sibling worktree. |

### Fleet action rules

Use one [action table](../../src/shared/protocol/actions.ts) for method, fields and capability. Deny unknown actions. Derive the caller from the local transport or verified credential. Resolve the object and enclosing root on the Host. A client-supplied Project, path, tool or session ID can identify a candidate only.

| Resource | Remote rule |
| --- | --- |
| Projects, repositories and folders | Catalog edits and grouping are local owner actions. The `projects` capability covers the existing task actions and previews on the paired target. It cannot provision a catalog workspace. A new worktree requires its own pairing. |
| File access | Accept an authorized resource and a relative path where the method supports one. `read` covers history. `code` covers supported repository views. Neither grants arbitrary folder browsing or writes. |
| Workspace root | Pairing starts with status. Apply each granted capability to the verified root. `--allow-all` includes all pairing capabilities and the Agent policy for that target. Warn before issuing full-account access. |
| Conversation and Run | Apply [grant dependencies](../../src/devices/registry.ts) and [execution policy](../../src/runtime/conversations/access.ts). Check chat, creation, decisions, tool approval, interruption and publication independently. Bind an answer to its pending request and attempt. |
| Session and terminal | The `agents` capability covers configured account operations. A live writer still needs its exact claim. `terminal` controls ordinary shells on the paired root. Native panes remain private. |
| Host | Keep installation-wide effects such as maintenance explicit in the pairing warning. Host operations never imply a right to list other workspace histories. |

Keep `auto` available for unattended work. Evaluate policy when accepting work, starting or resuming the exact session, and applying a pending decision. Leave tool choice to the native agent under the admitted policy. A settings edit cannot silently upgrade a running child. Show pending changes separately. If a resumed session cannot honor the required policy, refuse that resume. No new per-file prompts or project-level approval queue.

### Filesystem operations

For [repository reads](../../src/runtime/orchestration/remote-code.ts), retain exact tracked-file lookup by approved revision and blob. A folder path cannot substitute for a Git object. Scope chat attachments to the owning message and viewer. An attachment conveys no authority over its containing directory.

For Fleet operations on live files, check containment by path component under the verified root. A nested registered root requires its own target. Following a shared folder link requires access to the linked root. Opening a shell there uses its original owner, even when launched from the linking workspace. Follow a link for a read only if both the path and resolved object are in scope. For creation verify the nearest existing parent and reject dangling links. Rename and removal act on the leaf entry under its verified parent. Check both endpoints of a rename. Bind operations to verified directory handles where paths can change concurrently. Refuse unsafe operations when the platform cannot enforce containment. These rules apply to Fleet's own APIs. They cannot sandbox a full-account shell or native agent.

### Where code belongs

Follow Orca's separation of shared types, filesystem checks, caller checks and session ownership. In Fleet, extend each owner only when the corresponding feature lands.

| Owner | Responsibility |
| --- | --- |
| `src/shared/protocol` | Wire types and action declarations. No database, process or path access. |
| `src/runtime/workspaces` | Discover roots, resolve selection, validate location changes and coordinate admission. Keep Project grouping here until it needs a separate owner. |
| `src/store/db/workspaces` | Relational queries, mutations and snapshot participation. Keep upgrades in `src/store/db/schema`. |
| `src/devices` and `src/runtime/rpc/methods` | Verify credentials and bind caller context to a Runtime operation. Server translates transport. Jobs recheck stored authority. |
| `src/runtime/agent-session`, `src/runtime/terminal` and `src/agents` | Maintain independent writer claims, PTY control and native policy translation respectively. |
| `src/tui/dashboard` and `src/web` | Own selection and rendering. Obtain authorized summaries through RPC or Server. Keep the [dependency checks](../../tests/dependencies.test.ts) enforcing these directions. |

## 7. Store and recovery

Use relational tables in the profile's `orchestration.db`. Each row has an opaque primary key. Require the ownership references below. Store the origin once and derive it through parent relationships.

| Table | Required relationships and invariants |
| --- | --- |
| `projects` | Display name, default source and settings revision. The default must belong to this Project. Clear or replace it when detaching the source. |
| `project_sources` | Nullable Project, name, kind and physical source identity unique per profile and kind. Git uses the common directory identity. Store optional remote, base ref and inclusion defaults for creation. |
| `workspaces` | Optional Project, name, pinned and hidden flags, grouping revision. Removing the Project clears the reference. |
| `workspace_roots` | Workspace and source references, status, primary flag, recorded path, directory identity, kind, verification evidence and retirement time. Git adds per-worktree and common directory evidence and the resolved creation base when provisioned. |
| `workspace_folders` | Unique pair of linking workspace and current plain-folder root. Keep the folder's single physical owner. Never follow a replacement root implicitly. |
| `workspace_creations` | Unique request ID, caller, expected catalog generation, payload and outcome. Child rows track each planned allocation and verified result for crash recovery. |
| `conversations`, `runs` | Non-null indexed `origin_root_id`. Reference the matching workspace root with a composite foreign key on Run workspace and origin. Enforce `UNIQUE(workspace_id,name)` and scope launch keys to the workspace. |
| `run_sources` | Sole ordered repository list. Unique by Run and ordinal, and by Run and verified source. Preserve the original order for retries. Keep name, base commit, source identity, execution path and directory identity, Git checkout evidence and expected branch. A selected catalog root must belong to the origin workspace. A parent selection records the direct clone and isolated checkout, without granting catalog membership. |
| `run_task_folders` | At most one task directory per Run. Store its path, identity and common branch once. Carry the parent locator until P2 and then derive it from the origin root. Never duplicate the repository list here. |
| `catalog_state` | A profile generation for invalidating selections and creation receipts across Runtime instances on restore. |

Persist the verified main checkout locator separately from the common Git directory. Revalidate its physical identity when opening Main. Store the existing folder owner or create its standalone root when linking a folder for the first time. Use the existing owner for Bot preferences when Bots land. The optional Project reference is independent of the versioned Bot binding. Keep global preferences in the profile and store Project overrides only once.

A root is **unverified**, **current** or **retired**. Fresh work requires a current root. A pending candidate at the selected location must be resolved before automatic discovery can register it or reuse its names and launch keys. Only upgrade steps can create unverified roots. Keep recorded evidence immutable. A local verification can fill missing fields once. Current roots can only retire. A retired root never reactivates.

Require a source, canonical path, directory identity and kind on current roots. Require both Git directory paths and identities for current Git roots and no Git fields for plain folders. Use explicit null checks. Unverified and retired records can lack evidence. Retain the original values and reason for any missing fields.

At commit each active workspace has one current primary. Provisional and history-only workspaces have none. Partial unique indexes cover current primaries, current workspace/source pairs and physical targets. Separate folder and Git indexes keep nulls from defeating uniqueness. Check each current root against its source and physical identity on every use.

Commit the initial root and first durable action together. Insert parent rows before children. Use uniqueness to resolve concurrent discovery and roll back all new rows on failure. Catalog mutations have request IDs and check their expected state. Keep action receipts in the same transaction. Streaming text, terminal output and picker refreshes do no catalog writes.

**Recovery.** Include the catalog, source references and their dependents in one [profile snapshot and restore](../../src/store/db/backups.ts). Validate foreign keys before commit. Generate a new catalog generation in the restore transaction. Check it on selection and before committing a catalog action, even when restored IDs match an old open view. Invalidate cached targets and recheck filesystem evidence. Restored provisioning receipts permit inspection only. Never replay setup or compensate a checkout from a snapshot. Preserve consumed request fences, pause restored chats and revoke restored automation rules. No snapshot recreates a Device grant, writer claim, live child, Git checkout or publication permission. Reconcile surviving terminals against the Daemon.

### Release before P2

Ship **Workspace upgrade preview** in the preceding release. Show one line linking to the report on local TUI startup only when work is affected. Leave an unaffected blank chat quiet. Make the report available on demand in `/doctor` and `fleet doctor`. Show the affected roots and counts of pending decisions, queued inputs, unpublished Runs, Automation rules, retained task checkouts and branches. Distinguish ready to verify, missing or inaccessible, and conflicting evidence. Show how to finish pending work, restore a missing mount or inspect a mismatch. Announce the short-name change and grant continuity in the release notes. The preview is local and read-only. Its estimates never replace fresh checks. It cannot pin an identity or authorize later execution.

Users may skip that release. P2 applies the same one-line rule on first local use, including after a phone or Job opened the Store first. Persist outstanding verification notices with the migration. Show affected Automations as paused with a reason. Keep the local report until resolved. Never require an interactive schema upgrade.

### Ordered Store changes

Follow [RFC 0004](0004-fleet-server.md#in-place-store-upgrades) on **any** Store open. Reuse the existing [rebuild check](../../src/store/db/schema/upgrade.ts) before opening a writer. A competing database handle or inconclusive probe blocks a rebuild and reports a retry. The handle probe runs outside the upgrade transaction. Keep the existing attachment checks. Do not drain processes, invent a cross-build lock or infer a live owner from an idle Run. Reconcile writer claims through normal Runtime recovery before resuming.

- **P1.2** is a separate numbered step. Extract `Run.project` into the ordered source and task-folder tables keyed by Run ID before changing root ownership. Copy parent, execution path, directory identity, branch and each ordered member's name, source, base, checkout and identity. Preserve parent as the recorded origin on the Run until P2. Check field equality and counts before dropping embedded data. Switch readers and writers together. Maintain CLI and wire projections. Require earlier writers closed for this representation change.
- **P2** rebuilds the origin, name and launch constraints. Record an unverified root per distinct Conversation scope and a separate provisional origin per Run ID. Preserve owner boundaries, all original identifiers, links, launch keys, receipts, messages, decisions, audit and publication records. Keep original directory locators for existing Runs. Do not group by a shared home or a path alone.
- A skipped release applies all pending steps in order in one transaction. Use recorded values alone, without Git, filesystem probes, registry changes, prompts or wake-ups inside it. Recheck the version, validate the final layout and foreign keys, write `user_version` last and roll back on failure. Corrupt data that cannot be copied losslessly aborts the transaction. Keep the existing snapshot version policy.

### First local verification

**Proposed decision.** Continue work that still passes the checks available to the previous release. Require the local owner to open the exact workspace or history item or choose **Verify all ready** in the P2 report. A phone, Job, background scan or shell cannot promote a root. Keep execution, new claims, publication and automated cleanup blocked for unresolved work. A generic local history listing does not probe every repository.

**Verify all ready** takes the ready IDs and revisions shown in the local report. Apply the same verification as a single open to each independently, with fresh checks and a short transaction per root. Skip stale selections and stop on catalog replacement. Report verified, skipped, unavailable and conflicting items separately. Cancellation leaves completed checks intact. Retrying skips resolved items. The action neither grants Device access nor overrides an existing pause.

| Origin | Recorded evidence to match outside the transaction |
| --- | --- |
| [Conversation](../../src/store/db/conversations.ts) | Match canonical directory path, [directory identity](../../src/store/db/runs/home.ts), home and repository kind. For Git, the home identifies the common directory by path. Verify both live Git directories and record their identities. Never convert a folder chat to Git. |
| [Ordinary Run](../../src/store/db/runs/run-store.ts) | Resolve the original `Run.root` directly. Verify the saved home path and identity, the Run directory path and identity, and its Run ID. For Git the home is `fleet-node` inside the common directory. Verify the checkout belongs to that repository. A path-only home needs this Run's own matching directory evidence. Record the live home identity as well as the checkout and Git identities when required. A sibling cannot vouch for it. |
| Parent project task | Verify the recorded parent and its folder home, Run directory, task folder identity, branch and each saved checkout against its source. The task directory is the execution location. Never substitute it for the parent. |

Match every recorded value, including any additional evidence from linked records. Never use a link to compensate for a failed check. Verify branch and commit requirements for the requested operation separately. Changing the current branch alone does not replace a root.

- **Match.** Recheck filesystem evidence immediately before committing. In a short transaction compare catalog generation, pending status and record revisions. Complete the root or reference the exact current root if another local opener already created it. When reusing a current root, transfer only verified references and preserve their original evidence on the Run or Conversation. Delete the empty provisional root and its empty provisional workspace in that transaction. Keep any still-referenced placeholder unverified. Remove resolved notices alongside their references. Never create a retired history entry for a duplicate. Resolve name and launch-key conflicts before admitting new work at that location. Never merge Runs or replay a request on a new target.
- **Unavailable.** A missing mount, missing Git, permission failure or uncertain identity leaves work unverified and retryable. Treat a missing path this way until loss is confirmed. An owner may explicitly retire a permanently lost location. A confirmed identity mismatch retires the affected origin. An ambiguous conflict stays paused for inspection. Fail closed on a race with replacement, restore or another verifier.
- **After a match.** Recheck current authorization, native claims and pending decisions before ordinary recovery. Keep interrupted submissions uncertain. Verification itself sends no messages, restarts no agent and approves no publication. Preserve existing confirmation rules for paused work. Release a migration hold only after both scheduling endpoints pass verification and the rule remains authorized. Preserve pre-existing pauses. Never replay missed occurrences or restore revoked rules.

An unchanged working directory with a replaced `.git` at the same path may pass the old Conversation check. A replacement worktree at the same path in the same repository may pass the old Run check. The missing historical identities cannot be reconstructed. Explain this once in the local report. From verification onward enforce all recorded identities. A stricter policy would strand even unchanged work.

Expose retired work only as local read-only history in `/resume`. Keep queued inputs, decisions, unpublished results and Automation history inspectable and inert. Show the saved task paths and branch names for manual recovery. Retirement grants no permission to resume, delete files, remove branches or publish. Keep consumed receipts fenced on retries.

## 8. Deferred proposals

[Temporary checkout cleanup](0007-workspace-cleanup.md) has its own decision and acceptance tests. This RFC authorizes no automated removal. Rollback of a failed creation in §3 remains required.

External issue and PR browsing, Automation templates, artifact browsing and Bot provisioning are future client work. When these land, opening an issue or template can prepare a draft. Only submission can start work. Recheck the exact repository, revision, owner and grant before acting. A result link confers no file rights.

### Relocation

The following design needs a separate decision before implementation.

**Relocate** is an explicit local operation. Offer it before the first save at the new path. Require the old path to be absent and the original directory identities to match, including Git metadata for a checkout. Compare stable filesystem evidence independently of the changed path. Refuse ambiguous or weak evidence and an already claimed destination. Never combine two saved histories.

Relocate one root at a time in an idle workspace. Refuse the move while another workspace links to that folder. Preserve sibling root IDs. Pause admission at the old and new locations during verification. Recheck the root, saved work, live terminal inventory, pending launches and writer claims. Require no unresolved activity, queued input or enabled automation at the old root. Verify old remote access has ended. If any owner or competing admission path cannot be accounted for, leave the original record untouched. A catalog transaction retires the old root and creates the new one together. A lost response reconciles by action ID.

History stays attached to its original root. Open it locally as history after a move. Start new work on the new root and pair that location separately. Keep historical delivery evidence, native context, automation targets and approvals pinned. Defer moving several related checkouts in one operation.

A future acceptance exercise must cover rename, copy, root replacement, competing saves, pending jobs, live PTYs, changed grants and lost responses. Never execute an old action at the destination.

## 9. Delivery and acceptance

One step per PR. Keep mechanical changes separate from behavior. Report the checks and omitted environments. Document the user-facing command transition before changing a shipped command.

**One cutover for ownership.** Keep P1.1 private to tests until P2. P2 must enforce root ownership on every reader and writer, including remote observation, direct Run actions, Jobs and repository views. Do not expose a new root through a client that still selects Runs by shared directory. P4 adds the Web presentation and verifies the complete flow. It cannot postpone authorization.

| Step | Deliverable | Exit criteria |
| --- | --- | --- |
| P0 | Physical discovery | Exercise a folder, a symlink, a subdirectory, missing Git, unborn HEAD, sibling worktrees, another clone and a generated worker checkout. No discovery writes. |
| P1 | Catalog and recovery | Prove fresh creation, concurrent saves, complete rollback, matching snapshot restore, rejection of stale pre-restore edits and no loss of saved work. Save without a Project. Create a checkout while moving its repository between Projects. Ungroup it and remove the Project without changing any root, file or grant. |
| P1.1 | Local workspace creation behind the ownership cutover | Build Checkout from two repositories with different bases and a shared folder. Exclude one source on a second creation. Interrupt after the first allocation, edit it externally, retry and restore a snapshot. Prove no duplicate, partial publication or lost edit. Verify Main and Last open without allocation. |
| P1.2 | Normalize Run sources | Ship a separate numbered step and cut all project readers and writers over together. Verify ordered backfill, parent and branch preservation, failure rollback, retry and matching old CLI and phone outputs. |
| P1.3 | Upgrade preview | Release before P2. Exercise the local startup and doctor reports on intact, missing and replaced directories. Check all six impact categories, the incompatible Daemon warning and no data changes. Verify a quiet unaffected startup and a single line for affected work, including after a skipped release and remote first open. |
| P2 | Resource ownership | Create direct, linked, scheduled and multi-repository work. Verify the original target survives task setup, branch switch and regrouping. Verify sibling denial both within one workspace and across workspaces before rollout. Test two roots sharing one short-name namespace. Test duplicate submissions, cross-source denial and per-repository evidence. Exercise both selection entries against the single source list. |
| P3 | Local navigation | In a real PTY switch A → B → A with drafts, delayed frames, a pending decision and two instances of the same tool. Check `/resume` filters, focus, exact session, cancellation, failed selection and terminal release. Follow Activity to a Run without marking previews read. Check independent and Project-linked Bot references with fixtures. Changing a preference leaves Home unchanged. |
| P3.1 | File and session admission | Exercise a sibling with a common path prefix, nested workspace, link outside the root, missing descendant, swapped parent and mixed-target rename. Test a launch with permission to chat but no permission to create a workspace, an incompatible resume, a stale approval and uninterrupted automatic work. |
| P4 | Server and Web | Test grants and denial on list, direct ID, count, stream, receipt and mutation across sibling checkouts, shared folders and joint Run references. Include rotation and revocation while a writer waits. Start with a shell and no database. Save locally and verify the same PID and epoch after reconnect. |

### Required P2 cutover checks

- Upgrade through P1.2 or skip directly to P2. Open first through Server and Jobs. Verify no migration-time directory probes, no remote promotion, no duplicate delivery and no automatic wake. Exercise a competing database handle, an inconclusive probe and rollback mid-copy.
- Exercise local verification of folder and Git Conversations, a Run with a path-only home, sibling Runs and a parent task. Test two local openers, unavailable then remounted storage, replacement before and after verification, a failed save and restore during verification. Verify matching work remains usable and retired work stays inert. Test pending decisions, queued input, unpublished work, schedules and retained checkouts.
- Verify a batch of ten roots with scheduled work. Race a single open, cancellation, directory replacement and a retry. Check one current root per match, no empty history items in `/resume`, preserved original evidence, and no wake-up or missed occurrence replay.
- Exercise `/project web,api`, `--members` and phone selection alongside a catalog Run. Check ordered receipts, per-repository diffs, missing checkout, failed second allocation and denial of parent publication. Confirm review, audit and delivery read only `run_sources`.
- From another workspace's sibling worktree, `--run NAME` and `-f NAME` return the existing unknown-Run result if only the original has that name. Open the original workspace or use its authorized global ID via `fleet --resume ID`. No common-directory fallback.
- In two sibling worktrees launch the same Run name and task ID concurrently with distinct integration refs. Verify distinct data paths, task branches and agent environments. Issue a command from each worker checkout and check the correct Run receives it. Reject a swapped ID, conflicting flag and stale attempt. Retry and deliver both independently. Check pre-upgrade branches and saved paths still resolve.
- Authenticate existing Main, linked-worktree and folder Devices. Check two concurrent first requests, expiry, revocation, renewal, registry write failure and Git directory replacement. Verify old source references, scoped Jobs, streams, shell-only access without SQLite and no privilege expansion. P4 accepts P2 credentials unchanged.
- Start a real shell on the preceding protocol 4 build. Record its PID, terminal ID and Daemon epoch. Perform a managed P2 update, leave the old Daemon live and authenticate an existing Git Device later. Verify a single format transition and reattach with all three identifiers unchanged. Deny attach, input and renewal on an upgraded record missing Git evidence. Confirm the shell remains usable locally. Refuse an incompatible rollback. Repeat with a legacy reader or unknown inventory and verify no format write until safe.

For implementation changes run typecheck, lint and focused offline tests. Include [Store](../../tests/upgrades.test.ts), [Device](../../tests/grants.test.ts), [remote](../../tests/remote.test.ts), [Daemon](../../tests/daemon.test.ts), [Conversation](../../tests/conversations.test.ts), automation, audit and publication checks for the affected paths. Run the full offline suite for schema and upgrade changes and cross-module refactors.

**Release exercise.** Use the example in §1 with a real phone and the explicit terminal grant for shell checks. Create identically named Runs in Main and Checkout. Pair only to the Web root in Checkout. Verify through Fleet APIs that Main, API, Notes and the joint Run cannot be listed or addressed directly. Leave a local agent running on Main while switching views and disconnecting the phone. Confirm that its assignment continues. After the agent finishes, close the browser and Server, wait for Runtime to retire once idle, restart and reattach. Confirm the original shell ID, epoch and PID, unchanged ownership and no duplicate work. Record results without credentials or terminal contents.
