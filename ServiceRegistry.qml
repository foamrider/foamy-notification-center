pragma Singleton
import QtQml

// Share this plugin's shell-owned controller without asking the replacement
// bar for another plugin's service. The registry never creates a controller.
QtObject {
  property QtObject instance: null
  // The host addresses a Center bar entry by moduleName on both save paths.
  signal centerPreferenceEdited(string moduleName, string key)
  // Bar panels share the popup peer. A new edit retires older attempts for this key.
  signal popupPreferenceEdited(QtObject panel, string key)
}
