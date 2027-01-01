# Ante Mobile changelog

Refresh the bundled notes with npm run changelog.

## [0.1.1] - 2026-12-12

### Added

- **Duo workspace.** On wider screens, browse projects and inspect files or changes alongside a conversation. Folding hides the inspector without losing your preferred width.
- **Pairing links.** Open `ante-mobile://` invitations directly in Ante Mobile. Scan or paste older invitations inside the app.
- **Connect to Ante Box.** Check the host name and four words before connecting to your Box.
- **Connect from your phone.** Choose Connect to Ante to paste a Desktop invitation, scan a QR code or enter a Box name and code.
- **Look around first.** Open Sessions to debug a duplicate comment, share a filtered inbox or catch a search bug. Run original and patched code, inspect the changed files and undo the patch. These guided examples stay on your device and use no AI.
- **Inference providers.** Choose a model in Settings > Providers. With a Mac, set up accounts in Ante Desktop. With a Box, sign in to Antix or choose an OpenAI or Anthropic subscription or API key where supported. Check the account beside the model before you switch.
- **AI data sharing.** Before you send anything, the app says what goes to your AI provider and asks you to agree. If you choose Not now, you can still read, stop agents and deny requests. Change it in Settings > AI data sharing, where you’ll also find the privacy policy.
- **Open-source licences.** After pairing, open Settings > Open-source licences to read the bundled notices.

### Fixed

