# Foamy Notification Center

Notification history with app stacks, search, and do not disturb.

![Foamy Notification Center with sample notifications](preview.png)

## Install

Requires Omarchy 4.5 or 4.6 with stock notifications or Foamy Notifications enabled, `jq`, `wl-paste`, and GNU `timeout`, plus
`inotify-tools`. The archive and the website favicon lookup are a bundled helper
(`bin/x86_64`, `bin/aarch64`, built from `native/`); it needs no Python or Rust.
On other CPUs the center shows that the helper isn't available.

File-backed app icons, attached images, and picture previews require `file` and
ImageMagick 7 (`magick`). PNG, JPEG (including progressive JPEG), GIF, and WebP
files are converted outside the shell to a single PNG of at most 720 × 720 pixels.
BMP/ICO and self-contained SVG app icons and attached images are also supported.
SVG uses librsvg through ImageMagick in an empty working directory; external
resources are unavailable. Transparency and aspect ratio are preserved; themed
app icons still resolve normally.
Conversion disables delegates and disk pixel caches. Each image is limited to
8,192 pixels per side, 512 MiB of process address space and five seconds.
The pixel cache is normally limited to 128 MiB. Large screenshot previews and
full-size clicks allow up to 320 MiB for 8-bit, non-interlaced RGB or RGBA PNGs
from 4,194,304 through 11,059,200 pixels (including 3840 × 2160 and 5120 × 2160).
The decoder strips sender metadata and writes a new, single-frame PNG.
Unsupported, oversized, or failed images are omitted; notification text remains
archived and app icons fall back to the app glyph. Missing conversion tools also
omit file-backed images rather than exposing originals to the shell. Existing
archived images are normalized before the first read, even when their sender
files have disappeared. Opening a picture uses a private full-resolution PNG when the
sender file still matches the accepted bytes. Otherwise the viewer shows a
snapshot of the saved preview.

```sh
omarchy plugin add https://github.com/foamrider/foamy-notification-center.git --enable
```

## Use

- Click the bell to open the center. Click an app heading to expand its stack.
- Click a notification body to open its picture or focus the sending app,
  including the visible card in a collapsed stack.
- Hover to dismiss a stack or individual notification. The trash clears the panel.
- Click search or press `/` to filter. The search field opens over the
  header's title and buttons, and the list stays where it is. Press Escape to
  close search. An empty search also closes when you click elsewhere or press
  Down or Enter.
- Arrow keys (or `h`/`j`/`k`/`l`) move a selection through the list; Up from
  the first row selects **More options** (not while search is open: the
  search field covers it). Enter or Space opens the selected
  notification or expands its stack, Right (Left in right-to-left languages)
  selects its X, and Delete or `x` dismisses it. Escape closes the panel.
- Open **More options (⋯)** to silence/allow notifications, snooze them, or open
  **Settings** (last in the menu; `s` opens it too).
  Right-clicking the bar icon also toggles do not disturb.
- **More options → Snooze notifications** offers 30 minutes, 1 hour, 4 hours,
  or resume all snoozed senders. It appears only when the daemon supports timed
  snooze (Foamy Notifications); stock Omarchy has DND but no
  timed snooze, so the item is hidden there. If Foamy reports a save failure,
  the panel and bell tooltip explain that changes apply only to this session.
  The Center reads the optional `settingsPersistenceError` string from
  `preferences` when Foamy sends `peerChanged preferences`. A successful
  save or reload clears the warning.
- Scrolling to the end loads the next 500 notifications; search covers the
  whole archive, not just the loaded part.
- Clear all stays next to search in the header and is hidden while the search
  field is open. Stack dismissal uses the X icon, shown on hover or keyboard
  selection.

