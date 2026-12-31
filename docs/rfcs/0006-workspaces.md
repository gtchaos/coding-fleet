# RFC 0006 — Projects, workspaces and agent sessions

**Draft** · [RFC index](README.md) · [Terms](../glossary.md#proposed-terms-in-rfc-0006) · [Fleet Mobile proposal](https://github.com/gtchaos/coding-fleet/pull/344)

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

Here `main` and `develop` are starting bases. Each repository gets its own worktree. Open a shell in each checkout, ask a question in Web and start a Run across both. Switch back to Main while it runs. On returning to Checkout, find the same draft, decision and terminals. A phone paired only to Web may reconnect to its Web shell. It cannot see the API terminal or the joint Run.

This draft builds on [Conversations and Runs](0002-conversations.md#five-lifetimes-in-fleet) and [Fleet Server](0004-fleet-server.md). It changes no running installation.

## 2. Model

| Concept | Identity and responsibility |
| --- | --- |
| Project | Optional collection of sources and defaults for future workspaces. An empty Project is valid. |
| Project source | A Git repository or plain folder on a Host. A source belongs to at most one Project and can appear in several workspaces. |
| Workspace | Stable place to work on one Host. Owns the grouping of conversations, Runs and terminals. It may be independent of a Project. |
| Workspace binding | Immutable association with one verified directory for one source. A workspace has one primary binding and may have additional Git bindings. |
| Shared folder | A link to an existing folder binding. Edits are visible in every linked workspace. |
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
2. Find the binding that owns this physical root. From an additional checkout, enter its workspace with that checkout selected. From a shared folder, enter the folder's own workspace. Never guess which link the user meant. A Git common directory identifies a repository. Sibling checkouts share that source. A second clone is a distinct source. Branch changes preserve the binding. Generated task, integration and fork checkouts stay under their Run.
3. On first save, Run or **Keep workspace**, commit the missing source, workspace and primary binding with the action. A new source appears under **No project** unless grouped explicitly. This label is a filter. Opening a repository in a Project directly never provisions the other repositories.

A shell can exist before the first save. [RFC 0004](0004-fleet-server.md#in-place-store-upgrades) keeps shell-only activity independent of SQLite. Runtime uses the verified physical root to list Daemon inventory. Saving the workspace associates that same live inventory with the picker. Match the original root and directory identity, including the checkout evidence for Git, before offering a terminal. A listing from a previously selected location cannot be reused. No PTY restart, extra process or copy of the screen is needed. An unsaved place remains reachable through its folder or paired endpoint.

### Project settings

- **Repositories and folders** lists each source, its kind, Host location and optional Git remote and base ref. Identify the initial source and allow a different primary when creating a workspace. **Add** offers an existing disk location or a known source. Display missing remotes honestly. A local Git repository can use a local base.
- Keep global defaults for input, terminals, Git and cleanup in profile preferences. Project defaults cover source inclusion and base choices. Show the effective choices before creation. Future setup scripts and environment variables need a separate execution policy. Resolve any secret references on the Host. Browsing settings, adding a source and creating a workspace never run repository scripts.
- **Move** and **Remove project** preview the affected sources and workspaces. Moving a source changes future defaults only. Keep existing workspace compositions intact. Removing a Project ungroups its sources and workspaces and clears Bot preferences for it. Verify the expected grouping revision and affected IDs at commit. Never move files or redirect submitted work.
- **Rename** and **Hide** affect navigation. Keep hidden work accessible by path or **Show hidden**, including pending decisions. **Pin** also protects temporary checkouts from [cleanup](#8-workspace-cleanup).

### Choose a workspace

**Main checkout** opens the Project's default repository at its verified main checkout, regardless of branch name. For a default folder, offer **Open folder**. **Last workspace** resolves the last successfully opened workspace ID on that Host. Neither option creates a worktree. If the choice is stale, show the reason and reopen the picker. Do not substitute Main. Remember the choice per client and Project.

**New workspace** shows selected repositories, a count such as **2 of 3**, the primary source, per-repository base and destination, and any shared folders. Resolve each selected Git ref to a commit before allocation. Create a linked worktree for each selected repository. Choose one selected repository as primary whenever Git is involved. A folder by itself opens directly. Additional folders link to verified locations with a visible **Shared edits** warning. Never treat a shared folder as an isolated checkout or a governed Git source.

Use a durable creation receipt with a unique request ID. Verify access, source revisions and disjoint destinations first. Provision outside SQLite transactions. Recheck all identities before publishing the complete workspace in one transaction. Keep partially created environments out of the picker. Retries reconcile the original receipt. Reserve every destination against concurrent discovery, first saves and launches until completion. On failure or crash remove only proven, clean allocations from that request after checking live owners and ignored files. Preserve changed or ambiguous directories for local recovery. Never remove a linked folder or source checkout.

Reuse the [project task operation](../../src/runtime/orchestration/project.ts) for Git verification and guarded rollback where applicable. Its CLI selects sibling clones under a plain parent and creates a task folder for a Run. Preserve that contract. The new workspace operation supports independently located sources and can finish before the user asks for any work. Selecting a workspace only changes context. Preserve the existing explicit project task action for starting a Run.

## 4. Identity and location

Use opaque, independently generated IDs. Clients qualify workspace IDs with Host identity. Changing a label, branch or Project preserves the binding. Moving a workspace preserves its workspace ID only after a verified local relocation.

| Event | Runtime behavior |
| --- | --- |
| A shell changes its working directory | Keep its original root, terminal ID, Daemon epoch and child. |
| A directory is unavailable | Show saved history locally. Disable execution there. A failed permission or I/O check proves no deletion. Keep the [Daemon's separate grace period](../../src/runtime/terminal/daemon/lifetime.ts) for ordinary shells. |
| A different directory replaces a saved path | Keep the original record offline. Create a distinct workspace for the new directory. No inherited history, grants, queued input or session. |
| Git is initialized in a folder | Retain the folder's history under its original binding. Register the new Git source on first Git work. Show both contexts distinctly. A folder chat gains no Git authority. Let the local owner list and stop surviving folder shells by their original terminal IDs and epochs. A new grant cannot take them over. |
| A directory is copied or moved across filesystems | Start a new workspace. Keep the previous history locally accessible. |

**Relocate** is an explicit local operation. Offer it before the first save at the new path. Require the old path to be absent and the original directory identities to match, including Git metadata for a checkout. Compare stable filesystem evidence independently of the changed path. Refuse ambiguous or weak evidence and an already claimed destination. Never combine two saved histories.

Relocate one binding at a time in an idle workspace. Refuse the move while another workspace links to that folder. Preserve sibling binding IDs. Pause admission at the old and new locations during verification. Recheck the binding, saved work, live terminal inventory, pending launches and writer claims. Require no unresolved activity, queued input or enabled automation at the old binding. Verify old remote access has ended. If any owner or competing admission path cannot be accounted for, leave the original record untouched. A catalog transaction retires the old binding and creates the new one together. A lost response reconciles by action ID.

History stays attached to its original binding. Open it locally as history after a move. Start new work on the new binding and pair that location separately. Keep historical delivery evidence, native context, automation targets and approvals pinned. Defer moving several related checkouts in one operation.

## 5. Runtime contract

### Resolve the target before every operation

Runtime owns discovery, target resolution and admission. Store commits the result. TUI, Server, CLI and Jobs call the same operations. The Terminal Daemon owns PTYs and screens, with no access to Device records or the work database.

| Operation | Target and result |
| --- | --- |
| Browse local work | Read indexed summaries for the profile. Fetch titles, pending decisions and active owners without loading transcripts or full Run records. Probe unavailable roots independently. |
| Select a workspace | Resolve the Host, workspace and selected binding. Default to the primary only on a fresh local selection. Return authorized summaries. A stale selection asks the client to refresh. |
| Start work | Pin the resolved target before setup. A first save from a blank view carries the observed directory evidence. Competing first saves at the same location resolve to one binding. |
| Access a resource | Resolve its owning binding and resource ID, then check caller, action and target together. Preserve the native reservation, Run attempt or controller generation required by that action. |
| Retry a mutation | Match caller, original target, action ID and payload. Reauthorize before returning the recorded outcome. Never resubmit a possibly delivered action against a different selection. |

Discover filesystem and Git evidence outside the SQLite write lock. Compare the expected binding and action preconditions inside the committing transaction. Recheck physical identity before external effects. For an admitted operation whose target disappeared, settle against the original receipt. Keep an uncertain outcome visible until reconciled.

### Work stays with its origin

- Save each Conversation and its queue at one binding. A linked Run starts there with a fresh leader. Capture the origin before creating isolated worktrees. The location of a task, the current branch and the agent's working directory cannot change the owner.
- A Run has a global ID. Resolve short names only within the selected workspace. A Project view may aggregate already authorized results locally. Selecting a result opens its exact workspace. Exclude the shared Git common directory from Run lookup. Separate workspaces can each have a Run named `fix-login`. Two bindings inside Checkout share one short-name namespace. For remote operations use opaque IDs and scope any supported short-name lookup to the authorized binding. Avoid exposing hidden names by allocating remote short names on the Host.
- A multi-repository Run selects Git bindings from its workspace, including the starting binding. Verify the base, isolate concurrent edits and check review, audit and publication separately for each repository. Keep this operation local initially. A single-binding Device cannot read the joint Run. Keep joint results and native context in that Run. Filter links before issuing summaries, cards, notifications or activity counts. Never insert joint output into a single-binding Conversation. Preserve the separately authorized parent-scoped project task protocol. Its selection does not authorize any catalog workspace.
- Resolve an automation against its pinned source and destination at claim and submission. A fresh Conversation uses the authorized destination. Project grouping, current selection and labels have no effect on unattended jobs.
- Keep standalone native panes and managed assignments distinct from ordinary shells. Attach using the exact reservation. A managed worker remains scoped to Run, task and attempt. Keep approval, audit, exact commit and publication checks independent of the picker.

### Remote isolation

The Device registry remains outside work snapshots. Runtime derives the target from the active Host, origin, grant and credential revision. A pairing covers one physical binding. Compare verified scope with that binding before any durable lookup. Never expand a grant to the whole composition or combine separate Device credentials. Apply this filter to secondary roots, shared links, Bot Home, related Run references and counts. For a shell-only request, derive that scope directly from filesystem evidence without opening SQLite. A newly saved workspace needs no new pairing when that evidence is unchanged. Include the root and Git identities in the physical scope, so a replacement Git directory at the same root cannot inherit a pairing.

Apply one target check to lists, counts, search, streams, direct ID lookup, attachments, receipts, decisions, writes and reconnects. Query by owner and ID together. An out-of-scope ID has the same response as an unknown one. Count and paginate **after** applying scope. Recheck before delivery and after waiting for a writer. An authorized detail view cannot make its linked resources visible by association.

A Device paired to Checkout's Web binding receives only resources authorized there. Status alone exposes no catalog paths, sibling names, thread titles or message content. Keep the [pairing capabilities and full-account warning](0004-fleet-server.md#5-client-managed-hosts-and-direct-access). These rules govern Fleet's APIs. A terminal grant permits arbitrary commands as the Host user. Removing access ends the Device's control and leaves live work available to another authorized client.

### Navigate by intent

Use the same destinations in the TUI, Web and future native clients where authorized. Preserve blank chat on bare `fleet`. In wide views, keep the current conversation in the center and show details for the selected item beside it. On narrow terminals open one searchable view at a time. No permanent sidebar is required.

| Entry | What the user can do |
| --- | --- |
| Bots and recent conversations | Return directly to a teammate's Home or a recent thread. Show title, Project if any, workspace, state and last activity. Keep an independent chat one action away. |
| Activity | Find pending decisions first, then unread updates and failures. Preview without marking read. Follow a result back to the exact authorized conversation, Run or attempt. |
| Tasks | Browse external issues and PRs by repository. **Start** opens a draft with the exact repository, item and revision. Revalidate on submission. Viewing an item never starts a Run or authorizes a merge. Keep external items distinct from a Run's internal tasks. |
| Automations | Separate rule settings from [occurrence history](0002-conversations.md#what-orca-means-by-run). Open an occurrence's actual destination. A template fills a draft and creates no schedule. |
| Artifacts | Reach authorized outputs from their producing Run and attempt. Recheck access on open. An output reference grants no directory access. |
| Hosts and devices | Select the Host before resolving any ID. Keep pairing, credential renewal and revocation separate from switching views. |
| Settings | Place shared workspace defaults alongside terminal and Git preferences. List Projects with their own **Repositories and folders** and setup settings. |

These are ways to find existing work. Dedicated integration, template and artifact browsers can ship separately. A Project filter narrows the view. Only opening a target changes where the next message goes.

Follow [RFC 0001](0001-fleet-bots.md#identity-and-scope) for Bots. The form offers a name, role, Host, Agent route and optional Project. **Independent** leaves the Project unset. Show the verified workspace and starting binding before enabling work. A Bot still needs its own authorized association to use Home. One active workspace per Bot can contain several repositories. A Bot's default route grants no additional source access. Changing the preferred Project never moves its Home, context, memory or automation. A rebind requires a fresh generation. Keep Bot provisioning separate from workspace creation.

### Selection and return

- Use `/workspace` for the local picker, `/agents` for participants and `/ps` for terminals. In the workspace picker, group active and resumable sessions by tool on demand. Two Codex sessions retain their distinct owners. Observe a busy turn. Never start a replacement on failed attach.
- In `/resume`, start with **This workspace**, offer **This project** when grouped and **All** for the local profile. Show the source and workspace beside ambiguous names. Previewing or cancelling changes no selection or read marker.
- Validate and subscribe to the new target before leaving the current view. On failure retain the old view, draft and input owner. On success release the old viewer. Never change the process-wide working directory.
- Keep drafts, scroll and focus local to the workspace, binding and thread, including the blank composer. Promote a provisional draft only on the matching save receipt. Tag subscriptions with a per-view generation. A late frame from the first visit to A cannot update the second visit after A → B → A.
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

Use one [action table](../../src/shared/protocol/actions.ts) for method, fields and capability. Deny unknown actions. Derive the caller from the local transport or verified credential. Resolve the object and enclosing binding on the Host. A client-supplied Project, path, tool or session ID can identify a candidate only.

| Resource | Remote rule |
| --- | --- |
| Projects, repositories and folders | Catalog edits, grouping, relocation and the cleanup controls in §8 are local owner actions. The `projects` capability covers the existing task actions and previews on the paired target. It cannot provision a catalog workspace. A new worktree requires its own pairing. |
| File access | Accept an authorized resource and a relative path where the method supports one. `read` covers history. `code` covers supported repository views. Neither grants arbitrary folder browsing or writes. |
| Workspace | Pairing starts with status. Apply each granted capability to the verified target. `--allow-all` includes all pairing capabilities and the Agent policy for that target. Warn before issuing full-account access. |
| Conversation and Run | Apply [grant dependencies](../../src/devices/registry.ts) and [execution policy](../../src/runtime/conversations/access.ts). Check chat, creation, decisions, tool approval, interruption and publication independently. Bind an answer to its pending request and attempt. |
| Session and terminal | The `agents` capability covers configured account operations. A live writer still needs its exact claim. `terminal` controls ordinary shells. A managed pane stays with its assignment. |
| Host | Keep installation-wide effects such as maintenance explicit in the pairing warning. Host operations never imply a right to list other workspace histories. |

Keep `auto` available for unattended work. Evaluate policy when accepting work, starting or resuming the exact session, and applying a pending decision. Leave tool choice to the native agent under the admitted policy. A settings edit cannot silently upgrade a running child. Show pending changes separately. If a resumed session cannot honor the required policy, refuse that resume. No new per-file prompts or project-level approval queue.

### Filesystem operations

For [repository reads](../../src/runtime/orchestration/remote-code.ts), retain exact tracked-file lookup by approved revision and blob. A folder path cannot substitute for a Git object. Scope chat attachments to the owning message and viewer. An attachment conveys no authority over its containing directory.

For Fleet operations on live files, check containment by path component under the verified root. A nested registered root requires its own target. Following a shared folder link requires access to the linked binding. Opening a shell there uses its original owner, even when launched from the linking workspace. Follow a link for a read only if both the path and resolved object are in scope. For creation verify the nearest existing parent and reject dangling links. Rename and removal act on the leaf entry under its verified parent. Check both endpoints of a rename. Bind operations to verified directory handles where paths can change concurrently. Refuse unsafe operations when the platform cannot enforce containment. These rules apply to Fleet's own APIs. They cannot sandbox a full-account shell or native agent.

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
| `workspace_bindings` | Workspace and source foreign keys, primary flag, canonical root, directory identity, kind and retirement time. Git adds per-worktree and common directory evidence and the resolved creation base when provisioned. |
| `workspace_folders` | Unique pair of linking workspace and current plain-folder binding. Keep the folder's single physical owner. Never follow a replacement binding implicitly. |
| `workspace_creations` | Unique request ID, caller, expected catalog generation, payload and outcome. Child rows track each planned allocation and verified result for crash recovery. |
| `conversations`, `runs` | Non-null indexed origin binding. Enforce unique Run short names per workspace using a composite foreign key from the Run's workspace and origin to the binding. |
| `run_sources` | Run and source binding foreign keys, pinned base and checkout evidence per selected Git source. Unique per Run and source. Enforce the same workspace for all selected bindings. |
| `catalog_state` | A profile generation for invalidating selections and creation receipts across Runtime instances on restore. |

Persist the verified main checkout locator separately from the common Git directory. Revalidate its physical identity when opening Main. Store the existing folder owner or create its standalone binding when linking a folder for the first time. Use the existing owner for Bot preferences when Bots land. The optional Project reference is independent of the versioned Bot association. Keep global preferences in the profile and store Project overrides only once.

Binding fields stay immutable except for a one-way retirement timestamp. A retired binding is for local history only. Require exactly one current primary at workspace commit. Use partial unique indexes for one live primary per workspace, one current binding per workspace and source, and one owner per physical target. A target comprises canonical root, directory identity and kind, plus both Git identities for a checkout. Use separate folder and Git indexes so NULLs cannot defeat uniqueness. Check each binding's kind and physical identity against its own source. Compare canonical paths and [filesystem evidence](../../src/store/db/runs/home.ts) together for ordinary opens. Device, inode and birth time help identify a directory when available. A path or inode alone cannot prove continuity after a move.

Commit the initial binding and first durable action together. Insert parent rows before children. Use uniqueness to resolve concurrent discovery and roll back all new rows on failure. Catalog mutations have request IDs and check their expected state. Keep action receipts in the same transaction. Streaming text, terminal output and picker refreshes do no catalog writes.

**Recovery.** Include the catalog, source references and their dependents in one [profile snapshot and restore](../../src/store/db/backups.ts). Validate foreign keys before commit. Generate a new catalog generation in the restore transaction. Check it on selection and before committing a catalog action, even when restored IDs match an old open view. Invalidate cached targets and recheck filesystem evidence. Restored provisioning receipts permit inspection only. Never replay setup or compensate a checkout from a snapshot. Preserve consumed request fences, pause restored chats and revoke restored automation rules. No snapshot recreates a Device grant, writer claim, live child, Git checkout or publication permission. Reconcile surviving terminals against the Daemon.

**Delivery boundary.** This is a target schema. The implementation PRs must supply a lossless transition plan and follow the [numbered, transactional Store upgrade rules](0004-fleet-server.md#in-place-store-upgrades). Do not guess ownership from shared directories, silently discard saved work or introduce permanent fallback lookups. Resolve any unprovable mapping before cutover. This draft authorizes no data reset.

## 8. Workspace cleanup

Open **Cleanup** in `/workspace` to see what Fleet can reclaim and why it keeps other checkouts.

```text
Storefront / Checkout                   Preview only        Last scan 10:00
  Workspace     checkout                Keep                User checkout
  Worker        fix-login / attempt 2   Ready               Integrated · idle 2h
  Bot           update-deps             Keep                Shell still running
```

**Preview** is read-only. Show the exact path, owner, last activity, applicable rule and all blockers in details. **Remove selected** takes a fresh decision on each selected target. Report removed, kept and unresolved outcomes separately. Never turn a preview into a saved list of paths to delete.

### Ownership and defaults

A temporary checkout is a linked Git worktree Fleet allocated for one assignment. Record its ID, creator kind (worker, automation or Bot), owning assignment and attempt, source binding, physical checkout evidence, base and creation time at allocation. Record the final expected tip at completion. Saving a checkout as a workspace permanently excludes it from cleanup. Reuse the Run's assignment records where they already own these facts. An automation or Bot working in an existing directory gains no cleanup rights over it.

| Target | Default treatment |
| --- | --- |
| User workspace, imported directory, main checkout or plain folder | Keep. Offer **Hide** for navigation. Never remove its files through this feature. |
| Completed worker or automation checkout | Eligible after integration and one quiet hour, subject to every check below. |
| Bot checkout | Apply the same checks after integration. Surface seven days of inactivity for review even if integration is unknown. |
| Retained attempt, fork, integration checkout, shared checkout or incomplete ownership record | Keep. Explain the owner or missing evidence. |

Start with **Preview only**. The local owner can enable **Automatic cleanup** per profile and choose eligible creator kinds. Projects may inherit, disable or narrow the profile rule. Pinning a workspace protects every assignment checkout it owns. User-created multi-repository worktrees and shared folders always stay. Record the effective policy revision and the workspace and source grouping revisions at allocation. A change to either invalidates automatic removal for those existing checkouts. This prevents a move from a protected Project to **No project** from enabling deletion. The owner can still remove ready checkouts manually. Manual selection bypasses only scheduling and automatic opt-in.

Measure quiet time from the latest of allocation, completed integration and meaningful use, including the last session release. Record lifecycle events, never output bytes, polling or previews. Unknown timing or a clock reversal defers removal. An optional **Inactive for 30 days** view helps find work to revisit. Age alone never authorizes deletion.

### One decision for preview and execution

Follow the pattern of Orca's [shared evaluator](https://github.com/stablyai/orca/blob/143a9b28/src/shared/workspace-cleanup/workspace-cleanup-evaluation.ts#L182-L232) and [final rechecks](https://github.com/stablyai/orca/blob/143a9b28/src/main/workspaces/cleanup/workspace-cleanup-checked-deletion.ts#L180-L229) as references. Put evidence collection, a pure decision function and single-target removal in `src/runtime/workspaces/cleanup`. Share the integration and cleanliness checks with [task cleanup](../../src/runtime/orchestration/workers.ts). Extract the single-checkout operation before reuse. Calling the whole task command can also remove retained worktrees.

1. Verify the exact checkout, Git identities, assignment and tip. Require a finished assignment. Check that the recorded tip is reachable from the accepted integration ref for that source. For squash or rebase require delivery evidence linking that exact tip to a landed commit reachable there. A branch name, closed PR or agent report is insufficient.
2. Keep dirty, untracked or ignored files, including `.env`. Keep locked worktrees and targets with commits outside the integration proof, nested workspaces, pending reviews, unsaved edits or required removal hooks. Never skip a required hook or run repository scripts unattended. Missing or contradictory evidence means **Keep**.
3. Check outstanding claims, launches, queued work, active Jobs, automation targets, pending decisions and Daemon inventory for that physical target. Orca can classify an [idle shell at a prompt](https://github.com/stablyai/orca/blob/143a9b28/src/main/workspaces/cleanup/workspace-cleanup-terminal-activity.ts#L47-L62) as inactive. Fleet keeps **every live PTY**, even after detach, revocation or screen eviction. An unreachable owner blocks removal. Cleanup never stops a child to make a target eligible.

### Execution and recovery

Acquire exclusive admission for the exact target across Runtime instances. First saves, relocation, task cleanup, assignment launches and terminal creation must participate, including pending Daemon launches on the database-free shell path. Use a Host-local lock keyed by physical identity for that path. If any caller cannot participate, keep the checkout. Serialize restore, policy changes and regrouping with removal. Recheck identity, policy, catalog generation and all blockers under exclusion immediately before removal. A preview expires when the target or its evidence changes. Keep Git and Daemon calls outside SQLite write transactions.

Record a unique action ID, target evidence and pending outcome before the external effect. A pending receipt blocks competing actions until reconciliation. Use only non-forced `git worktree remove` on that verified checkout. Never pass `--retained`, recursively delete a directory or delete a branch.

Fleet admission cannot exclude outside editors. Limit automatic cleanup to private Fleet-managed locations. Recheck ignored files explicitly because Git can remove them even without force. Defer removal on evidence of outside use or weak path identity. Document the remaining race with uncoordinated writes in the local opt-in. Preserve the originating workspace, history, audit and delivery evidence. Record the result and mark just that checkout removed.

After interruption, reconcile the pending receipt against Git registration and physical identity. A reused path or uncertain outcome needs local inspection. Never replay a removal by path. Restore invalidates pending actions and automatic cleanup authority. Require a fresh local opt-in and new evidence. Keep restored checkout records available for inspection only.

### Scheduling

Use the existing [Jobs scheduler](../../src/runtime/jobs/scheduler.ts) for [paced scans](https://github.com/stablyai/orca/blob/143a9b28/src/main/workspaces/cleanup/workspace-cleanup-run-schedule.ts#L6-L34). While enabled, delay the first scheduled scan after startup, scan at most hourly in bounded batches and continue from a saved cursor. **Run now** uses the same policy and single active scan. Show last result and next scheduled scan. Never start a separate service, keep a Host awake or replay missed intervals. Store policy, checkout evidence and receipts in relational tables under §7. Keep reports free of terminal content and secrets.

## 9. Delivery and acceptance

One step per PR. Split a mechanical move from behavior. Report the checks and omitted environments. Document the user-facing command transition before changing a shipped command.

**One cutover for ownership.** Keep P1.1 private to tests until P2. P2 must enforce binding ownership on every reader and writer, including remote observation, direct Run actions, Jobs and repository views. Do not expose a new binding through a client that still selects Runs by shared directory. P4 adds the Web presentation and verifies the complete flow. It cannot postpone authorization.

| Step | Deliverable | Exit criteria |
| --- | --- | --- |
| P0 | Physical discovery | Exercise a folder, a symlink, a subdirectory, missing Git, unborn HEAD, sibling worktrees, another clone and a generated worker checkout. No discovery writes. |
| P1 | Catalog and recovery | Prove fresh creation, concurrent saves, complete rollback, matching snapshot restore, rejection of stale pre-restore edits and no loss of saved work. Save without a Project. Create a checkout while moving its repository between Projects. Ungroup it and remove the Project without changing any binding, file or grant. |
| P1.1 | Local workspace creation behind the ownership cutover | Build Checkout from two repositories with different bases and a shared folder. Exclude one source on a second creation. Interrupt after the first allocation, edit it externally, retry and restore a snapshot. Prove no duplicate, partial publication or lost edit. Verify Main and Last open without allocation. |
| P2 | Resource ownership | Create direct, linked, scheduled and multi-repository work. Verify the original target survives task setup, branch switch and regrouping. Verify sibling denial both within one workspace and across workspaces before rollout. Test two bindings sharing one short-name namespace. Test duplicate submissions, scoped short names, cross-source denial and per-repository evidence. |
| P3 | Local navigation | In a real PTY switch A → B → A with drafts, delayed frames, a pending decision and two instances of the same tool. Check `/resume` filters, focus, exact session, cancellation, failed selection and terminal release. Follow Activity to a Run without marking previews read. Verify an external task draft starts no work. When Bots land, test independent and Project-linked teammates, rebind generations and unchanged Home on regrouping. |
| P3.1 | File and session admission | Exercise a sibling with a common path prefix, nested workspace, link outside the root, missing descendant, swapped parent and mixed-target rename. Test a launch with permission to chat but no permission to create a workspace, an incompatible resume, a stale approval and uninterrupted automatic work. |
| P4 | Server and Web | Test grants and denial on list, direct ID, count, stream, receipt and mutation across sibling checkouts, shared folders and joint Run references. Include rotation and revocation while a writer waits. Start with a shell and no database. Save locally and verify the same PID and epoch after reconnect. |
| P5 | Verified relocation | Exercise rename, copy, root replacement, competing save, active job, pending wake, live PTY, grant change and lost response. A failed transition leaves the original binding intact. No stale action executes at the destination. |
| P6 | Cleanup preview | Use real worktrees and a controlled clock. Cover every target class, pins, ignored secrets, squash with and without proof, idle thresholds and unavailable owners. Prove preview makes no changes. |
| P7 | Single-checkout removal | Race preview with an edit, path reuse, new claim, restore and shell launch before first save. Reattach a detached idle shell from another Device. Interrupt removal on both sides of the Git call. Verify sibling checkouts, branches, history and evidence survive. |
| P8 | Scheduled cleanup | Verify opt-in, project restrictions, regrouping, disable during a scan, concurrent Jobs, bounded restart, manual run and restored snapshots. Show a clean eligible checkout is actually reclaimed. Prove stale or missing authority cannot remove anything. |

Run typecheck, lint and focused offline tests for implementation changes. Include [Store](../../tests/upgrades.test.ts), [Device](../../tests/grants.test.ts), [remote](../../tests/remote.test.ts), [Daemon](../../tests/daemon.test.ts), [Conversation](../../tests/conversations.test.ts), automation, audit and publication checks for the affected paths. Run the full offline suite after the Store and Runtime cutovers.

**Release exercise.** Use the example in §1 with a real phone. Create identically named Runs in Main and Checkout. Pair only to the Web binding in Checkout. Verify that Main, API, Notes and the joint Run cannot be listed or addressed directly. Leave a local agent running on Main while switching views and disconnecting the phone. Confirm that its assignment continues. After the agent finishes, close the browser and Server, wait for Runtime to retire once idle, restart and reattach. Confirm the original shell ID, epoch and PID, unchanged ownership and no duplicate work. Record results without credentials or terminal contents.