- **Files and Changes.** The inspector follows the current session’s working copy. Switching hosts no longer shows cached filenames from the previous computer.
- **Stop.** With several sessions at work, Stop on the moving title opens the list, where you choose which one to stop. A Stop that got no answer no longer makes the next one in that session only seem to work.
- **Review from the conversation.** When a request waits for you, the conversation says so at the top. Tap it to open the request.
- **Approvals.** The oldest request comes first, so a new one no longer moves the others under your finger.
- **Changes.** The button no longer offers Publish Branch, Sync or Create PR, which only your desktop can do.
- **Commit message.** It is still there when you close the changes and open them again.
- **Drafts.** Disconnect saves an unsent draft first. If this iPhone cannot save it, you stay connected and Ante says why.
- **App lock.** An alert that appears while Ante is covered or locked stays under the cover.
- **Attached files.** Copies of files and photos you attached no longer stay on this phone: they go at the latest when Ante next opens or when you forget a desktop.
- **New worktree.** The option is gone: the desktop never accepted it from a phone. Existing worktrees can still be chosen.
- **Message delivery.** Ante rechecks held messages after reconnecting and keeps delivery warnings clear of other controls.
- **Session controls.** Stop stays hidden when the connected host reports that it cannot cancel a session.
- **App lock.** Opening a link or a notification no longer takes the lock down, and it now covers a screen that was already open, such as Settings. If something goes wrong while Ante is locked, it stays locked and shows no details until you unlock it. After five minutes away it now always locks, even if the phone paused Ante the moment you left. The phone also asks for Face ID or your passcode if it can’t tell whether one is set up.
- **Drafts.** Text you haven't sent stays when you leave a conversation or close the app. If the iPhone's storage fails for a moment, Ante tries again by itself, tells you if that goes on, and never writes over a draft it could not read. A message that fails to send, or whose reply is lost, is kept apart above the field with its own quote and attachments, and is never mixed into what you write next. Send it again as it was, or put it back into the field. It goes away by itself once Ante learns your desktop has it, also when the reply comes after Ante stopped waiting, and says it wasn’t sent once Ante learns it never ran, even after Ante was closed. A message your desktop has only on its way stays until your desktop takes or refuses it, and an answer about an earlier try no longer says a later one never ran. One that may have arrived goes again only under the ID it first went out with; if it can’t, its card says why and offers only Put in message. The same message typed again goes as its card’s Send again would; next to a card that can’t go again as it was, it is a new message and the card stays. Past two kept messages, the rest open in a list. While a question shows, all of them do, so the question stays on screen. The list never shows over the app lock.
- **Follow-ups on a Box.** While an agent is working on an Ante Box, Send and Send again wait for it instead of failing. Large attachments get enough time on a slow connection.
- **Approvals.** Ante Box and Ante Desktop before 0.17.8 can leave out part of a request, for a tool or for an action in Ante. The phone now asks you to update the Box or Desktop instead of approving there. You can still deny the request. These Desktop versions can also shorten it on the Mac, so update before approving there. Approve also stays hidden while the phone waits to hear from the computer, or if the phone can’t show the whole request. When only your Mac can decide, the phone says why, such as text that looks like a password.
- **Box wording.** Pairing says where to find a Box’s security words, and approvals no longer send you to a Mac.
- **Box features.** Rename, Archive, Changes, file search and access modes no longer appear on a host that doesn't offer them.
- **Provider keys.** If a provider refuses an API key, Ante shows why. An account’s label can’t be changed while its key is being saved, so the label saved is the one you see.
- **Pairing.** Ante refuses a reply from a different computer than the one you checked, and shows computer names without hidden characters.
- **Model and permissions.** A message, an answer or a resume now waits for a model or permissions change you just made. An answer or a resume doesn’t wait for a large message still being sent. If your desktop refuses the change or doesn’t confirm it, nothing is sent and your text stays, with the reason. Changes go one at a time, in the order you made them, and a message runs with the model and permissions shown when you tapped Send; a change made after that goes after it. Each message also tells Ante Desktop 0.17.8 or later the permissions it showed, so it never runs with more. A refused change shows what the desktop has again. Once your desktop has made a change, the next list it sends with that conversation in it shows its own setting, even if it was changed on the desktop meanwhile, also after you leave the conversation and in an Ante’s chat. An Ante’s chat and the model sheet show the same model and permissions. A change whose outcome your desktop can’t tell is sent again rather than holding back every message. One left unconfirmed while you made another change goes again at once, and a refusal after that is told. Leaving the conversation sends a waiting change at once. A change that isn’t confirmed yet stays on screen when you come back. Pairing again drops changes left from before, and nothing that waited for them is sent.
- **Questions.** An answer can’t be changed while it is being sent, so what you see is what your desktop gets. Answers you gave to earlier steps, and the step you were on, stay when you leave the conversation and come back to the same question. A different question under the same ID starts empty, and an answer goes only to the question it was given for, also while it waits for a model or permissions change. The same question sent again with its details in another order keeps your answers. A late update no longer brings back an earlier question, and an update with only an error, or a refresh that failed, no longer hides one. The same question asked again after it went gets its own answer, and keeping a timed question open works each time it is asked. Forgetting the desktop erases them.
- **Dictation.** Once you tap Finish, the words go into the draft you spoke them for, even if you leave the conversation or switch apps while Ante writes them down. Cancel still drops them, and a recording still running when you switch apps stops as before. The recording is deleted afterwards. Closing dictation while it is still starting no longer leaves the microphone on, and words that arrive after the draft changed elsewhere go at its end rather than over it.
- **Replies to an Ante.** The message you reply to stays quoted with your draft when you leave the chat or close the app. A message that failed to send keeps its own quote, apart from your next reply. Sending it again is recognised as the same message.
- **Attachments in drafts.** Photos and files you haven’t sent are still not kept once iOS closes Ante, but the draft now says how many to add again, even a draft with only files. Ante saves only how many there were, never their contents.
- **Attachment limit.** Picking more files or photos than fit in a message adds none of them and says how many more fit, instead of quietly leaving some out.
- **Workspace.** Projects and Antes can’t be ticked or unticked while Save is saving, so what you saved is what you see.
- **Project backgrounds.** Removing a photo while a new one is being prepared, or picking another, keeps your latest choice. A photo picked for one project no longer lands on another if the screen switched meanwhile, and one picked just as the sheet closes is kept.
- **Connection.** When your desktop answers but the phone can’t save the workspace, Ante stays connected, says the phone couldn’t save it, in chats too, and tries again. The workspace your desktop sent shows once it is saved, even if it is the one saved before.
- **“Not confirmed” versus “not sent”.** When the reply to an answer, a stop, a rename, an archive, a stage, a commit or a suggested reply is lost, Ante now says it may have happened and to check, instead of saying it failed. This includes Archive and Rename in a session’s menu, and Continue in a new session. It says it failed only when your desktop refused it, or was too busy to take it on the first try.
- **Suggested replies.** A suggested reply your desktop refuses, or says never ran, is no longer left ticked: you can pick one again. Two quick picks send only one, in an Ante’s chat on iOS too, and each new card takes its own pick. The same reply on two cards goes as two messages.
- **Settings.** Open after starting, the Antes-only layout, appearance, notifications, tool calls and the default model and permissions are saved before they change on screen. If the phone can’t save one, nothing changes and Ante says so; Antes only then leaves Settings open and the app where it was. The app lock setting Ante writes on first launch can no longer overwrite a change you make right after.
- **Messages that may have arrived.** A message whose reply was lost is kept above the field, saying it may already have arrived, wherever you open it next, even after Ante was closed or when it failed behind another screen. One that Ante was closed on before it went out says it wasn’t sent.
- **Starting a session.** A new session opens even if the fade before it was cut short, instead of the send never finishing.
- **Attention.** An item you acknowledged no longer comes back as unread when an older update arrives late. If the acknowledgement fails, it shows as unread again.
- **Ante accounts.** The model sheet no longer says switching an Ante’s account opens a new chat, since an Ante keeps one chat. Change its account on your desktop.

