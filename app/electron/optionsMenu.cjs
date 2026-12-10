// The native Options menu: one entry per Settings section, in the Settings navigation order
// (app/src/components/settingsSections.ts). optionsMenu.test.mjs keeps the two lists in step.

/** [section id, menu label] per group; a separator goes between groups. */
const OPTIONS_GROUPS = [
  [
    ["files", "Files & Links…"],
    ["sync", "Sync & Backup…"],
    ["connectors", "Account connectors…"],
    ["vaults", "Vaults…"],
    ["repos", "Repos…"],
    ["queues", "Queues…"],
    ["calendars", "Calendars…"],
    ["boards", "Boards…"],
    ["echoes", "Echoes…"],
    ["workflow", "Workflow…"],
    ["clocks", "Clocks…"],
  ],
  [
    ["general", "Appearance…"],
    ["terminal", "Terminal…"],
    ["editor", "Editor…"],
  ],
];

/** The Options submenu; `open(id)` opens Settings at that section. */
function optionsSubmenu(open) {
  const items = [{ label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => open("general") }];
  for (const group of OPTIONS_GROUPS) {
    items.push({ type: "separator" });
    for (const [id, label] of group) items.push({ label, click: () => open(id) });
  }
  items.push({ type: "separator" }, { label: "About BRAIN2", click: () => open("about") });
  return items;
}

module.exports = { OPTIONS_GROUPS, optionsSubmenu };
