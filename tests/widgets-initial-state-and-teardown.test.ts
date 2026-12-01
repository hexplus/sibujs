import { describe, expect, it } from "vitest";
import { fileUpload } from "../src/widgets/FileUpload";

// ---------------------------------------------------------------------------
// Widget initial state respects the widget's own invariants, and `bind()`
// teardown restores every DOM value it changed.
//
// THE DEFECTS:
// - accordion() seeded its state from `defaultExpanded` verbatim, so single mode
//   could start with several panels open, and unknown ids were kept.
// - tabs() accepted a disabled or nonexistent `defaultTab` as the active tab.
// - Tabs and Accordion toggled `panel.hidden`, and FileUpload overwrote
//   `input.accept`, `input.multiple`, the error region's text and
//   `data-drag-over`, without restoring any of them on teardown.
// ---------------------------------------------------------------------------

const box = (): HTMLElement => document.createElement("div");

describe("bind() teardown restores DOM state", () => {
  it("FileUpload restores accept, multiple, error text and data-drag-over", () => {
    const upload = fileUpload({ accept: "image/*", multiple: true, maxSize: 1 });
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".txt";
    input.multiple = false;
    const errorRegion = box();
    errorRegion.textContent = "Existing message";
    const dropZone = box();
    dropZone.setAttribute("data-drag-over", "custom");

    const teardown = upload.bind({ input, errorRegion, dropZone });
    expect(input.accept).toBe("image/*");
    expect(input.multiple).toBe(true);
    upload.addFiles([new File(["too big"], "big.png", { type: "image/png" })]);
    upload.setDragOver(true);
    expect(errorRegion.textContent).not.toBe("Existing message");
    expect(dropZone.getAttribute("data-drag-over")).toBe("true");

    teardown();
    expect(input.accept).toBe(".txt");
    expect(input.multiple).toBe(false);
    expect(errorRegion.textContent).toBe("Existing message");
    expect(dropZone.getAttribute("data-drag-over")).toBe("custom");

    teardown();
    expect(input.accept).toBe(".txt");
  });

  it("FileUpload removes attributes that did not exist before bind", () => {
    const upload = fileUpload({ accept: "image/*" });
    const input = document.createElement("input");
    input.type = "file";
    const dropZone = box();

    const teardown = upload.bind({ input, dropZone });
    expect(input.hasAttribute("accept")).toBe(true);
    expect(dropZone.hasAttribute("data-drag-over")).toBe(true);

    teardown();
    expect(input.hasAttribute("accept")).toBe(false);
    expect(input.hasAttribute("multiple")).toBe(false);
    expect(dropZone.hasAttribute("data-drag-over")).toBe(false);
  });
});
