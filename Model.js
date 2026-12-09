.pragma library
.import "kit/FoamyText.js" as FoamyText
.import "BrowserIdentity.js" as DefaultIdentity

var CRITICAL_URGENCY = 2

function validActionRevision(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !/[^A-Za-z0-9._-]/.test(value)
}

// The archive and the live peer can deliver replacements in either order.
function matchingActions(row, live) {
  return row && live && validActionRevision(live.revision) && row.actionRevision === live.revision ? live : null
}

function parseLiveActions(text) {
  var out = {}
  var value = null
  try { value = JSON.parse(String(text || "")) } catch (e) { return out }
  if (!value || typeof value !== "object" || Array.isArray(value)) return out
  var keys = Object.keys(value).slice(0, 400)
  for (var i = 0; i < keys.length; i++) {
    var live = value[keys[i]]
    if (!/^[0-9]+-[0-9]+$/.test(keys[i]) || !live || !validActionRevision(live.revision)) continue
    var labels = live.labels
    if (!Array.isArray(labels) || labels.length > 12 || !labels.every(function(label) { return typeof label === "string" })) continue
    // Keep each wire index even when its bounded label cannot be displayed.
    out[keys[i]] = { revision: live.revision, labels: labels.map(function(label) {
      var text = label.slice(0, 80)
      return text.trim() ? text : ""
    }) }
  }
  return out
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

function addGroupEntry(group, entry, host) {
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
    addGroupEntry(group, entry, host)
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
    matchingActions: matchingActions,
    parseLiveActions: parseLiveActions,
    fileCommand: fileCommand,
    CRITICAL_URGENCY: CRITICAL_URGENCY,
    unreadState: unreadState,
    relativeTime: relativeTime,
    groupsFor: groupsFor,
    stackRows: stackRows
  }
}
