.pragma library
.import "kit/FoamyText.js" as FoamyText
.import "BrowserIdentity.js" as DefaultIdentity

var CRITICAL_URGENCY = 2

// Foamy Notifications' `centerActions` reply: { key: [label, …] } for the
// notifications whose buttons it can still press (in its memory, at most 24 h;
// nothing about them is stored here). Anything malformed is dropped.
function parseLiveActions(text) {
  var out = {}
  var value = null
  try { value = JSON.parse(String(text || "")) } catch (e) { return out }
  if (!value || typeof value !== "object" || Array.isArray(value)) return out
  var keys = Object.keys(value).slice(0, 400)
  for (var i = 0; i < keys.length; i++) {
    var labels = value[keys[i]]
    if (!/^[0-9]+-[0-9]+$/.test(keys[i]) || !Array.isArray(labels) || labels.length === 0 || labels.length > 12) continue
    if (!labels.every(function(label) { return typeof label === "string" && label.trim() !== "" })) continue
    out[keys[i]] = labels.map(function(label) { return label.slice(0, 80) })
  }
  return out
}

// Foamy's always-allowed commands (its `approvedCommands` IPC reply), for
// the settings page: { state: "ready" | "loading" | "unreadable" | "failed",
// error, commands: [{ argv, display }] }. "unreadable" is Foamy saying its
// file was rejected, so no command is allowed; "failed" is this center not
// able to read Foamy's reply, which says nothing about what Foamy allows.
// `error` is Foamy's own message (at most 300 characters, "" for none). No
// entry is left out without a word: a reply that is not this shape, holds more
// than 100 of the user's commands or more than APPROVED_BUILT_IN_LIMIT
// built-in ones (`builtIn`, a boolean on every entry), or an entry that is not
// a valid argv (Foamy's helper's rules: 1 to 32 strings of at most 4,096
// characters, no NUL, a program that is not empty and does not start with
// "-") with its display reads as
// "failed" (nothing is listed, so nothing is shown as removable that is not),
// and a display longer than 4,096 characters is shortened with "…" (its argv,
// which removes it, stays whole).
// `display` is the escaped text Foamy's prompt shows; it is drawn as plain text.
var APPROVED_DISPLAY_LIMIT = 4096
// Foamy has three built-in commands; this bound leaves room for a later list
// and still keeps a reply bounded. The center never adds to it.
var APPROVED_BUILT_IN_LIMIT = 16
// The messages Foamy Notifications reports about its list (the reply's
// `error`; its Service.qml, reportApprovals). The settings page shows them
// through the catalog, so each has an entry there; any other text shows as
// Foamy wrote it.
var FOAMY_APPROVALS_ERRORS = [
  "Cannot read the always-allowed commands; none are allowed",
  "The always-allowed commands are full",
  "Could not save the approved command",
  "Could not save the change to the always-allowed commands"
]
function parseApprovedCommands(text) {
  var value = null
  try { value = JSON.parse(String(text || "")) } catch (e) { value = null }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.commands) ||
      ["ready", "loading", "unreadable"].indexOf(value.state) < 0)
    return { state: "failed", error: "", commands: [] }
  var error = typeof value.error === "string" ? value.error.slice(0, 300) : ""
  var builtIn = value.commands.filter(function(entry) { return !!entry && entry.builtIn === true }).length
  var valid = builtIn <= APPROVED_BUILT_IN_LIMIT && value.commands.length - builtIn <= 100 && value.commands.every(function(entry) {
    return !!entry && typeof entry === "object" && typeof entry.builtIn === "boolean" &&
      Array.isArray(entry.argv) && entry.argv.length > 0 && entry.argv.length <= 32 &&
      entry.argv.every(function(arg) { return typeof arg === "string" && arg.length <= 4096 && arg.indexOf("\u0000") < 0 }) &&
      entry.argv[0] !== "" && entry.argv[0].charAt(0) !== "-" &&
      typeof entry.display === "string" && entry.display.length > 0
  })
  if (!valid)
    return { state: "failed", error: error, commands: [] }
  var commands = value.commands.map(function(entry) {
    var display = entry.display
    if (display.length > APPROVED_DISPLAY_LIMIT) {
      // Never cut a surrogate pair in two.
      var end = APPROVED_DISPLAY_LIMIT
      var code = display.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end--
      display = display.slice(0, end) + "\u2026"
    }
    return { argv: entry.argv.slice(), display: display, builtIn: entry.builtIn }
  })
  return { state: value.state, error: error, commands: commands }
}

// Whether a click offers a picture: only for a row whose preview the helper
// accepted (its copy in `preview`). Which file opens, and whether it may be
// edited, the helper decides from the key and the row's revision
// (bin/open-notification-image);
// no path from here is ever opened. Archived sender commands never run;
// `fileAction` is a fixed intent.
function fileCommand(row, intent) {
  if (!row || typeof row.preview !== "string" || typeof row.key !== "string") return null
  // The row version shown here, so the helper answers for it only.
  if (typeof row.revision !== "string" || !/^[0-9a-f]{64}$/.test(row.revision)) return null
  var file = row.preview.slice(0, 8) === "file:///" ? row.preview.slice(7) : ""
  if (!file.endsWith("/images/" + row.key + "-preview.png") && !intent) return null
  return [intent || (row.fileAction === "edit-screenshot" ? "edit-screenshot" : "view-image"), row.key, row.revision]
}

