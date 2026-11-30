const assert = require("node:assert/strict")
const Model = require("./qml-process.cjs").loadJs("Model.js")

assert.deepEqual(Model.unreadState([
  { timestamp: 300, urgency: 1 },
  { timestamp: 200, urgency: 0 },
  { timestamp: 100, urgency: 2 }
], 150), {
  unread: 2,
  hasCriticalUnread: false
})

assert.deepEqual(Model.unreadState([
  { timestamp: 300, urgency: 1 },
  { timestamp: 200, urgency: 2 },
  { timestamp: 100, urgency: 1 }
], 150), {
  unread: 2,
  hasCriticalUnread: true
})

assert.deepEqual(Model.unreadState([], 0), {
  unread: 0,
  hasCriticalUnread: false
})

assert.deepEqual(Model.unreadState(null, "invalid"), {
  unread: 0,
  hasCriticalUnread: false
})

const Markup = require("../kit/node-loader.cjs").load("../Markup.js")
assert.equal(Markup.render('<a bad>x <a href="https://example.com">label</a>'), "&lt;a bad&gt;x label")
assert.equal(Markup.oneLine('<a bad>x <a href="https://example.com">label</a>'), "<a bad>x label")
assert.equal(Markup.render('<a bad <a href="https://example.com">label</a>'), "&lt;a bad label")
assert.equal(Markup.render("<a bad </a>"), "&lt;a bad &lt;/a&gt;")
for (const payload of ["<a >".repeat(4096), "<a ".repeat(4096) + ">"]) {
  const started = performance.now()
  const line = Markup.oneLine(payload)
  const elapsed = performance.now() - started
  assert.ok(line.startsWith("<a"), payload.slice(0, 12))
  assert.ok(elapsed < 50, `Markup.oneLine took ${elapsed.toFixed(1)} ms on 16 KiB unclosed <a tags`)
}

console.log("Notification center model tests passed.")