Settings use the same controls as Foamy Bolt and Audio. The **Notification
center** section changes this list's browser grouping, favicons, compact view,
pictures, retention (days), and maximum archive count. **Pop-up notifications**
changes the enabled Foamy Notifications service's toasts: the snooze offer when
screen sharing starts, duplicate grouping, favicons, compact view, pictures,
normal duration (seconds), and **X removes from history**. Favicons, compact
view and pictures appear in both sections because they are separate settings:
one for this list, one for the toasts. That option
is off by default; when enabled, the popup's X button removes its whole duplicate
group from history. Right-click still hides the popup and keeps its history.
**Do not disturb also silences critical alerts** is off by default. Enable it
to send new critical alerts, including Omarchy crash alerts, directly to history
while DND is active. Transient alerts are not stored. Normal Omarchy action
feedback and delivery outside DND are unchanged.
Hostname/browser stacks belong only to
the center; popups group exact duplicates with matching actions.

Changes save immediately. Center settings save through the host
(`updateEntryInline`, else `omarchy bar set`). Popup settings are read and
saved by Foamy Notifications itself over its IPC (`preferences`,
`setPreference`): the center never edits another plugin's `shell.json` entry.
Popup settings are hidden when Foamy Notifications is unavailable (or too old
to answer); its section shows a muted "Plugin not installed" or "Plugin not
enabled" message. Opening this panel does not enable it. Invalid values and
save/read failures are shown in the panel. Back or Escape returns from Settings; dropdowns
and numeric editors consume Escape first to cancel their edit.

**Always-allowed commands** lists the commands you chose **Always allow** for
in Foamy Notifications' approval prompt: a notification that carries one of
them runs it on click without asking. Foamy's built-in commands come first,
marked **Built in**: `omarchy-menu-keybindings`, `omarchy-shell shell toggle
omarchy.network` and `omarchy menu summon setup.default.agent`, from Omarchy
4.5's first-run notices. Each only opens a menu or a panel. The first-run
notices that start `omarchy-update`, `omarchy-setup-security-fingerprint` or
`omarchy-setup-git` in a terminal are not built in and ask, because these
commands change the system (the first two after sudo authentication) or your
Git settings; see Foamy Notifications' README. Each command shows exactly as
the prompt showed it, one quoted argument per line, with every character
outside printable ASCII as its code (for example `\u{E5}` for å), because
letters of different scripts can look the same, and a space as `\u{20}`, so
it stays visible where a long argument wraps. The trash button requests removal,
including for a built-in command. The row stays visible until Foamy Notifications
confirms the removal. The next click on that command asks for approval. The section only removes: Foamy owns the
list (`approvedCommands`, `removeApprovedCommand`) and only its prompt adds to
it or brings a removed built-in command back.
The section shows only with a Foamy that approves commands (see below).

Select the desktop language in **Omarchy → Setup → Language**. Existing widget `language` values are ignored.

Set `useBrowserFavicons` on the widget entry to `true` (default) to show a
website’s locally cached favicon, with the app icon and then the glyph as
fallbacks. Set `browserGrouping` to `"browser"` (default), `"hostname"`, or
`"none"`. Hostname mode gives each identified website its own stack and heading;
none leaves each browser notification separate. Native apps keep their stacks.
Missing website identities remain under the browser. A browser-wide stack with
several websites keeps the browser icon because it has no single website identity.

For example, on the `foamy.notification-center` widget entry:

```json
"useBrowserFavicons": true,
"browserGrouping": "hostname"
```

Website identity comes only from a browser’s leading HTTP(S) URL/link or a bare
hostname on its own first line. Links inside the message and sender avatars do
not identify the site. Grouping does not change click targets or distinguish
browser profiles/accounts. These settings are independent of Foamy Notifications.

Search and numeric settings use bounded clipboard reads (16 KiB, two seconds).
Failed paste leaves the field unchanged and displays an error. Keyboard paste,
the context menu, and primary-selection paste use the same limits.