## [0.1.0] - 2026-11-13

The first Ante Mobile release: a phone companion for Ante Desktop, on TestFlight. Build 1 went up on
2026-11-12; every build since is listed in the release ledger. The app started as the in-tree phone app of the
open-source app Ante Desktop grew from, and moved here on 2026-11-12.

### Added

- **Pair with Ante Desktop.** Scan the pairing code on your Mac to browse projects and conversations, start and continue
  sessions, follow streamed replies and see code changes. The pairing card shows a four-word fingerprint phrase to
  compare with the desktop, and a warning that a paired phone can run commands as you on your Mac.
- **Ante identity and name.** The app is Ante, with Ante icons, a pixel Ante mark on the connect screen, a falling crowd
  of pixel Antes, and an Ante Studio "materializing mark" that re-forms under your finger (it holds still with Reduce
  Motion on).
- **A new connect screen.** "Ghost in your shell." copy, a field of tiny pixel Antigma logos that scatter from a touch, and
  how to get Ante Desktop: during the private preview, ask the maintainer who invited you for the desktop package,
  install it on your Mac, then pair.
- **Chief Ante and the operator link.** Over Tailscale, chat with your chief Ante, see an Attention inbox, approve or
  decline requests with Face ID, and read an Activity log. Local alerts tell you when an agent needs you or finishes.
- **App lock.** Face ID with a five-minute rule and a privacy cover when the app is in the background.
- **A permissions picker.** Choose Supervised, Auto-accept edits or Auto for a session. Full access stays on the desktop.
- **Pixel identities.** Antes show the same pixel avatar as on the desktop.
- **"Not available with this desktop."** Screens a paired desktop does not support say so, and a read-only "What this phone
  may do" page lists what a phone is allowed.
- **What's new.** Settings > What's new shows this changelog and the version your paired desktop runs, with a pixel
  "new" badge on the Settings row when the app has updated since you last looked.

### Changed

- A phone can start and steer sessions up to Auto mode, never full access, and only supervised in Ante and chief chats and
  outside the projects the desktop lists. Deleting, pushing, opening pull requests and syncing are desktop-only.
- Phone turns on Ante and chief conversations need Tailscale; a phone on the local network sees ordinary sessions only.
- Agents are called Antes throughout the app. Old phone links and notification taps still open.
- **Getting Ante Desktop during the private preview.** The connect screen no longer offers a tap-to-copy install
  command: the hosted installer it fetched is not available while Ante Desktop is in private preview. It now says to
  ask the maintainer who invited you for the desktop package, install it on your Mac, then come back to pair. Connect to
  desktop and Paste a pairing link are unchanged.

### Fixed

- Touching the connect screen's materializing mark or logo field in an unusual way no longer crashes the app.
- Build numbers are real: every upload follows the release's build number instead of always being build 1.
- Face ID fails closed when approving a request.
- **Forgetting a desktop.** Ante checks whether it could finish erasing this desktop's saved data.
  It retries unfinished erases and tells you if older data could not be assigned to a desktop.
