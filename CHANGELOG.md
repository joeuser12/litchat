# Changelog

What changed in each Lit Chat release, newest first. The section for a version is
published as the body of its [GitHub release](https://github.com/joeuser12/litchat/releases),
so keep the heading format `## [x.y.z] - YYYY-MM-DD`.

Versions before 0.9.0 are not listed here; see the [tags](https://github.com/joeuser12/litchat/tags).

## [0.9.39] - 2026-12-23

### Fixed
- **View Logs, Manage Rooms, Stories and New Profile open again.** In the 0.9.38 downloads these
  windows came up empty, because one of the hardening settings new in that release also stopped
  the app from reading its own pages. Chat itself was not affected. That one setting is back to
  what it was in 0.9.36; the rest of the hardening in 0.9.38 stays.

## [0.9.38] - 2026-12-23

### Security
- **Strangers can no longer learn your IP address by sending you a link.** Lit Chat used to fetch a
  link's preview and load a linked image as soon as a private message arrived, which told the
  sender's chosen server where you are. Now this happens on its own only in private chats with
  people you have written to; for anyone else you see a "Load preview" or "Load image" button.
  Change it under ☰ → Load Links and Images in Private Chats (Always, Only from People I Have
  Written To, Never Automatically). Photos shared through picpub.art still show as before.
- **Link previews give away less and can reach less.** They no longer name Lit Chat to the sites
  they come from, can no longer be pointed at your own computer or network in ways that slipped
  through before, and the preview picture can no longer make the chat page open a Literotica
  address (such as one that logs you out).
- **Links to other sites open in their own session.** A link to a site other than Literotica now
  opens in a window whose session is kept only in memory, so those sites never share storage with
  your chat login.
- **Photos and videos no longer reveal where they were taken.** Before a photo or video is sent,
  Lit Chat now removes the hidden details phones and cameras store in it: the location, the
  camera make and model, the time it was taken, editing software, comments and embedded
  thumbnails. The picture itself is not changed, and it still shows the right way up. HEIC and
  AVIF photos, and video formats other than MP4 and MOV, can't be cleaned this way, so Lit Chat
  says so instead of sending them; save or export the photo as JPEG and send that.
- **The Chat Logs, Rooms, Stories and New Profile windows can no longer be sent to another page.**
  A link dropped onto one of them, or a redirect, could load a web page in that window, and that
  page could then use the window's functions: in Chat Logs, read and delete your logs. These
  windows now stay on their own page, and links in them open in a link window as before.
- **Pages get only the browser permissions the chat needs.** Literotica pages were allowed
  everything except notifications, camera and microphone. Now every page may go fullscreen, copy to
  the clipboard and lock the pointer, Literotica's own pages may also read the clipboard, and
  everything else, including screen sharing, location and opening other apps, is refused.
- **Chat functions go only to the real chat page.** Lit Chat now gives its chat functions only to
  the chat at `https://chat.literotica.com`, never to a plain-http page claiming to be the chat.
- **Messages are read strictly by their structure.** A message hidden inside another one, or a
  fake sender, type, text or timestamp tucked into a message, can no longer pass for the real thing
  in your logs, notifications or away replies.
- **The away reply can no longer be steered by a private message** that pretends to be
  instructions to the language model.
- **Lit Chat answers other copies of itself only when it should.** The hidden hello that lets two
  copies of Lit Chat recognise each other was answered every time, in any kind of message, so
  someone could make your app send messages over and over. It now answers only a private message,
  and only once per person per session.
- **Limits on what the chat page can ask of the app.** The chat page can no longer make Lit Chat
  hold an unlimited amount of upload data in memory, save something other than a small picture as
  a photo thumbnail, or flood `page-errors.log`.
- **Updated Electron from 43.1 to 45.8.** Lit Chat was still on the first Electron 43 release,
  which has since had a dozen security fixes, and Electron 43 stops getting fixes on 5 January
  2027. The auto-updater was updated too, and it now handles redirects and its download cache
  more safely.
- **Hardened the packaged app.** Lit Chat now ignores settings that could make it run other code at
  start-up, such as ELECTRON_RUN_AS_NODE, NODE_OPTIONS and --inspect, and it only loads its own
  bundled code.

### Fixed
- **Opening a private chat no longer freezes Lit Chat on a large chat history.** Finding the earlier
  messages with one person used to read every chat log, so with a long history the app stopped for a
  few seconds each time a private tab or the gallery opened. Lit Chat now keeps a small index of
  private messages (`logs/dm-index.json`, safe to delete) and reads only that person's messages.
- **Deleting one message in Chat Logs deletes only that message.** Messages that arrived together and
  started with the same text were all deleted when you deleted one of them.
- **A crash while saving can no longer empty your ignore list, watch list or notes.** These files are
  now saved in a way that leaves the old copy in place until the new one is complete. If one of them
  is ever damaged, Lit Chat keeps a copy of it and tells you at startup instead of starting over with
  an empty list.
- **Ignore works from the moment the chat opens.** Messages that arrived just after the page loaded
  could show even when their sender was ignored, and if the page wasn't ready in time, ignore was off
  until the next reload. If ignore ever fails to start, Lit Chat now says so in `page-errors.log`.
- **Ignored users' old private messages are hidden too.** The earlier messages Lit Chat shows when you
  open a private tab now leave out lines from people you ignore, and ignoring someone hides them
  straight away.
- **Messages delivered while you were offline no longer trigger away replies** when you log in.
- **Notifications show `<`, `>` and `&` in a message as typed,** instead of formatting the text or
  showing nothing.
- **Updates keep working after a broken release build.** A release is now published only when every
  platform built and its update files are all there. Before, a failed build could still publish a
  release, and installed copies then quietly stopped finding updates.
- **Restarting from the Linux AppImage works.** Switching profile or turning Low Memory Mode on or off
  closed the AppImage without starting it again.
- **One update download, however many profiles are open.** Each open profile used to check for and
  download the same update. Now one does, and another takes over if it closes.
- Failed update checks are written to `page-errors.log` (once a day per problem), and the menu says
  the last check failed, instead of failing without a word.
- Copying a link or image address can no longer fail silently: if the system clipboard refuses the
  copy, the error is logged.
- Link previews for pages with certain non-English characters before the title showed a garbled
  title.

### Changed
- **Lit Chat now needs macOS 13 (Ventura) or later.** The new Electron no longer runs on
  macOS 12. On macOS 12, stay on Lit Chat 0.9.36. Windows and Linux are not affected.
- **Away replies have overall limits.** One fixed reply per person (even from another room), at most
  25 replies per person and 60 an hour in total, a few seconds apart. Replies written by a language
  model are kept to one short line.
- **A burst of private messages shows at most 5 notifications a minute;** the rest are summed up in
  one "More private messages" notification.

### Added
- **macOS and the Windows portable version now say when an update is out.** They can't update
  themselves, so Lit Chat tells you once about each new version and offers to open the releases page.
  The menu shows the new version too.

## [0.9.37] - 2026-12-23

### Security
- Fixed a way another chat user could fake messages with a crafted link sent in a private message.
  A message that looked like it came from someone else could show up in your notifications and
  chat logs, and with an away reply turned on Lit Chat would answer that person. Lit Chat now reads
  messages only from the chat's own connection to Literotica.

## [0.9.36] - 2026-12-05

### Fixed
- **macOS no longer asks for microphone access.** Lit Chat was letting literotica.com pages use the
  microphone and camera, so macOS asked the user for permission. The app doesn't need either, so it
  now refuses them for every page. Each refused request is written to `page-errors.log` with the page
  that asked.

## [0.9.35] - 2026-12-04

### Added
- **Private messages show which room they came from.** A private chat tab now reads
  "@nick (room)", and the notification says "DM from nick (room)". If the same person messages you
  from two different rooms, the two tabs are now easy to tell apart.

## [0.9.34] - 2026-12-02

### Added
- **Watched users stand out in the user list.** Anyone on your watch list now has a gold-tinted row,
  a gold bar on the left and their name in bold gold in every room's user list. Light themes use a
  darker amber. Watching or unwatching someone updates the list straight away.

## [0.9.33] - 2026-10-11

### Fixed
- **Notifications on Windows.** Windows could silently drop Lit Chat's notifications because the app
  didn't identify itself the way Windows requires. The portable version now also adds a
  "Lit Chat (portable)" entry to the Start menu, which Windows needs before it shows its notifications.
- **The Away button now clearly shows when Away is on:** it turns solid pink. Before, the themes hid
  the highlight and only the text turned bold.

### Added
- **Send Test Notification** in the menu, to check that notifications work. If Windows refuses one,
  it says so, and the reason is written to `page-errors.log`.

## [0.9.32] - 2026-10-06

### Fixed
- **Opening a highlighted web address in your own profile editor** (the toolbar's Profile button).
  The open options from 0.9.31 only appeared on public profiles, not in the editor's text fields.
- **"Open This Page in Browser" no longer appears on pages that need Lit Chat's login,** such as the
  profile editor. Your web browser isn't logged in to Literotica, so those pages only showed an
  "You are not authorized" error and then the login page.

## [0.9.31] - 2026-10-05

### Fixed
- **Opening a highlighted web address.** Profiles often show addresses as plain text rather than
  links. Selecting one and right-clicking now offers to open that address in your browser or in a new
  window, where before the only choice was opening the profile page itself.

### Added
- If the toolbar buttons (Rooms, Logs, My Profile…) can't be added, the reason is written to
  `page-errors.log` in the profile folder, so it can be sent along with a bug report.

## [0.9.30] - 2026-09-28

### Changed
- **The green dot for other Lit Chat users is gone.** It confused people, and older versions could
  show it for people not using the app. Lit Chat still recognises other users behind the scenes; the
  list of who uses it is cleared once and rebuilds itself as you chat.

### Fixed
- **Favourite rooms that had been deleted are created again.** The site removes empty rooms daily,
  so an auto-join room could be missing and fail to join. Lit Chat now creates it, the same way the
  room panel's "Start a New Chat Room" box does.
- Joining a room right after opening the Rooms window could fail.

## [0.9.29] - 2026-09-27

### Security
- Fixed three ways other chat users could cause harm with a crafted message or link: running code
  in the Chat Logs window, freezing the app through a link preview, and making the app fetch pages
  from your local network.
- Pages opened from chat links no longer get camera, microphone or location access, and only web
  links open.

### Added
- **Straight into the chat:** the "Enter Chat As" page is skipped at startup.
- **What's New** in the menu and in the update dialog opens the release notes.

### Fixed
- No more burst of "Now online", "joined" and keyword notifications at startup or when rejoining
  a room, and no notifications for a DM you are already reading.
- A watched user is only reported offline once they have left all your rooms.
- Rejoining a room no longer logs its recent history a second time.
- Ctrl+R in a Stories or link window no longer reloads the chat.
- Joining a room no longer hides other dialogs, and join errors (banned, room full) are shown.
- "Delete all" in Chat Logs could delete the previously viewed user's logs.
- The login form that sometimes appears at startup is retried automatically.
- Settings survive a crash while saving; a damaged settings file is kept as a backup.
- The LLM away-reply is paced, so two users in away mode can't keep replying to each other.
- Link previews show `&`, quotes and dashes correctly.
- Less disk and CPU work in busy chats, and large uploads use half the memory (now capped at 300 MB).

## [0.9.28] - 2026-09-24

### Fixed
- **The first auto-join room was often missing after startup.** When the chat reconnects while
  starting up, the first room's join ran before the connection was back and gave up. Auto-join now
  waits until the chat is connected, and a room that still fails to join gets one more try.

## [0.9.27] - 2026-09-23

### Added
- **Stories button** in the toolbar, after Away. It opens a Stories window with a card for each
  story (summary, tags, rating, length), from the story index at stories.picpub.art, which covers
  Literotica and AO3. What it shows depends on the tab you're in: random stories from the room's
  Literotica category, stories matching the room's name when the room has no category, or random
  stories from every category in the lobby and private chats. From there you can search, pick a
  category, or use **More like this** on a card. Click a card to read the story in the same window;
  **← Results** or Esc takes you back to the list where you left it.

## [0.9.26] - 2026-09-23

### Fixed
- **Messages stopped showing in the chat window until a restart.** A single error while showing
  one message made Candy stop showing all later ones, in every room and private chat, while the log
  kept recording them. The chat window now keeps working after such an error.

### Added
- Errors like this are written to `page-errors.log` in the profile folder, so they can be sent
  along with a bug report.

## [0.9.25] - 2026-09-22

### Fixed
- **Rooms button shows one room chooser.** Candy's own "Choose a room" popup used to open behind
  Lit Chat's Rooms window, and flashed up when joining a room from it. It no longer appears.

## [0.9.24] - 2026-09-20

### Fixed
- **A failed photo upload says why.** It used to end with just "fetch failed". It now says Lit Chat
  could not reach PicPub, gives the underlying reason (for example a name lookup failure), and
  suggests checking a firewall, VPN or proxy.

### Changed
- Requests to PicPub now go through the same network stack as the chat itself, so they follow your
  system proxy and certificate settings, which the previous one did not.

## [0.9.23] - 2026-09-20

### Added
- Right-click in the chat window offers Cut, Copy, Paste and Select All in the message box,
  Copy on selected text, and Copy Link Address on links. There was no right-click menu there before.

### Fixed
- **macOS: copy and paste.** The app's menu had no Edit menu, which macOS needs to route Cmd+C,
  Cmd+V, Cmd+X, Cmd+A and Cmd+Z, so they did nothing in the chat. The Edit menu is now there.
- **Failed photo and link uploads now say so.** When the upload itself failed (picpub rejecting
  it, a timeout, no network), the "Uploading…" line simply vanished and nothing else appeared.
  The error now stays under the message box until you click it, and is shown even if the message
  list cannot be found.

## [0.9.22] - 2026-09-19

### Added
- **Green dot for other Lit Chat users.** People who are also running Lit Chat get a small
  green dot in the user list, next to the menu arrow (hover it for "Uses LitChat"). When a
  private chat between two Lit Chat users opens, or a private message arrives, the apps
  recognise each other with an invisible handshake that other chat clients neither show nor
  react to. Who you have met is remembered per profile, so the dot is there straight away
  next time. Nothing is sent to people you are not talking to. This is an initial step for richer
  DMs when we know both sides are using the app.

### Changed
- Photo and link DMs are sent straight into their own chat tab instead of switching to it
  and back.

## [0.9.21] - 2026-09-18

### Fixed
- The ignore icon in the user list stays on the same line as the other icons instead of
  wrapping when the user is also a moderator or owner, or when the list has a scrollbar.

## [0.9.20] - 2026-09-18

### Changed
- **Ignore now works everywhere.** The site's own Ignore only applied in the room where you
  clicked it. Ignore and Unignore in the user popup menu now cover every room and private
  messages, trigger no notifications or away replies, and stick across sessions. Anyone you
  had already ignored is carried over; manage the list under ☰ → Notifications → Ignored Users.

## [0.9.19] - 2026-09-18

### Fixed
- Reopening a DM no longer shows a stray old photo at the bottom of the restored history, and
  photos appear at their real positions again.

## [0.9.18] - 2026-09-09

### Added
- A portable Windows build, `LitChat-windows-portable.exe`, next to the installer: a single file
  you can rename and put anywhere. The portable build does not auto-update.

## [0.9.17] - 2026-09-06

### Fixed
- Minimizing no longer makes the window vanish on Linux desktops without a tray. Minimize to
  tray is now off by default on Linux and refuses to hide the window when there is no tray.
- Unmaximizing no longer collapses the window to a bare title bar on Linux.

## [0.9.16] - 2026-09-03

### Added
- **Name Column** setting (☰ → Name Column) to widen the sender-name column so long usernames
  are not clipped. The default is now wider (150px); choose Normal to restore the old layout.

## [0.9.15] - 2026-09-03

### Added
- **Minimize to Tray** option in the menu.

### Fixed
- Relaunching the app restores the running window instead of starting a second, stuck process
  (the app seemed to disappear from the Windows 11 taskbar and had to be killed in Task Manager).

## [0.9.14] - 2026-09-01

### Security
- Fixed a way a crafted "View photo:" message could inject markup into your restored DM history.
- Link previews and hot-linked images now apply to private messages only, so links in public
  rooms no longer make the app contact arbitrary hosts. Previews refuse loopback and local-network
  addresses and read at most 256 KB.

### Fixed
- Message timestamps in the logs: large or slow messages and messages you sent are stamped with
  when they actually happened.
- Photo uploads no longer hang or freeze the window: every request has a timeout and files are
  streamed in slices instead of one large transfer.

### Changed
- Faster DM history: one shared, cached log reader, lazily loaded images, and placeholders for
  thumbnails that fail to load.

## [0.9.13] - 2026-07-28

### Fixed
- Old messages replayed or delivered late are logged with their original time instead of "now".
- Inline videos in DM chat hide the raw "View photo:" link like photos do, and shared videos in
  the restored DM history show as players instead of broken images.

## [0.9.12] - 2026-07-28

### Fixed
- Links and images in DM history appearing out of order.

### Added
- Videos can be dragged in or picked with the photo button, not just images.

## [0.9.11] - 2026-07-27

### Fixed
- A photo could land in the wrong DM tab if you switched tabs while it was uploading.

## [0.9.10] - 2026-07-21

### Added
- **Low Memory Mode** (GPU acceleration and spellcheck off), switched on automatically on systems
  with 4 GB of RAM or less. Your own choice is never overridden.

## [0.9.9] - 2026-07-11

### Changed
- Updated the underlying Electron runtime from 31 to 43.

## [0.9.8] - 2026-07-11

### Fixed
- Dragging in a photo could send the previous drag's image instead. The app now shows a note
  when an identical photo already in the album was reused.

## [0.9.7] - 2026-07-08

### Fixed
- Chat log messages that randomly went missing (received messages were sometimes not saved), and
  logging stopping for the rest of the session after opening DevTools.

### Changed
- DM history shows your last 100 messages instead of 30.
- Prefix a link with `!` to send the original picpub URL as it is instead of converting it to an
  album link.

## [0.9.6] - 2026-07-01

### Changed
- The macOS build is universal, so it runs on both Apple Silicon and Intel Macs. The README
  explains the Gatekeeper "damaged" message for unsigned apps, and on macOS the update menu item
  opens the GitHub releases page.

## [0.9.5] - 2026-06-24

### Added
- Right-click context menu in pop-up link and profile windows, and management of watched users.

## [0.9.4] - 2026-06-23

### Added
- Single-use and 1, 5 and 30 minute options for photo album link duration. A single-use album
  expires after the first view by someone else.

## [0.9.3] - 2026-06-13

### Fixed
- The logged-out login form sometimes showing on first load.

## [0.9.2] - 2026-06-13

### Fixed
- Photo DMs started from a room with a space in its name were rejected by the server and never
  arrived.
- Inline photos not showing for the recipient.

## [0.9.1] - 2026-06-08

### Fixed
- Bare picpub album links in DMs are shown as a plain link, the same as people without the app see.

## [0.9.0] - 2026-06-08

### Fixed
- Bug fixes and menu cleanup.

[0.9.26]: https://github.com/joeuser12/litchat/compare/v0.9.25...v0.9.26
[0.9.25]: https://github.com/joeuser12/litchat/compare/v0.9.24...v0.9.25
[0.9.24]: https://github.com/joeuser12/litchat/compare/v0.9.23...v0.9.24
[0.9.23]: https://github.com/joeuser12/litchat/compare/v0.9.22...v0.9.23
[0.9.22]: https://github.com/joeuser12/litchat/compare/v0.9.21...v0.9.22
[0.9.21]: https://github.com/joeuser12/litchat/compare/v0.9.20...v0.9.21
[0.9.20]: https://github.com/joeuser12/litchat/compare/v0.9.19...v0.9.20
[0.9.19]: https://github.com/joeuser12/litchat/compare/v0.9.18...v0.9.19
[0.9.18]: https://github.com/joeuser12/litchat/compare/v0.9.17...v0.9.18
[0.9.17]: https://github.com/joeuser12/litchat/compare/v0.9.16...v0.9.17
[0.9.16]: https://github.com/joeuser12/litchat/compare/v0.9.15...v0.9.16
[0.9.15]: https://github.com/joeuser12/litchat/compare/v0.9.14...v0.9.15
[0.9.14]: https://github.com/joeuser12/litchat/compare/v0.9.13...v0.9.14
[0.9.13]: https://github.com/joeuser12/litchat/compare/v0.9.12...v0.9.13
[0.9.12]: https://github.com/joeuser12/litchat/compare/v0.9.11...v0.9.12
[0.9.11]: https://github.com/joeuser12/litchat/compare/v0.9.10...v0.9.11
[0.9.10]: https://github.com/joeuser12/litchat/compare/v0.9.9...v0.9.10
[0.9.9]: https://github.com/joeuser12/litchat/compare/v0.9.8...v0.9.9
[0.9.8]: https://github.com/joeuser12/litchat/compare/v0.9.7...v0.9.8
[0.9.7]: https://github.com/joeuser12/litchat/compare/v0.9.6...v0.9.7
[0.9.6]: https://github.com/joeuser12/litchat/compare/v0.9.5...v0.9.6
[0.9.5]: https://github.com/joeuser12/litchat/compare/v0.9.4...v0.9.5
[0.9.4]: https://github.com/joeuser12/litchat/compare/v0.9.3...v0.9.4
[0.9.3]: https://github.com/joeuser12/litchat/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/joeuser12/litchat/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/joeuser12/litchat/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/joeuser12/litchat/compare/v0.8.9...v0.9.0
