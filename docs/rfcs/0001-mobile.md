# RFC 0001 · Mobile chat and attachment study

[Back to Fleet Bots](0001-fleet-bots.md) · Design for review only · No change to the installed web client

**One control, one question.** The plus button answers “What do I want to attach?” The recipient control answers “Who gets this message?” The arrow answers “Am I ready to send it?” The room stays open through all three steps.

![Mobile study showing a room, the attachment sheet opened by plus, and the recipient sheet opened by tapping Lin](mobile-study.png)

Left to right, a room, **Add to message** and **Send to**. The latter two are alternatives. Selecting a file does not advance to recipient selection. Names, messages and PRs are fixtures.

## Why change the current interaction?

In [#239](https://github.com/gtchaos/coding-fleet/pull/239), [openExtras](../../src/remote/web/team.js) can show Photos and Files under “Send to”. The options look like destinations. The header opens another member's Run and the composer changes the target. First contact can also navigate away. In the proposal the room owns navigation and scroll. A member owns a delivery target. Choosing a target has no navigation side effect.

Use the Runtime's [room identity and membership](0001-fleet-bots.md#room-membership) for the URL, title and roster. Keep the selected recipient separate from the room and from the member being inspected. Require both `chat` and `create` to create a room or confirm a new member. Selecting a draft makes no membership change. Opening a new room from Home needs confirmation and starts with no copied history or attachments. A client without Bot support leaves the draft unsent.

## Pages and visual hierarchy

| Surface | Visible at rest | On demand |
| --- | --- | --- |
| Chats | Title, recent conversations with one preview line, unread or needs-you marker | Search, new chat, Home or room. No onboarding step for existing users. |
| Conversation | Back, one-line title, quiet workspace name, details menu, transcript and one composer | Details contains participants, earlier member history, decisions and applicable review actions. Inspecting a member never retargets a draft. |
| Activity | Decisions and blocked work first, then active work. A quiet empty state. | Open the exact question, decision or result, with or without a Run. Return restores the previous list position. |
| More | Available tools and host controls only | Code, hosts and terminal retain existing grants. No separate always-visible Bots or attachments tab. |
| Code and Files | Repository, file name, line numbers and content | Revisions and actions only where applicable. GitHub PR, files and checks remain ordinary HTTPS destinations. |

Keep [automatic memory](0001-memory.md) out of the normal chat flow. No approval sheet or Activity item for a learned preference. If a paired device has explicit permission to contribute, disclose that scope in Home details. Never list the saved notes or their sources on Remote.

Use the system typeface, a neutral canvas, one subdued surface for the person's message and unboxed agent prose. Align agent text with the reading margin. The byline combines the product mark, Bot name and quiet time. A timestamp or color alone never conveys a required decision. Use a single accent for action and selection. No permanent “Live” badge in a healthy chat. Show loss of connectivity or stale state where it changes what the user can do.

Start with 16 px page insets, 4/8/12/16/24 px spacing, 15–16 px body, 13 px metadata and a 16 px editable field. Controls have at least a 44 × 44 CSS pixel hit area. Support system light and dark appearance, safe areas, increased text and long names. Truncate only when a full label remains available. Check contrast and focus in each theme. These values adapt [Orca's theme](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/mobile/src/theme/mobile-theme.ts#L278-L338).

## Activity across workspaces

In 1D, show one Activity list for the paired host. Label each row with its workspace and Bot. Check each workspace's own grant before including even a count or preview, and check again when opening a row. A revoked workspace disappears without changing the target of a draft. Opening a result does not approve anything. The composer still addresses one workspace at a time.

When offline show **Last connected** with the time, not an empty inbox. After reconnect refresh from authorized orchestration state, including unanswered chat questions, decisions, completed work and work held by Pause or a [budget](0001-fleet-bots.md#phone-work-and-limits). Distinguish **Queued · waiting for a slot** from **Daily limit reached**. Show the limit and reset time. A generic push is a hint; losing one must not hide a decision or result.

**Locked-phone test.** With the terminal closed and the gateway running as a login service, start work on two Bots in separately granted workspaces, then lock the phone. Expect one notice for a question in a chat with no Run and one for a finished Run. Fill a concurrency slot and verify the next objective waits without pausing the Bot. Exhaust one Bot's daily budget: expect one notice, no new calls for that Bot and no lost input. Drop a push, reconnect and find the item in Activity. Revoke one workspace and verify that its rows, counts and deep links no longer disclose anything.

## Attach something

The web client should borrow [Orca's add sheet](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/mobile/src/session/native-chat/composer/attachments/MobileNativeChatComposerAttachButton.tsx) and the division between [image](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/mobile/src/files/attachments/mobile-image-source-picker.ts) and [file selection](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/mobile/src/files/attachments/mobile-file-source-picker.ts). Keep a single vertical list with full-width rows and a close control. Show only supported actions.

| Action | Result | Safe exit |
| --- | --- | --- |
| **Photos** | Request the OS image picker with multi-selection. | Cancel returns to exactly the previous draft. |
| **Take photo** | Prefer the rear camera via the web capture hint where useful. | When capture is unavailable use the system chooser. Hide a redundant camera row where the browser already offers the same actions. |
| **Files** | Request the OS document picker, including accessible cloud drives. | Cancel or failed provider access preserves earlier selections. Local files and repository references stay separate. |
| Tap an attachment | Open an image preview or file name, type and size. Offer **Remove attachment**. | Close keeps it. Removing it affects only this draft. Never evaluate an uploaded HTML or SVG document. |

Invoke the native chooser directly during the tap. Do not await the dismiss animation and lose browser user activation. Browsers control [capture behavior](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/capture). Orca uses native APIs. Fleet Remote is mobile web and cannot guarantee the same OS sheet, camera or HEIC conversion. Treat unsupported image formats as files with an explicit label or offer conversion with consent. Never promise vision support without an adapter capability.

Retain the existing [six-file, 8 MiB total limit](../../src/shared/protocol/actions.ts). Validate the complete added batch. On failure keep earlier files, show the reason and leave the sheet dismissible. Show a compact strip only when it has items. Opening a picker, choosing an item or closing a preview sends no bytes. When a picker returns, recheck the device, workspace ID and applicable generation, room or chat ID, membership revision, recipient kind and ID, and conversation generation against the originating draft. A stale selection is never applied to another draft. Revoke temporary preview URLs when no longer needed.

## Pick one recipient

Tap the name beside **＋** to see **Send to**. Type a leading `@` to filter the same candidates without dismissing the keyboard. Rows use the actual product mark, Bot or agent name, underlying agent when different, and a checkmark on the active row. Show availability only when it affects selection. If two rows look alike supply a distinct handle or scope. Never guess. A Bot's name supplies identity. The icon identifies its configured agent for this conversation.

Use the [same mark mapping as Orca Mobile](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/mobile/src/components/icons/MobileAgentIcon.tsx). Codex uses the OpenAI knot, Claude Code the Claude mark, and Antigravity its multicolor mark. Size the artwork optically within the same slot. Use verified local assets and accessible text. For an unknown tool use its full name without a fabricated logo. No remote icon lookup or additional tracking. The proposal calls for a platform-style single-selection sheet. The browser owns the OS photo and file controls. A custom web sheet does not become a native iOS control.

| Situation | Expected behavior |
| --- | --- |
| Lin's draft holds a photo. I tap Mina. | Restore only Mina's draft. Returning to Lin restores her text and photo. No automatic move, upload or new Run. |
| I type a leading mention while another draft already holds content. | Resolve only a single unambiguous target. If applying the typed body would transfer attachments or replace a nonempty destination, preserve the draft and require an explicit choice. |
| A member joins or changes account while I type. | Preserve the selected ID, selection range and draft. If the route is unavailable, disable Send and explain. Never default to the first row. |
| I inspect Mina's history from details while composing to Lin. | Keep Lin selected. Closing details restores the same scroll anchor and keyboard focus. |
| Mina delivers a PR. | Normal messages stay in chat. Show **Follow up on this PR** for the exact Run and **Start work** with base and fresh-session preview for callers with create and chat grants. Preserve a stale draft for explicit retargeting. |
| I open a previous PR after starting a new Run. | Preview first. An explicit follow-up opens a separate draft labelled with that Run and PR. Returning to Home restores its chat draft. |
| A [merge attempt](0002-conversations.md#publication-and-merge) fails or loses its reply. | Show **Merge rejected** with the next action or **Merge unconfirmed** with **Check on GitHub**. Show author notification status separately. Reconnecting never resubmits the merge. |
| A rule posts a result. | Label the rule and execution Chat. Show a passive card with a link only if authorized. Keep the composer and selection unchanged. |
| Lin comments on Mina’s PR. | Label the reply **Second opinion**. Show **Required review** and its status on Mina’s Run. |
| I send to a new member. | Commit the Conversation binding only on Send. Reject an old draft if the member left and rejoined before the first send. Preserve the room URL and history entry, keyboard and visible transcript. Back still goes to Chats. |
| The first member leaves or its Run is archived. | Keep the same room URL, title and other members. Refresh the authorized timeline. Disable Send if the selected binding retired. An empty room stays readable within the caller’s grants. |
| A reset or rebind happens while I am offline. | Keep the old draft separate. Check any pending receipt in its original scope. Never silently transfer content to a replacement generation. |
| A teammate asks for another agent in its reply. | Render text. Only a human selection can start a Bot delivery. |

## Motion and delivery

The measurements below are initial design targets adapted from Orca's [motion roles](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/mobile/src/components/motion/motion-roles.ts), [sheet timing](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/mobile/src/components/motion/sheet-motion-values.ts), [content resizing](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/mobile/src/components/motion/content-resize-motion.ts) and [scroll ownership](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/mobile/src/session/native-chat/transcript/viewport/mobile-native-chat-scroll-motion.ts). Measure on hardware before treating them as settled.

| Transition | Behavior |
| --- | --- |
| Open or dismiss sheet | Rise from the bottom, 480 ms in and 300 ms out with `cubic-bezier(.32,.72,0,1)`. A new gesture interrupts from the current position. Dismiss via close, backdrop, Back or Escape. No bounce. |
| Select recipient or change send state | Cross-fade the in-place control in 150 ms. Keep the arrow's footprint fixed. Delay the busy spinner until 300 ms. Prevent a second submit immediately. |
| Attachment strip and multiline growth | Resize within 250 ms. Apply the keyboard viewport inset once. Follow the bottom only for a reader already there. |
| Send and stream | One local row keyed by request ID reconciles to one persisted message ID. Pending, queued, claimed, blocked and failed all use that row. Streaming updates existing text. Never replay entrance animation on reconnect. |
| Read earlier history | Preserve the first visible message and offset through inserts, inline media sizing and older-page loads. Do not write scroll during touch or momentum. Offer jump to latest when parked. |
| Reduce Motion | No travel, scale or animated height. Swap in place or use a short opacity transition, at most 200 ms. Screen reader focus returns to the invoking control. Announce state changes once. |

A receipt confirms acceptance. Completion is a separate event. Order committed messages by the server projection. Keep the opaque pagination cursor scoped to the current room and audience. Refresh on a membership change and remove newly inaccessible rows, previews and pending details. A lost response offers **Check delivery** on the same row. Retry only with the same identity, target, body and bytes. After reload the browser may have text without files. Disable incomplete retries and require a receipt check before starting a separate draft. Definite refusal leaves an editable draft. Offline attachments and first joins stay unsent. Text-only offline queueing still requires explicit consent.

## Prototype and review gate

The image above records a local browser study. It uses fixture messages, local file objects and simulated delivery. Product changes require separate PRs. The visual study explores menu hierarchy, theme, attachment preview and recipient switches. It does not demonstrate real iOS animations, network delivery, provider authorization or production navigation.

- Rehearse at 320, 390 and 430 px widths in both themes, with large text and reduced motion. Keep the send control reachable and the active recipient legible. Check keyboard-only navigation, VoiceOver labels, focus trap, Back and dismissal.
- On iOS Safari and Android Chrome, test library, camera, cloud file, cancel, repeated selections, oversize batches, keyboard open during selection, app backgrounding, rotating mid-picker and a route disappearing mid-draft.
- Verify one thumb tap produces one action. Check a sub-300 ms response, a slow upload, a rejected upload, lost receipt, reload, duplicate stream frame and an interrupted sheet. No provider request on picker open. No misdelivery after switching recipients, removing the first member, revoking a device, resetting Home or replacing a workspace. Verify that a missing capability leaves the draft unsent and never creates a different recipient.
- Review all existing pages before rollout. Remove a status, avatar, action or menu row if it duplicates another affordance without a distinct purpose. Screens outside this study still need separate visual acceptance.

The illustration uses OpenAI and Claude paths from [Orca's icon component](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/mobile/src/components/icons/AgentIcons.tsx) under its [MIT notice](../../src/store/db/ORCA-LICENSE), and the [Antigravity product mark](https://antigravity.google/assets/image/antigravity-logo.png). Product marks belong to their respective owners.
