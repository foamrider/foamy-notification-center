pragma Singleton
// foamy-kit 0.19.1 0c5593cd2260cd183f9b69b40980b0e718558e756d800d51533ba8ebf941f4eb — do not edit; change foamy-kit and run sync
import QtQuick

// Once-per-shell coordination for one plugin.
//
// Omarchy (4.5 and 4.6) draws one bar per monitor, so a bar widget's
// Panel.qml runs once per screen. This singleton lives in the plugin's kit/ directory (registered in
// kit/qmldir), and a qmldir singleton is created once per QML engine: every
// bar instance of this plugin sees the same object, and other plugins have
// their own copy. Instances join a named scope through FoamyMember; the first
// live member is the leader (runs the poller, owns the IPC target), and any
// member can raise demand (its popup is open) so the leader polls faster.
//
// Prefer FoamyMember over calling this directly.
QtObject {
  id: root

  // Wayland needs a live owner to serve selected text after its popup closes.
  readonly property FoamyPrimarySelection primarySelection: FoamyPrimarySelection {}

  // Bumped on every change so bindings re-evaluate.
  property int revision: 0
  property var scopes: ({})

  function _scope(name) {
    var key = String(name || "default")
    if (!scopes[key])
      scopes[key] = {
        members: [],
        demand: []
      }
    return scopes[key]
  }

  function join(name, member) {
    var scope = _scope(name)
    if (scope.members.indexOf(member) === -1)
      scope.members.push(member)
    revision++
  }

  function leave(name, member) {
    var scope = _scope(name)
    var index = scope.members.indexOf(member)
    if (index !== -1)
      scope.members.splice(index, 1)
    var demandIndex = scope.demand.indexOf(member)
    if (demandIndex !== -1)
      scope.demand.splice(demandIndex, 1)
    revision++
  }

  function setDemand(name, member, wanted) {
    var scope = _scope(name)
    var index = scope.demand.indexOf(member)
    if (wanted && index === -1 && scope.members.indexOf(member) !== -1)
      scope.demand.push(member)
    else if (!wanted && index !== -1)
      scope.demand.splice(index, 1)
    else
      return
    revision++
  }

  function leader(name) {
    revision
    var members = _scope(name).members
    return members.length > 0 ? members[0] : null
  }

  function memberCount(name) {
    revision
    return _scope(name).members.length
  }

  function demandCount(name) {
    revision
    return _scope(name).demand.length
  }
}