Favicons are read asynchronously from standard Linux Vivaldi, Chrome, Chromium,
Brave, Edge and Opera profile caches. Firefox, custom profile locations and missing
icons fall back to the app icon. This also works with stock Omarchy notifications
when the sender’s website origin is present in the archived body. No website
requests are made. PNG copies use the shared private cache
at `$XDG_CACHE_HOME/foamy/browser-favicons` (normally `~/.cache/foamy/browser-favicons`),
limited to 256 icons of at most 64 KiB and 256 × 256 pixels. Successful lookups
refresh after one day; missing icons can retry after five minutes on a display
model change. Lookups cover only the first 128 groups in the display.

Browser databases are opened read-only. If a rollback database is locked, the
helper can read an in-memory copy of at most 32 MiB. It rejects active
journals, WAL sidecars, changed files and copies that fail a structural
check. Copying and querying share a two-second deadline. No database copies are
written to disk; the helper never writes to the browser database or removes its
locks. A cache that cannot be read safely keeps the app icon and reports
`cache-unavailable`.

Set `compact` on the widget entry in `shell.json` to `true` for a slim app
header and tighter message spacing. The default, `false`, keeps the roomier
cards. Text and picture sizes stay unchanged. This setting is independent of
Foamy Notifications, which defaults to compact popups.

Other widget entry keys: `badge` marks unread notifications on the bell
(`"Dot"` default, `"Highlight"`, `"Count"` or `"None"`), `showBody: false`
hides message text, `showPreview: false` hides pictures and stops archiving new
ones, `panelWidth` (default 420) sets the panel width and `listHeight` caps the
list (default 0: down to the bottom of the screen).

Cards use the same motion as Foamy popups: a 180 ms fade with an 8 px lift on
arrival and a 120 ms fade on removal. The departed row then collapses over
140 ms so remaining cards move smoothly. The panel height also animates.
Message updates retain their card, and scrolling does not replay the entrance.

Keeps up to 1,000 notifications for 30 days by default. The archive's
invariants (identity is the key; equal timestamps are ordered by key; removed
notifications never return while a source still holds a copy; rows still in the
archive always take updates; what each source can resurrect and how tombstones
prevent it) are written at the top of `native/src/main.rs` and checked by
the randomised `tests/retention-property.test.js`. Retention is enforced
when the watcher starts, after new arrivals that cross a limit, and hourly while
nothing arrives; expired entries never show. **Clear all deletes** the archived
entries and their images (and asks Foamy Notifications to drop its own copies). Silenced notifications
remain in history; stock Omarchy exceptions still apply.

With `clickAction: "Auto"`, a saved Omasnap notification opens the picture.
Its **Open** and **Edit** buttons continue to work after the popup expires.
The older single Edit action still opens the editor. For other notifications
the center tries the live popup action, then the archived picture or the
sending app. The **Focus the app** and **Nothing** settings still govern
clicks on the card.

For a picture click, the center sends only an intent, key and row revision to
its helper. The helper takes the store lock and checks for the accepted
preview for that revision. A changed row makes the panel reload. A matching
row can open a full-resolution PNG when its original is a regular, single-link
file outside the store with a safe path and its bytes still match the SHA-256
recorded at ingest. The helper reads at most 5 MiB plus one overflow byte,
then gives the verified bytes to the bounded raster decoder. Only the first
frame is exported. The full-size PNG is limited to 32 MiB. The viewer or
editor receives a private normalized file in the store. Neither the original
path nor Omasnap's sender-supplied recent document ID goes to that program.

If the original changes or disappears, **Edit** opens a snapshot of the saved
preview in the viewer. The panel stays open and shows the error in red on
the screenshot card, below its action buttons. The preview
can be smaller than the original (up to 720 × 720). If no usable preview is
available, explicit **Open** or **Edit** reports an error and keeps the row.
If the hash matches but the full-size decoder cannot finish, Center explains
why it opened the saved preview. New archive rows record
the hash of the accepted preview as well as the source. Older rows without a
source hash can still open their saved preview. New and older viewer snapshots
remain independent of the archive when the same notification is updated.

