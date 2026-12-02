.pragma library
.import "kit/FoamyText.js" as FoamyText
.import "BrowserIdentity.js" as DefaultIdentity

var CRITICAL_URGENCY = 2

// Recheck persisted paths at the click boundary, including unmigrated entries.
// Archived sender commands are never executable actions.
function isPreviewFile(value) {
  return typeof value === "string"
    && /^\/[^"'\x00-\x1f\x7f]*\.(jpe?g|png|webp|gif)$/i.test(value)
}

// Persist only a fixed image-editor intent; never execute an archived argv vector.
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

function fileCommand(row) {
  if (!row || !isPreviewFile(row.file)) return null
  return [row.fileAction === "edit-screenshot" ? "omasnap" : "xdg-open", row.file]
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
    isPreviewFile: isPreviewFile,
    fileCommand: fileCommand,
    CRITICAL_URGENCY: CRITICAL_URGENCY,
    unreadState: unreadState,
    relativeTime: relativeTime,
    groupsFor: groupsFor,
    stackRows: stackRows
  }
}
