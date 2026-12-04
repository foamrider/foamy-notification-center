pragma ComponentBehavior: Bound
import QtQuick
import "Preferences.js" as Preferences
import "kit"

// The center's settings sections, placed inside the kit FoamySettingsPage
// (back, "Settings", "Saving…", error line, scrolling, Esc). Center settings
// belong to this widget; the "Pop-up notifications" section is owned by Foamy
// Notifications and saved through its IPC (Panel.savePreference).
Column {
  id: root
  required property var settings
  required property var popupSettings
  property QtObject centerQueue: null
  property bool popupAvailable: false
  property bool popupInstalled: false
  property bool loading: false
  // The enclosing FoamySettingsPage, to keep focused fields visible.
  property Item page: null
  // Foamy Notifications' always-allowed commands (Service.approvedCommands):
  // shown only when Foamy runs commands after its own approval prompt.
  // Remove only: nothing here can add one.
  property bool approvalsAvailable: false
  property var approvals: ({
      state: "loading",
      commands: []
    })
  property string approvalsError: ""
  signal save(string scope, string key, var value)
  signal removeApproval(var argv)
  // The panel reports a save that failed (Panel.finishPreference(false)),
  // with the value it could not save.
  signal saveFailed(string scope, string key, var value)
  spacing: FoamyStyle.sectionGap

  function current(scope, key) {
    return Preferences.value(scope, scope === "center" ? root.settings : root.popupSettings, key)
  }
  function optionLabel(option) {
    return FoamyI18n.t(Preferences.optionLabel(option))
  }

  Repeater {
    // Two scopes with look-alike rows (favicons, compact, pictures): the
    // headings and descriptions say which one each block changes.
    model: [
      {
        scope: "center",
        title: "Notification center",
        fields: Preferences.centerFields,
        description: "This list: how it groups and shows notifications, and how long it keeps them."
      },
      {
        scope: "popups",
        title: "Pop-up notifications",
        fields: Preferences.popupFields,
        description: "Notifications as they appear on screen (the Foamy Notifications plugin)."
      }
    ]
    FoamySettingsSection {
      id: section
      required property var modelData
      width: root.width
      title: FoamyI18n.t(section.modelData.title)
      description: FoamyI18n.t(section.modelData.description)

      Text {
        objectName: section.modelData.scope + "-availability"
        width: parent.width
        visible: section.modelData.scope === "popups" && !root.popupAvailable
        text: FoamyI18n.t(root.loading ? "Reading settings…" : root.popupInstalled ? "Plugin not enabled" : "Plugin not installed")
        textFormat: Text.PlainText
        wrapMode: Text.WordWrap
        color: FoamyPalette.mutedText
        font.family: FoamyStyle.fontFamily
        font.pixelSize: FoamyStyle.font.bodySmall
      }

      Repeater {
        // Keep loaded editors stable during refreshes so reads cannot steal focus.
        model: section.modelData.scope === "center" || root.popupAvailable ? section.modelData.fields : []
        Loader {
          id: field
          required property var modelData
          readonly property string scope: section.modelData.scope
          width: section.width
          sourceComponent: modelData.type === "boolean" ? toggleField : modelData.type === "enum" ? choiceField : numberField

          Component {
            id: toggleField
            FoamyToggle {
              objectName: field.scope + "-" + field.modelData.key
              label: FoamyI18n.t(field.modelData.label)
              checked: root.current(field.scope, field.modelData.key) === true
              onClicked: root.save(field.scope, field.modelData.key, !checked)
            }
          }
          Component {
            id: choiceField
            // Short choices: the settings row form (label on the start, dropdown on the end).
            FoamyDropdown {
              id: choiceEditor
              objectName: field.scope + "-" + field.modelData.key
              width: field.width
              compact: true
              label: FoamyI18n.t(field.modelData.label)
              value: String(root.current(field.scope, field.modelData.key))
              queue: field.scope === "center" ? root.centerQueue : null
              queueKey: field.scope === "center" ? field.modelData.key : ""
              options: field.modelData.options.map(function (option) {
                return {
                  value: option,
                  label: root.optionLabel(option)
                }
              })
              onChanged: function (next) {
                root.save(field.scope, field.modelData.key, next)
              }
              // A failed save leaves `value` as it was: saveFailed() shows it
              // again instead of the pick. Only for the pick that failed: the
              // panel saves one value per key at a time, so a newer pick can
              // still be waiting behind it.
              Connections {
                target: root
                function onSaveFailed(scope, key, failed) {
                  if (scope === field.scope && key === field.modelData.key && String(failed) === choiceEditor.pickedValue)
                    choiceEditor.saveFailed()
                }
              }
            }
          }
          Component {
            id: numberField
            // kit FoamyNumberField: shows the setting (following external changes
            // while not being edited), commits a valid changed number once on
            // Enter/focus-out, and Escape restores the value and stays on the page.
            // The row form: label on the start, a narrow field and its unit on the end.
            FoamyNumberField {
              id: numberEditor
              objectName: field.scope + "-" + field.modelData.key
              width: field.width
              compact: true
              label: FoamyI18n.t(field.modelData.label)
              unit: field.modelData.unit ? FoamyI18n.t(field.modelData.unit) : ""
              value: root.current(field.scope, field.modelData.key)
              from: field.modelData.min
              to: field.modelData.max
              stepSize: field.modelData.step || 1
              onCommitted: function (next) {
                root.save(field.scope, field.modelData.key, next)
              }
              // A failed save leaves `value` as it was: saveFailed() shows the
              // stored value again (keeping a newer draft) and lets the same
              // number be committed again.
              Connections {
                target: root
                function onSaveFailed(scope, key) {
                  if (scope === field.scope && key === field.modelData.key)
                    numberEditor.saveFailed()
                }
              }
            }
          }
        }
      }
    }
  }

  FoamySettingsSection {
    id: approvalSection
    objectName: "approved-commands"
    visible: root.approvalsAvailable
    width: root.width
    title: FoamyI18n.t("Always-allowed commands")
    description: FoamyI18n.t("Commands a notification may run when you click it, without asking. Remove one to be asked again.")

    Text {
      objectName: "approved-commands-status"
      width: parent.width
      // "unreadable": Foamy Notifications rejected its file and allows no
      // command. "failed": this page could not read the list, which says
      // nothing about what Foamy allows.
      readonly property string message: root.approvals.state === "loading" ? "Reading the always-allowed commands…" : root.approvals.state === "unreadable" ? "The list of always-allowed commands could not be read, so none are allowed." : root.approvals.state === "failed" ? "Couldn't get the always-allowed commands from Foamy Notifications." : root.approvals.commands.length === 0 ? "No commands are always allowed" : ""
      readonly property bool error: root.approvalsError !== "" || root.approvals.state === "unreadable" || root.approvals.state === "failed"
      visible: message !== "" || root.approvalsError !== ""
      text: FoamyI18n.t(root.approvalsError || message)
      textFormat: Text.PlainText
      wrapMode: Text.WordWrap
      color: error ? FoamyPalette.onSurface(FoamyPalette.error) : FoamyPalette.mutedText
      font.family: FoamyStyle.fontFamily
      font.pixelSize: FoamyStyle.font.bodySmall
      // Screen readers announce an error when it appears.
      Accessible.role: error ? Accessible.AlertMessage : Accessible.StaticText
      Accessible.name: text
    }
    // What Foamy Notifications said went wrong with the list, translated.
    // Not for an unreadable list: the status line above already says it.
    FoamySettingsError {
      objectName: "approved-commands-error"
      width: parent.width
      text: root.approvals.state !== "unreadable" && root.approvals.error ? FoamyI18n.t(root.approvals.error) : ""
    }

    Repeater {
      model: root.approvals.state === "ready" ? root.approvals.commands : []
      Item {
        id: approved
        required property var modelData
        required property int index
        width: approvalSection.width
        implicitHeight: Math.max(command.y + command.implicitHeight, remove.height)
        // One of Foamy's built-in commands, not one the user approved.
        Text {
          id: builtInMark
          objectName: "approved-command-built-in-" + approved.index
          visible: approved.modelData.builtIn
          x: command.x
          width: command.width
          height: visible ? implicitHeight : 0
          text: FoamyI18n.t("Built in")
          textFormat: Text.PlainText
          elide: Text.ElideRight
          color: FoamyPalette.mutedText
          font.family: FoamyStyle.fontFamily
          font.pixelSize: FoamyStyle.font.bodySmall
          font.weight: Font.DemiBold
        }
        Text {
          id: command
          objectName: "approved-command-" + approved.index
          // The command reads left to right whatever the language: each line
          // Foamy sends starts with a left-to-right mark.
          LayoutMirroring.enabled: false
          x: FoamyI18n.rightToLeft ? remove.width + FoamyStyle.gapSmall : 0
          y: builtInMark.height
          width: parent.width - remove.width - FoamyStyle.gapSmall
          Accessible.name: (approved.modelData.builtIn ? FoamyI18n.t("Built in") + ": " : "") + approved.modelData.display
          text: approved.modelData.display
          textFormat: Text.PlainText
          wrapMode: Text.WrapAnywhere
          horizontalAlignment: Text.AlignLeft
          color: FoamyPalette.secondaryText
          font.family: FoamyStyle.monoFamily
          font.pixelSize: FoamyStyle.font.bodySmall
        }
        FoamyAction {
          id: remove
          objectName: "approved-command-remove-" + approved.index
          x: FoamyI18n.rightToLeft ? 0 : parent.width - width
          iconName: "trash"
          destructive: true
          focusable: true
          tooltipText: FoamyI18n.t("Remove this command")
          onClicked: root.removeApproval(approved.modelData.argv)
        }
      }
    }
  }
}
