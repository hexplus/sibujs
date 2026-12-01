// ---------------------------------------------------------------------------
// Sibu — Widgets
// Headless behaviour with no counterpart in sibujs-ui. The visual widgets
// (accordion, combobox, tabs, tooltip, select, popover, date picker, select
// menu) left in 5.0; sibujs-ui ships them.
//   import { fileUpload, contentEditable } from "sibujs/widgets";
// ---------------------------------------------------------------------------

export * from "./src/widgets/contentEditable";
export * from "./src/widgets/FileUpload";
export { isWidgetKeyEvent, widgetKeyOwner } from "./src/widgets/keyOwnership";
