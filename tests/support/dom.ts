// Install before React and DOMPurify so feature detection
// uses the same document and event constructors as the interactions below.
import { JSDOM } from "jsdom";

const { window } = new JSDOM("<!doctype html>", {
  url: "http://localhost:3000/",
  pretendToBeVisual: true,
});
const browserGlobals = [
  "window",
  "self",
  "document",
  "location",
  "history",
  "navigator",
  "localStorage",
  "sessionStorage",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "Event",
  "EventTarget",
  "Node",
  "NodeFilter",
  "Element",
  "Text",
  "Range",
  "DOMParser",
  "XMLSerializer",
  "MutationObserver",
  "KeyboardEvent",
  "MouseEvent",
  "FocusEvent",
  "CompositionEvent",
  "HashChangeEvent",
  "PopStateEvent",
  "CustomEvent",
  "InputEvent",
  "StorageEvent",
  "File",
  "FileReader",
  "HTMLElement",
  "SVGElement",
  ...Object.getOwnPropertyNames(window).filter((name) =>
    /^HTML.*Element$/.test(name),
  ),
];
for (const name of browserGlobals) {
  const value = window[name];
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value:
      typeof value === "function" && /^[a-z]/.test(name)
        ? value.bind(window)
        : value,
  });
}