The viewer cache retains up to 16 PNGs. A new image can evict the oldest
snapshot after a one-minute grace period. Reopening a snapshot renews that
period. **Clear All** and the retention limits also remove every snapshot
older than a minute whose bytes still match the filename. If a viewer saves
over its copy, Open uses another read-only snapshot. The edited file keeps
its path and does not count toward the cache limit, even if the viewer saved
it read-only. Center remembers byte comparisons in its private `viewer-checks`
file. Each pass reads at most 512 MiB of snapshot content. A later pass can
continue after reaching that limit. If file leases are unavailable, Center keeps the row and reports
the problem when it cannot verify an existing snapshot for reuse or removal.
Modified files and unrecognized entries are kept. Editing uses a
separate private input per
session, with at most 16 sessions. A session stays active while its
launcher, editor or any process they started is running. When all 16 are
taken, **Edit** moves the oldest session that is no longer active and is
older than a minute to `recovered-edits/<session>/session/`, unchanged. The
launcher prefers Omasnap, then Tensaku. With neither editor
installed, the picture opens in the viewer. Successfully opening a full-size
picture or focusing the app dismisses only the clicked revision. Viewing a
cached preview leaves its notification in history.

You can switch between Omasnap's overlay and window with **W** and keep
editing. When you press **Save**, Center checks the original's SHA-256
and filesystem identity again. It fully decodes the editor's single PNG
(up to 32 MiB) under the same image limits before publishing those exact
bytes. If the export is damaged or the decoder cannot finish, Center keeps
the export separately and leaves the original at its path.

A matching capture receipt lets Center update that file automatically.
For an older screenshot, a dialog shows
the full destination. Choose **Replace file** to update it or **Keep edited
copy** to save separately. Closing the dialog, or running without Zenity,
also keeps the edit separately. Copying to the clipboard or cancelling
the editor leaves the original alone.

Each successful replacement keeps the previous full-size PNG next to the
original as `Screenshot-before-edit-<session>.png`. The completion notice
also gives the path to an independent copy of the confirmed edit. Replacing
the public file later cannot remove that private copy.

Omasnap's **Copy Path** and **Reveal** use its export in
`recovered-edits/<session>/output/` under Center's private state directory.
The export stays there after Save, including when another app changes the
original and Center saves separately. Center keeps these edited files until
you remove them. If the helper stops while updating the original, check
`opened-images/<session>/save.json` for the destination and backup names.
After a later **Edit** recovers that session, the file is in
`recovered-edits/<session>/session/save.json`. The editor export is still in
`recovered-edits/<session>/output/`.

