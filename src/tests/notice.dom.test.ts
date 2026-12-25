// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform } from "obsidian";
import { installObsidianDom } from "./__mocks__/obsidianDom";
import { Notice } from "./__mocks__/obsidian"; // the stub itself: `Notice.instances` is not in the real typings
import { noticeWithActions } from "../ui/notice";

installObsidianDom();

/** The notice as the stub records it (what it says, how long it stays). */
const show = (...a: Parameters<typeof noticeWithActions>) => noticeWithActions(...a) as unknown as Notice;

/** Obsidian 1.16's own notice buttons, which the published typings (and so the stub) do not have yet. */
const giveNoticesButtons = () => {
  const added: Array<{ notice: Notice; label: string; run: () => void }> = [];
  (Notice.prototype as any).addButton = function (this: Notice, label: string, run: () => void) { added.push({ notice: this, label, run }); };
  return added;
};

describe("a notice with buttons", () => {
  beforeEach(() => { Notice.instances.length = 0; });
  afterEach(() => {
    delete (Notice.prototype as any).addButton;
    (Platform as any).isPhone = false;
  });

  it("without buttons is plain text everywhere", () => {
    (Platform as any).isPhone = true;
    const n = show("Just this.", [], 5000);
    expect(n.message).toBe("Just this.");
    expect(n.messageEl.childElementCount).toBe(0);
    expect(n.duration).toBe(5000);
  });

  it("on a phone whose Obsidian has notice buttons, is plain text with Obsidian's buttons, so Obsidian 1.16 draws it natively", () => {
    (Platform as any).isPhone = true;
    const added = giveNoticesButtons();
    const run = vi.fn();
    const n = show("Switch?", [{ label: "Switch", run }, { label: "Later", run: vi.fn() }], 15000);
    expect(n.message).toBe("Switch?");
    expect(n.messageEl.childElementCount).toBe(0);
    expect(added.map((a) => a.label)).toEqual(["Switch", "Later"]);
    const hide = vi.spyOn(n, "hide");
    added[0].run();
    expect(hide).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("on a phone with an older Obsidian (no notice buttons), and on a desktop, builds its own row of buttons", () => {
    for (const phone of [true, false]) {
      (Platform as any).isPhone = phone;
      if (!phone) giveNoticesButtons();
      const run = vi.fn();
      const n = show("Switch?", [{ label: "Switch", run }], 15000);
      expect(n.messageEl.firstElementChild!.textContent).toBe("Switch?");
      const button = n.messageEl.querySelector(".cci-notice-actions button") as HTMLButtonElement;
      expect(button.textContent).toBe("Switch");
      const hide = vi.spyOn(n, "hide");
      button.click();
      expect(hide).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(1);
    }
  });
});