function unreadState(entries, lastSeen) {
  var rows = Array.isArray(entries) ? entries : []
  var boundary = Number(lastSeen)
  if (!isFinite(boundary)) boundary = 0

  var unread = 0
  var hasCriticalUnread = false

  // Entries are newest first. Stop at the read boundary so an older critical
  // notification cannot keep the current badge red.
  for (var i = 0; i < rows.length; i++) {
    var entry = rows[i] || {}
    var timestamp = Number(entry.timestamp)
    if (!isFinite(timestamp)) continue
    if (timestamp <= boundary) break

    unread++
    if (Number(entry.urgency) === CRITICAL_URGENCY)
      hasCriticalUnread = true
  }

  return {
    unread: unread,
    hasCriticalUnread: hasCriticalUnread
  }
}

function relativeTime(timestamp, now) {
  var minutes = Math.floor(Math.max(0, now - timestamp) / 60000)
  if (minutes < 1) return "now"
  if (minutes < 60) return minutes + "m ago"
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago"
  return Math.floor(minutes / 1440) + "d ago"
}

function cleanApp(raw) {
  var folded = String(raw === undefined || raw === null ? "" : raw)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim()
  return FoamyText.cap(folded || "Unknown app", 1, 120)
}

function cleanGlyph(raw) {
  var s = String(raw === undefined || raw === null ? "" : raw).replace(/[\x00-\x20\x7f-\x9f\u2028\u2029]+/g, "")
  if (!s) return ""
  var first = s.codePointAt(0)
  var end = first > 0xffff ? 2 : 1
  while (end < s.length && end < 8) {
    var cp = s.codePointAt(end)
    if ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x1f3fb && cp <= 0x1f3ff))
      end += cp > 0xffff ? 2 : 1
    else
      break
  }
  return s.slice(0, end)
}

function groupsFor(entries, browserGrouping, identity) {
  identity = identity || DefaultIdentity
  browserGrouping = ["browser", "hostname", "none"].indexOf(browserGrouping) >= 0 ? browserGrouping : "browser"
  var byApp = Object.create(null)
  var seen = Object.create(null)
  var groups = []
  var sorted = (Array.isArray(entries) ? entries : []).filter(function(entry) {
    return entry && entry.key
  }).sort(function(a, b) {
    return Number(b.timestamp || 0) - Number(a.timestamp || 0)
  })
  for (var i = 0; i < sorted.length; i++) {
    var entry = sorted[i]
    if (!entry || !entry.key || seen[entry.key]) continue
    seen[entry.key] = true
    var app = cleanApp(entry.app)
    var browser = identity && identity.browser(entry)
    var host = identity ? identity.hostname(entry) : ""
    var key = app
    if (browserGrouping !== "browser") {
      key = JSON.stringify(browser ? ["browser", app, browserGrouping, browserGrouping === "none" ? entry.key : host] : ["app", app])
    }
    var group = byApp[key]
    if (!group) {
      group = { key: key, app: app, label: browserGrouping === "hostname" && host ? host : app, hostname: host, iconEntry: entry, appIcon: "", glyph: "", timestamp: Number(entry.timestamp || 0), critical: false, entries: [] }
      byApp[key] = group
      groups.push(group)
    }
    // A browser-wide stack with several websites has no single website favicon.
    if (group.hostname !== host) { group.hostname = ""; group.iconEntry = null }
    // Archived image fields can be avatars; only appIcon identifies the app.
    if (!group.appIcon && entry.appIcon) group.appIcon = String(entry.appIcon)
    if (!group.glyph && entry.glyph) {
      var glyph = cleanGlyph(entry.glyph)
      if (glyph) group.glyph = glyph
    }
    group.critical = group.critical || Number(entry.urgency) === CRITICAL_URGENCY
    group.entries.push(entry)
  }
  return groups
}

// `filter` is the search that `entries` already answer: the store matched them
// (with full Unicode case folding), so they are not matched again here. A
// search shows its matches with every stack open.
function stackRows(entries, expanded, filter, browserGrouping, identity) {
  var groups = groupsFor(entries, browserGrouping, identity)
  var rows = []
  for (var i = 0; i < groups.length; i++) {
    var group = groups[i]
    var multiple = group.entries.length > 1
    var open = multiple && (Boolean(filter) || expanded[group.key] === true)
    rows.push({ id: "group:" + group.key, kind: "header", group: group, expanded: open })
    var visible = open ? group.entries : group.entries.slice(0, 1)
    // Flatten stacks so ListView virtualizes individual messages even in large groups.
    for (var j = 0; j < visible.length; j++) {
      rows.push({ id: "entry:" + visible[j].key, kind: "message", group: group,
        entry: visible[j], expanded: open, first: j === 0, last: j === visible.length - 1,
        layered: multiple && !open })
    }
  }
  return rows
}

if (typeof module !== "undefined") {
  module.exports = {
    parseLiveActions: parseLiveActions,
    parseApprovedCommands: parseApprovedCommands,
    FOAMY_APPROVALS_ERRORS: FOAMY_APPROVALS_ERRORS,
    fileCommand: fileCommand,
    CRITICAL_URGENCY: CRITICAL_URGENCY,
    unreadState: unreadState,
    relativeTime: relativeTime,
    groupsFor: groupsFor,
    stackRows: stackRows
  }
}