With Foamy Notifications, a notification it received in this shell keeps the
popup's click and buttons here for 24 hours: the sender's own actions while the
sender is live, and Omarchy click commands and `--action` buttons. Foamy holds
them in memory and runs them (`centerActions`, `invokeCenterActionWithApproval`); the center
only shows their labels and passes on which one was pressed (number keys 1–9 on
the keyboard cursor's row). They are gone after a shell restart, 100 newer
notifications, or 24 hours, and the row then falls back as below.

Foamy runs an Omarchy click command or `--action` button only after you
approved that exact command in its own prompt, also for a click here: the
first time, Foamy checks its list and asks you to approve or cancel in the
pop-up notification. The panel keeps your search and selection while Foamy
checks the command or waits for your answer. A brief hint directs you to
Notifications, whose approval prompt may appear on another monitor. Cancel
leaves the entry in place. If Foamy reports that it handled the notification, the center
removes the entry. After **Allow once**, the panel stays open because the
peer reports handled keys before launch and does not identify the originating
click. An immediate `invoked` reply closes the panel. If an
action request times out or returns an unknown reply, the panel stays open
and explains that it could not confirm the outcome. A click or press belongs
to the panel visit that made it: a late success closes only that visit, and
a late error shows only there. A panel opened again since, or the panel on
another monitor, stays as it is. The archive still changes when the result
earns it, for example a row removed after its picture opened. The center asks Foamy to run a click or
a button only when Foamy's latest `storeInfo` answer has `"commandApproval":
true`, and only through `invokeDefaultWithApproval` and
`invokeCenterActionWithApproval`, which only a Foamy with the prompt has. While
Foamy changes (`peerChanged store`) or reports that it is not ready, the center
forgets that answer and the buttons it read, and an answer that the Foamy it
asked gives after that (about the source, the buttons, the list, a removal, a
press or a click) counts for nothing, and a press that waited for it no longer
blocks the next one. With an older Foamy it shows no
buttons and a click uses the fixed picture opener or app focus, as for stock
Omarchy; an older Foamy that replaced a newer one between two reads answers
those calls with an error and runs nothing.

The settings page lists the always-allowed commands as Foamy sends them. When
Foamy says its list could not be read, the page says that no command is
allowed. When the page itself cannot read Foamy's answer (no answer, or a reply
with an entry the page cannot show or that does not say whether it is built
in, an argument list Foamy's helper would reject, or more than 100 of your
commands or 16 built-in ones), it says only that, never a shorter list: it
does not know what Foamy allows. A command longer than 4,096 shown characters
is cut with "…" and can still be removed. Foamy's other messages about the
list (it is full, or a change could not be saved) show translated under it.

Sender commands (`exec` and `execArgv`) are never replayed or kept in the archive.
Custom screenshot editors work while their popup action is live; after expiry,
they use the image viewer. Existing archived commands are removed on the next
sync. Previously disarmed entries gain screenshot editing only when their
original notification source still exists; the editor cannot be inferred from
an image path alone.
Set `clickAction` to `"Focus the app"` to skip pictures and live actions, or
`"Nothing"` to disable notification body clicks. Closed app callbacks and URL
actions cannot be replayed.

When used with Foamy Notifications, activating a popup removes it from this center
and clears its unread state. Right-click dismissal keeps it in history. × also
keeps history unless `closeButtonRemovesHistory` is enabled on the
`foamy.notifications` service entry. The public `foamy.notification-center.store remove` IPC command accepts
comma-separated notification keys and performs a durable removal. The companion
`handled` command only updates the in-memory list after a caller has already
committed that removal; Foamy Notifications uses this to avoid a second archive
rewrite. Both accept at most 100 exact `timestamp-id` keys.

Stock Omarchy 4.5 stores arrays in `live.json` and `history.json`. The reader
accepts those arrays as well as the older per-file format (one file per
notification) that Foamy Notifications keeps. Stock
identities stay stable across updates and moves into history; updates do not
become unread again. Only changed stock rows are ingested. Malformed or oversized
arrays report a read error rather than silently returning an empty history.
Stock aggregate files are read-only: center removal/clear affects the center's
archive, not stock's own history panel or visible popups. Notification text in
history rows follows stock 4.5 `Markup.oneLine` (entities decoded, markup dropped). Stock 4.5 does not save
images, so those entries generally have app icons rather than historical avatars.
Its redacted verification-code placeholders remain redacted.

Updates to an existing notification replace its archived content without creating
another unread item. The watcher reconciles at startup and after reconnecting,
then reports source and archive changes. Ingesting a notification starts no
process unless it brings an image to convert, and retention rewrites happen
only when a limit can have been crossed.

### Foamy Notifications contract

The two plugins talk over IPC only; neither reads the other's config, runs the
other's scripts, or writes or deletes the other's files. The center asks
`foamy.notifications storeInfo` where Foamy's popup/history files and its
`handled` journal are (read-only here); without an answer it reads stock
Omarchy (`~/.local/state/omarchy/notifications`, arrays or older per-file archives),
and an older Foamy without `storeInfo` is read at its legacy location. Dismissing
or clearing here asks Foamy (`releaseHistory`, `releaseHistoryBefore`) to drop its
copies; Foamy reports handled clicks with `foamy.notification-center.store
handled` and in its journal, and tells the center to re-read with `peerChanged`
(`store`, `preferences`, `actions`, or `approvals` for the always-allowed commands).
These calls are answered in-process.
Changing the enabled plugin in `shell.json` re-resolves the source. There is no periodic archive polling;
opening the panel also requests a fresh list. Reads which overlap newer events
are retried, and duplicate filesystem events skip retention work.

When Foamy Notifications is running (and states `commandApproval`), Auto clicks without pictures request the exact live
notification's default action, letting the browser or app open its own destination.
Foamy keeps live browser callbacks available when popups expire, are hidden, or
are silenced. Clicking those history entries can still open the original destination.
Callbacks are limited to the newest 100 retained actions in the current shell
session. Sender closure, history dismissal or clearing, disabling the center,
and eviction release them. A browser or shell restart cannot restore old callbacks.
Unavailable callbacks, older Foamy versions, and stock Omarchy Notifications
fall back to the stock app-focus helper. No browser mappings are
required for center clicks. Failed focus keeps the entry available with an error.
The center never extracts links from message text or replays archived commands.

Text-only replacements reuse retained images and previews. Each plugin still owns
its own image lifetime and cleanup: the center's longer retention does not depend
on the popup cache. Changed source files invalidate thumbnail reuse; conversion
limits and text-only fallback remain in place.

### Screenshot capture receipts

To let Center save an edited screenshot to its original location, bind the
ordinary screenshot shortcuts to the plugin's `bin/capture-screenshot`.
This entry starts Omasnap with Omarchy's normal `--notify` option. The hook accepts the saved-image notification arguments used by Omasnap 1.25 and 1.27. It
uses `OMASNAP_SCREENSHOT_DIR` or, when unset, `OMARCHY_SCREENSHOT_DIR`.
An absolute output directory owned by the user and writable only by the user
enables recording. It must be on ext2/3/4, Btrfs, XFS, tmpfs or F2FS, which
provide the hard links, no-replace renames and unnamed temporary files that
publication uses. Otherwise, or when neither variable supplies a suitable
directory, the entry uses the stock capture command. It also uses stock capture
when the inherited ACL would prevent Omasnap from using its private staging
directory or give another user access to it. On F2FS, Center can record a
capture and keeps subsequent edits in a separate file.

Omasnap chooses the filename and writes to a fresh hidden directory inside
the configured output directory. On Save, its private notification hook
publishes the file under that filename, adding `-2`, `-3` and so on for
collisions. It then records the file and forwards the localized notification
with its original Open and Edit actions. Copy and Cancel require no export
file. A custom Save As outside the private directory keeps the selected
destination and uses confirmation for subsequent write-back. Omasnap's
Save As chooser derives its initial suggestion from its capture directory.
Existing files and captures from other launchers also use confirmation.

A notification in any other layout that names the hidden directory is not
forwarded. When one of its arguments is exactly an export in that directory,
the hook publishes it and shows "Screenshot saved" with the public path and
no actions. Otherwise it shows "Screenshot publication interrupted" with the
hidden directory, which keeps the export. Both notices follow the Omarchy
language setting, in English or Norwegian. An Omasnap that saves without
any notification leaves the export in the hidden directory.

Omasnap runs with the helper's umask 077, so the hidden directory it creates
is private. When creating a missing output directory, Center respects the
parent's default ACL or, if there is none, the shortcut's starting umask.
The stock command, the notification sender and the programs its Open and Edit
actions start also get that umask. Omasnap 1.25
saves its PNG files with mode 0600 under any umask; publication keeps that
mode.

The hook accepts a per-capture HMAC-SHA-256 tag tied to the configured
directory's device, inode and fresh export name. The real sender receives
the ordinary PATH, screenshot directory and action arguments. The Center
store holds a 32-byte private key and the latest 1,000 receipts (at most
224,000 bytes), updated atomically under a two-second lock. Receipts bind
the canonical path, device, inode, change time and source SHA-256. Receipt
checks use the open file that supplied the digest. A successful edit can
renew only the receipt for its original version. The local user's account,
installed software and private state directory form the trust boundary.

Publication first keeps a recovery link in the private capture directory
and flushes it to disk. It then links the opened export at a free name with `linkat` through
`/proc/self/fd`, so it publishes the file whose bytes it read, never a file
that replaced the private name, and never replaces an existing file. If
another save replaced the private name before the link, the opened bytes are
published as a new file with the same mode, and the newer export keeps its
name. The private name is then moved to a fresh private name and removed
only if it still names the published file. A newer export found there
returns to its name, or, if that is taken again, is published as well and
its path written to standard error. The hook tries at most 1,000 names with
a ten-second deadline. If publication is interrupted, the notification
shows the export, private recovery file, or public path that still matches the capture's device
and inode. Before the first link attempt, it shows the original export if
present. If it cannot locate the file, it
shows the directory to inspect. An interrupted notification offers no file
actions. When a new export takes the private name, the interruption notice
lists both surviving files. Captures above Center's 5 MiB original-image
limit still publish without a receipt.

## Verifying the helper binaries

`bin/x86_64/foamy-notification-center-helper` and `bin/aarch64/foamy-notification-center-helper` are compiled from the Rust source in this repository: `native/`, the
shared crate in `kit/rust/`, the dependencies locked in `Cargo.lock` and the
toolchain pinned in `rust-toolchain.toml`, with the build tool in
`kit/native/`. The build is reproducible. `native/native.pin` records the
toolchain, a hash of every build input (`source`) and the SHA-256 of each
binary.

**CI.** The [Verify native helpers](https://github.com/foamrider/foamy-notification-center/actions/workflows/verify-native.yml)
workflow rebuilds both binaries on a GitHub-hosted runner for every push,
compares them byte for byte with `bin/`, and attests the rebuilt files. To
check the committed files against that attestation (GitHub CLI):

```sh
gh attestation verify bin/x86_64/foamy-notification-center-helper --repo foamrider/foamy-notification-center \
  --signer-workflow foamrider/foamy-notification-center/.github/workflows/verify-native.yml \
  --deny-self-hosted-runners
gh attestation verify bin/aarch64/foamy-notification-center-helper --repo foamrider/foamy-notification-center \
  --signer-workflow foamrider/foamy-notification-center/.github/workflows/verify-native.yml \
  --deny-self-hosted-runners
```

Add `--source-digest <commit>` to require a particular commit.

**Yourself.** You need `rustup`, Python 3.11 or newer and `file`. From a
checkout of this repository at the commit you want to check:

```sh
rustup toolchain install "$(awk '$1 == "toolchain" { print $2 }' native/native.pin)" \
  --profile minimal --target x86_64-unknown-linux-musl,aarch64-unknown-linux-musl
kit/native/build-native.sh . --verify
```

It builds both binaries from scratch in `~/.cache/foamy-native/` (nothing is
written to the checkout), compares them byte for byte with `bin/`, checks
that the kit files are unmodified and that `native.pin` matches the source,
and ends with `verify OK (foamy-notification-center-helper, <toolchain>, both arches reproducible)`.

### Building the helper yourself

To run binaries you built instead of the committed ones, build them in the
installed plugin with the same toolchain, then run `omarchy restart shell`:

```sh
cd ~/.config/omarchy/plugins/foamy.notification-center
kit/native/build-native.sh .
```

The build is reproducible, so `git status` shows no change when your
binaries match the release, and `omarchy plugin update` still applies.

## Remove

```sh
omarchy plugin remove foamy.notification-center
```

Removing the plugin leaves stock notifications running. Notification history,
saved images, and the current do-not-disturb setting remain on disk. The plugin's
archive and images are under `$XDG_STATE_HOME/omarchy-notification-center`
(default `~/.local/state/omarchy-notification-center`). Stock notification files
(stock under `~/.local/state/omarchy/notifications`, Foamy under
`~/.local/state/foamy-notifications`) belong to those daemons and are retained. Review these
directories separately if you want to delete history.

Omarchy manages the plugin entry in `shell.json`. Packages and data outside
the plugin directory are retained unless you remove them separately.

## License

`kit/` holds shared components copied from [foamy-kit](https://github.com/foamrider/foamy-kit); edit them there, not here.

[MIT](LICENSE). Based on [Omarchy Notification Center](https://github.com/jankeesvw/omarchy-notification-center).
Omarchy and Lucide notices are in [LICENSE-OMARCHY](LICENSE-OMARCHY) and
[LICENSE-LUCIDE](LICENSE-LUCIDE).

Provided **as is**, without warranty or guaranteed support. Use at your own risk.

Card animations can be checked with `python3 tests/motion.py` (isolated Qt) or
`FOAMY_TEST_DESKTOP=1 python3 tests/motion.py --desktop` (Wayland). Both use
synthetic history.

Stock compatibility can be checked without touching personal history:

```sh
node --test tests/*.test.js tests/*.test.cjs
python3 -I -m unittest discover -s tests -p '*_test.py' -v
bash tests/kit-check.sh
python3 tests/browser-ui.py
python3 tests/settings-ui.py
python3 tests/settings-number.py
python3 tests/settings-approvals.py
python3 tests/images-ui.py
python3 tests/panel-ui.py
python3 tests/action-visits.py
python3 tests/rtl-rows.py
python3 tests/scrolling.py
python3 tests/stock-runtime.py
python3 tests/stock-runtime.py --custom
```

These checks use a private D-Bus session and temporary home directory. The
store and favicon tests run the helper as a process: `FOAMY_HELPER` (a JSON
argv prefix, e.g. `'["/path/bin/aarch64/foamy-notification-center-helper"]'`)
selects another build; the default is `bin/<machine>/`. `tests/contract.test.js`
pins the exact output and file formats.

The helper is Rust (`native/`, contract at the top of `native/src/main.rs`) and
is committed prebuilt. After changing it, rebuild both architectures
reproducibly and check them with the tool in `kit/native/` (rustup with the toolchain
from `rust-toolchain.toml`, `file`, and qemu-user binfmt for the aarch64 tests):

```sh
kit/native/build-native.sh . --test    # fmt, clippy, cargo test
kit/native/build-native.sh .           # bin/x86_64, bin/aarch64, native/native.pin
kit/native/build-native.sh . --verify  # clean rebuild, byte compare
bash tests/kit-check.sh
```
Only `motion.py --desktop` and `images-ui.py --desktop` (which also checks that a
theme icon name draws in a stack header) need a Wayland session and
`FOAMY_TEST_DESKTOP=1`; the other checks render offscreen. The
tests load the installed Omarchy 4.5 shell (`/usr/share/omarchy`; only its QML
and data, never its scripts) through foamy-kit's `preview/hostenv.py`, from the
kit checkout at `$FOAMY_KIT` (default `~/GitHub/Personal/foamy-kit`): every
`omarchy` command is a logging stub or a test double, `omarchy-shell` reaches
only the test's own shell, and the system bus and audio server are dead
addresses. Set `OMARCHY_TEST_ROOT` to another Omarchy tree, or
`FOAMY_HOST_45` to its `shell/` directory, to exercise that release without
installing it. Both the stock service and Foamy service paths need validation; a
fixture alone does not establish compatibility with a full OS upgrade.

Language follows **Omarchy → Setup → Language** on Omarchy 4.5. Plugin language overrides are no longer used. Missing translations fall back to English.

Translation checks: `python3 "$FOAMY_KIT/preview/i18n_runtime.py" .` (foamy-kit's shared check) switches the language live on the installed Omarchy 4.5 shell and checks the catalogs, their English fallback and literal values.
