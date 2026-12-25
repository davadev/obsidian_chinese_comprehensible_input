import { Platform, setIcon } from "obsidian";
import type CciPlugin from "../main";
import { ColorMode, DisplayMode, LineContent, ScriptVariant, ViewMode } from "../settings/types";
import { indexedSetChanged } from "../settings/scriptChange";
import { conflictDisabled } from "../editor/formatApply";
import {
  effectiveFormats,
  orderedFormatOptions,
  pickerFormatOptions,
  toggleFormat,
} from "../editor/formatOptions";
import { normalizeLine2Content, normalizeLine3Content } from "../editor/annotationLines";
import { overflowMenuTopPx } from "./overflowMenuLayout";
import { PHRASE_ACTIONS, phraseActionOf } from "../ai/phraseCost";
import {
  EINK_NUMBER_SCALE_MAX,
  EINK_NUMBER_SCALE_MIN,
  EINK_NUMBER_SCALE_STEP,
  clampEinkNumberScale,
  isEinkMode,
} from "./einkMode";

/**
 * Compact toolbar.
 *   Row 1: Edit | Known | Unknown | Partial | display select | overflow menu
 *   Row 2 (always present, may be empty): active-mode banner. Reserved
 *   height so toggling marking mode does not shift editor scroll position.
 */
export class ViewToolbar {
  private bannerEl!: HTMLElement;
  private statsEl: HTMLElement | null = null;
  /** How to close each menu that is open: removes it with its listeners and runs its `onClose`. */
  private readonly menuClosers = new Map<HTMLElement, () => void>();
  private formatLabelEl!: HTMLElement;
  private explainLabelEl!: HTMLElement;
  private getDocText: () => string;

  constructor(
    private plugin: CciPlugin,
    private container: HTMLElement,
    private onChange: () => void,
    getDocText?: () => string,
    private onCommitCustomWord?: (surface: string) => void
  ) {
    this.getDocText = getDocText ?? (() => "");
    this.render();
  }

  /** Close one menu the toolbar opened, listeners and all. */
  private closeMenu(menu: HTMLElement): void {
    this.menuClosers.get(menu)?.();
  }

  /** Close every menu the toolbar has open: the view is going away, so its menus must not stay on screen. */
  closeMenus(): void {
    for (const close of [...this.menuClosers.values()]) close();
  }

  refresh(): void {
    this.updateActiveStates();
    this.updateBanner();
    void this.updateBadge();
  }

  private render() {
    this.container.empty();
    this.container.addClass("cci-toolbar", "cci-toolbar-compact");

    const row = this.container.createDiv({ cls: "cci-toolbar-row" });

    // Desktop keeps the in-place edit toggle. On mobile the header action
    // (added in ChineseTextFileView via addAction) is the entry point — no
    // toolbar Edit button on mobile.
    if (!Platform.isMobile) {
      this.modeBtn(row, "pencil", "Edit", "edit");
    }
    this.modeBtn(row, "check-circle-2", "Known", "mark-known");
    this.modeBtn(row, "x-circle", "Unknown", "mark-unknown");
    this.modeBtn(row, "circle-help", "Partial", "mark-partial");

    if (this.onCommitCustomWord) {
      this.modeBtn(row, "square-plus", "Add custom word (tap chars)", "select-word");
    }

    this.formatModeBtn(row);
    this.explainModeBtn(row);

    this.colorModeBtn(row);

    const overflow = row.createEl("button", {
      cls: "clickable-icon cci-icon-btn cci-overflow-btn-trigger",
      attr: { "aria-label": "More", title: "More" },
    });
    setIcon(overflow, "more-horizontal");

    let menu: HTMLElement | null = null;
    overflow.addEventListener("click", (e) => {
      e.stopPropagation();
      if (menu) {
        this.closeMenu(menu);
        menu = null;
        return;
      }
      // The callback matters: before it existed, every path that closed the menu
      // WITHOUT going through this handler (outside click, Stats, Generate story)
      // left `menu` pointing at a detached node, so the next tap took the branch
      // above, removed nothing, and returned without reopening — one dead tap
      // every time. Mirrors buildFormatMenu's contract.
      menu = this.buildOverflowMenu(overflow, () => {
        menu = null;
      });
    });

    // Reserved slot: active marking banner, otherwise note vocabulary stats.
    this.bannerEl = this.container.createDiv({ cls: "cci-banner-slot" });
    this.updateBanner();
  }

  private modeBtn(parent: HTMLElement, icon: string, label: string, mode: ViewMode) {
    const b = parent.createEl("button", {
      cls: "clickable-icon cci-icon-btn",
      attr: { "aria-label": label, title: label, "data-mode": mode },
    });
    setIcon(b, icon);
    if (this.plugin.activeViewMode() === mode) b.addClass("is-active");
    b.addEventListener("click", () => {
      const cur = this.plugin.activeViewMode();
      this.plugin.setActiveViewMode(cur === mode ? "read" : mode);
      this.refresh();
    });
  }

  /**
   * The lightbulb tool: tap a first word and a last word, then explain or proof read the text between them (the choice is
   * the dropdown in its banner). It needs an AI provider, so a user who has set none up is told how to, instead of being
   * dropped into a mode that cannot work.
   */
  private explainModeBtn(parent: HTMLElement): void {
    const label = "Explain or proof read (tap first + last word)";
    const b = parent.createEl("button", {
      cls: "clickable-icon cci-icon-btn cci-explain-btn",
      attr: { "aria-label": label, title: label, "data-mode": "explain" },
    });
    setIcon(b, "lightbulb");
    if (this.plugin.activeViewMode() === "explain") b.addClass("is-active");
    b.addEventListener("click", () => {
      if (this.plugin.activeViewMode() === "explain") {
        this.plugin.setActiveViewMode("read");
        this.refresh();
        return;
      }
      if (!this.plugin.aiConfigured()) {
        this.plugin.promptAiSetup("Explain, proof read and simplify");
        return;
      }
      this.plugin.setActiveViewMode("explain");
      this.refresh();
    });
  }

  /**
   * Tri-state highlighter button (#21). Cycles:
   *   off → BLUE (add formatting) → RED (reverse = remove selected) → off.
   * Add/remove map to `settings.formatReverseMode`; the color is applied in
   * `styleFormatBtn` (also re-run from `updateActiveStates` on every refresh).
   */
  private formatModeBtn(parent: HTMLElement): void {
    const b = parent.createEl("button", {
      cls: "clickable-icon cci-icon-btn cci-format-btn",
      attr: { "data-mode": "format" },
    });
    setIcon(b, "highlighter");
    this.styleFormatBtn(b);
    b.addEventListener("click", () => {
      void (async () => {
        const inFormat = this.plugin.activeViewMode() === "format";
        const reverse = this.plugin.settings.formatReverseMode;
        if (!inFormat) {
          this.plugin.settings.formatReverseMode = false;
          await this.plugin.saveSettings();
          this.plugin.setActiveViewMode("format"); // → BLUE
        } else if (!reverse) {
          this.plugin.settings.formatReverseMode = true;
          await this.plugin.saveSettings();
          this.refresh(); // → RED
        } else {
          this.plugin.setActiveViewMode("read"); // → off
        }
      })();
    });
  }

  private styleFormatBtn(b: HTMLElement): void {
    const inFormat = this.plugin.activeViewMode() === "format";
    const reverse = this.plugin.settings.formatReverseMode;
    b.toggleClass("is-active", inFormat);
    b.toggleClass("cci-format-add", inFormat && !reverse);
    b.toggleClass("cci-format-remove", inFormat && reverse);
    const title = !inFormat
      ? "Highlighter (tap start + end word)"
      : reverse
      ? "Highlighter: remove — tap to exit"
      : "Highlighter: add — tap for remove mode";
    b.setAttribute("aria-label", title);
    b.setAttribute("title", title);
  }

  /**
   * One button for the colouring mode. It shows the mode that is ON and flips to the other on a tap, so it takes the room
   * of one short label instead of two pills, and the learner can still see what is active and what a tap will do.
   */
  private colorModeBtn(parent: HTMLElement): void {
    const LABEL: Record<ColorMode, string> = { status: "Status", hsk: "HSK" };
    const OTHER: Record<ColorMode, ColorMode> = { status: "hsk", hsk: "status" };
    const el = parent.createEl("button", { cls: "cci-color-mode-btn" });
    const paint = () => {
      const cur = this.plugin.settings.colorMode;
      el.setText(LABEL[cur]);
      el.setAttribute("data-color-mode", cur);
      const hint = `Colouring by ${LABEL[cur]}. Tap to colour by ${LABEL[OTHER[cur]]}.`;
      el.setAttribute("aria-label", hint);
      el.setAttribute("title", hint);
    };
    paint();
    el.addEventListener("click", () => {
      void (async () => {
        this.plugin.settings.colorMode = OTHER[this.plugin.settings.colorMode];
        await this.plugin.saveSettings();
        paint();
        this.onChange();
      })();
    });
  }

  private updateActiveStates() {
    const cur = this.plugin.activeViewMode();
    const btns = this.container.querySelectorAll<HTMLButtonElement>(".cci-icon-btn[data-mode]");
    btns.forEach((b) => {
      const m = b.getAttribute("data-mode");
      if (m === "format") {
        // Tri-state colors (blue add / red remove) instead of plain is-active.
        this.styleFormatBtn(b);
        return;
      }
      b.toggleClass("is-active", m === cur);
    });
  }

  private async updateBadge() {
    if (!this.statsEl) return;
    const text = this.getDocText();
    if (!text) {
      this.statsEl.textContent = "No Chinese words in this note";
      this.statsEl.setAttribute("data-state", "empty");
      return;
    }
    try {
      const s = await this.plugin.computeNoteStats(text);
      if (!this.statsEl) return;
      if (s.total === 0) {
        this.statsEl.textContent = "No Chinese words in this note";
        this.statsEl.setAttribute("data-state", "empty");
        return;
      }
      const pct = (n: number) => Math.round((n / s.total) * 100);
      const knownPct = pct(s.known);
      this.statsEl.textContent = `Known ${knownPct}% · Partial ${pct(s.partial)}% · Unknown ${pct(s.unknown)}% · New ${pct(s.newCount)}%${s.topHsk ? ` · Top HSK ${s.topHsk}` : ""}`;
      this.statsEl.setAttribute(
        "title",
        `${knownPct}% of ${s.total} words known · partial ${s.partial} · unknown ${s.unknown} · new ${s.newCount}${s.topHsk ? ` · top HSK ${s.topHsk}` : ""}`
      );
      this.statsEl.setAttribute(
        "data-state",
        knownPct >= 80 ? "high" : knownPct >= 50 ? "mid" : "low"
      );
    } catch {
      // Tokenizer not ready yet — leave placeholder.
    }
  }

  private updateBanner() {
    this.bannerEl.empty();
    const mode = this.plugin.activeViewMode();
    this.statsEl = null;
    if (mode === "read" || mode === "edit") {
      this.statsEl = this.bannerEl.createDiv({
        cls: "cci-note-stats-row",
        attr: { title: "Words in this note — tap for stats" },
      });
      this.statsEl.textContent = "Loading note stats...";
      this.statsEl.addEventListener("click", () => {
        void this.plugin.openStatsForNote(this.plugin.currentNoteKey());
      });
      void this.updateBadge();
      return;
    }
    if (mode === "select-word") {
      const banner = this.bannerEl.createDiv({ cls: "cci-banner is-select-word" });
      const surface = this.plugin.pendingCustomSurface;
      const label = surface
        ? `Selected: ${surface}`
        : "Tap one or more characters to build a custom word";
      banner.createSpan({ text: label });
      const create = banner.createEl("button", { text: "Create entry" });
      create.disabled = !surface;
      create.addEventListener("click", () => {
        const s = this.plugin.pendingCustomSurface;
        if (!s) return;
        this.onCommitCustomWord?.(s);
        this.plugin.setActiveViewMode("read");
        this.refresh();
      });
      const exit = banner.createEl("button", { text: "Cancel" });
      exit.addEventListener("click", () => {
        this.plugin.setActiveViewMode("read");
        this.refresh();
      });
      return;
    }
    if (mode === "format") {
      this.renderFormatBanner();
      return;
    }
    if (mode === "explain") {
      this.renderExplainBanner();
      return;
    }
    const cls =
      mode === "mark-known" ? "is-known" : mode === "mark-unknown" ? "is-unknown" : "is-partial";
    const label =
      mode === "mark-known"
        ? "Marking KNOWN — tap a word"
        : mode === "mark-unknown"
        ? "Marking UNKNOWN — tap a word"
        : "Marking PARTIAL — tap a word to open the checkboxes";
    const banner = this.bannerEl.createDiv({ cls: `cci-banner ${cls}` });
    banner.createSpan({ text: label });
    const exit = banner.createEl("button", { text: "Exit" });
    exit.addEventListener("click", () => {
      this.plugin.setActiveViewMode("read");
      this.refresh();
    });
  }

  private formatLabel(id: string): string {
    const opt = orderedFormatOptions(this.plugin.app, this.plugin.settings, true).find(
      (o) => o.id === id
    );
    return opt?.label ?? id;
  }

  private formatBannerText(): string {
    const enabled = effectiveFormats(this.plugin.settings);
    const reverse = this.plugin.settings.formatReverseMode;
    const pending = this.plugin.pendingFormatStart != null;
    const verb =
      enabled.length === 0
        ? "remove all formatting"
        : reverse
        ? "remove the selected formatting"
        : "add formatting";
    // After the first tap, confirm WHICH start was registered so the user knows
    // it took (no end preview — that would add a delay).
    if (pending) {
      const s = (this.plugin.pendingFormatStartSurface ?? "").trim();
      const startNote = s ? `Start “${s}” selected` : "Start selected";
      return `${startNote} — tap the end word to ${verb}`;
    }
    if (enabled.length === 0) {
      return `Formatting (clear) — tap start word, then end word to ${verb}`;
    }
    const names = enabled.map((f) => this.formatLabel(f)).join(", ");
    return `Formatting (${names}) — tap start word, then end word to ${verb}`;
  }

  private renderFormatBanner() {
    const banner = this.bannerEl.createDiv({ cls: "cci-banner is-format" });
    // Color the banner red while in remove (reverse) mode to match the button.
    banner.toggleClass("is-remove", this.plugin.settings.formatReverseMode);
    this.formatLabelEl = banner.createSpan({ text: this.formatBannerText() });

    const formatsBtn = banner.createEl("button", { text: "Formats ▾" });
    let menu: HTMLElement | null = null;
    formatsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (menu) {
        this.closeMenu(menu);
        menu = null;
        return;
      }
      menu = this.buildFormatMenu(formatsBtn, () => {
        menu = null;
      });
    });

    const exit = banner.createEl("button", { text: "Exit" });
    exit.addEventListener("click", () => {
      this.plugin.setActiveViewMode("read");
      this.refresh();
    });
  }

  private explainBannerText(): string {
    const verb = PHRASE_ACTIONS[phraseActionOf(this.plugin.settings.phraseAction)].verb;
    if (this.plugin.pendingPhraseStart != null) {
      const s = (this.plugin.pendingPhraseStartSurface ?? "").trim();
      return `${s ? `Start “${s}” selected` : "Start selected"} — tap the last word to ${verb}`;
    }
    return `Tap the first word, then the last word, to ${verb}`;
  }

  private renderExplainBanner(): void {
    const banner = this.bannerEl.createDiv({ cls: "cci-banner is-explain" });
    this.explainLabelEl = banner.createSpan({ text: this.explainBannerText() });
    const label = () => `${PHRASE_ACTIONS[phraseActionOf(this.plugin.settings.phraseAction)].label} ▾`;
    const pick = banner.createEl("button", { text: label() });
    let menu: HTMLElement | null = null;
    pick.addEventListener("click", (e) => {
      e.stopPropagation();
      if (menu) {
        this.closeMenu(menu);
        menu = null;
        return;
      }
      menu = this.buildChoiceMenu(
        pick,
        [
          { id: "explain", label: PHRASE_ACTIONS.explain.label },
          { id: "proofread", label: PHRASE_ACTIONS.proofread.label },
          { id: "simplify", label: PHRASE_ACTIONS.simplify.label },
        ],
        phraseActionOf(this.plugin.settings.phraseAction),
        (id) => {
          void (async () => {
            this.plugin.settings.phraseAction = phraseActionOf(id);
            await this.plugin.saveSettings();
            pick.setText(label());
            this.explainLabelEl.setText(this.explainBannerText());
          })();
        },
        () => {
          menu = null;
        }
      );
    });
    banner.createEl("button", { text: "Exit" }).addEventListener("click", () => {
      this.plugin.setActiveViewMode("read");
      this.refresh();
    });
  }

  /** A small pick-one menu under a banner button: the same floating menu as Formats, with a radio row per option. */
  private buildChoiceMenu(
    anchor: HTMLElement,
    options: Array<{ id: string; label: string }>,
    current: string,
    onPick: (id: string) => void,
    onClose: () => void
  ): HTMLElement {
    const menu = this.floatingMenu(anchor, onClose);
    for (const opt of options) {
      const item = menu.createDiv({ cls: "cci-overflow-item" });
      const radio = item.createEl("input", { type: "radio" });
      radio.name = "cci-choice";
      radio.checked = opt.id === current;
      item.createSpan({ text: opt.label });
      const choose = () => {
        radio.checked = true;
        onPick(opt.id);
        this.closeMenu(menu);
      };
      radio.addEventListener("change", choose);
      item.addEventListener("click", (ev) => {
        if (ev.target !== radio) choose();
      });
    }
    return menu;
  }

  private buildFormatMenu(anchor: HTMLElement, onClose: () => void): HTMLElement {
    const menu = this.floatingMenu(anchor, onClose);
    this.populateFormatMenu(menu);
    return menu;
  }

  /** The menu element positioned under `anchor`, with its outside-click, resize and rotation handling. */
  private floatingMenu(anchor: HTMLElement, onClose: () => void): HTMLElement {
    // The toolbar's own document and window, not the active ones: a pop-out, or a view Obsidian 1.16 shows in a
    // document of its own, must get the menu, the listeners and the measurements of the window it is in.
    const doc = anchor.doc;
    const win = anchor.win;
    const menu = createDiv();
    menu.className = "cci-overflow-menu";
    doc.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    // One number for both the offset and the height clamp — see
    // overflowMenuLayout.ts. The custom property is what lets the CSS max-height
    // subtract how far down the anchor sits.
    const top = overflowMenuTopPx(r.bottom, win.innerHeight);
    menu.style.top = `${top}px`;
    menu.style.setProperty("--cci-overflow-top", `${top}px`);
    menu.style.left = `${Math.max(8, r.left)}px`;

    // `closed` stops the deferred registration below: a resize can close the menu
    // first, and the timeout would then bind an orphaned document listener. Every
    // close removes all listeners and the `menuClosers` entry, so it runs once.
    let closed = false;
    const close = () => {
      closed = true;
      this.menuClosers.delete(menu);
      menu.remove();
      doc.removeEventListener("click", onDocClick, true);
      win.removeEventListener("resize", close);
      win.removeEventListener("orientationchange", close);
      onClose();
    };
    this.menuClosers.set(menu, close);
    const onDocClick = (ev: MouseEvent) => {
      if (!ev.composedPath().includes(menu) && ev.target !== anchor) close();
    };
    // Defer so the opening click doesn't immediately close it.
    window.setTimeout(() => {
      if (closed) return;
      doc.addEventListener("click", onDocClick, true);
    }, 0);
    // `top`, `left` and the height clamp are all snapshots of the anchor rect and
    // the viewport at open time, so a resize or rotation leaves the menu
    // mis-anchored horizontally as well as mis-sized. Closing is both simpler and
    // more correct than recomputing half of it.
    win.addEventListener("resize", close);
    win.addEventListener("orientationchange", close);
    return menu;
  }

  private populateFormatMenu(menu: HTMLElement): void {
    // Rebuild the rows in place after each toggle so conflict states refresh
    // without destroying the menu (which would detach the anchor and reposition
    // the popup at the top-left corner).
    const populate = () => {
      menu.empty();

      // Add vs remove is chosen by the tri-state highlighter button (blue/red),
      // not a checkbox here — this menu only arms WHICH formats are affected.
      const reverse = this.plugin.settings.formatReverseMode;
      const hint = menu.createDiv({ cls: "cci-overflow-hint" });
      hint.setText(reverse ? "Formats to remove" : "Formats to apply (none = remove)");

      const options = pickerFormatOptions(this.plugin.app, this.plugin.settings);
      for (const opt of options) {
        const id = opt.id;
        const enabled = effectiveFormats(this.plugin.settings);
        const item = menu.createDiv({ cls: "cci-overflow-item" });
        const cb = item.createEl("input", { type: "checkbox" });
        cb.checked = enabled.includes(id);
        // No conflict gating in reverse mode — you can remove several at once.
        cb.disabled = reverse ? false : conflictDisabled(id, enabled);
        if (opt.color) {
          const sw = item.createSpan({ cls: "cci-format-swatch" });
          sw.style.background = opt.color;
        }
        item.createSpan({ text: opt.label });
        if (cb.disabled) item.addClass("is-disabled");
        const toggle = () => {
          if (cb.disabled) return;
          void (async () => {
            this.plugin.settings.enabledFormats = toggleFormat(
              this.plugin.settings,
              id,
              cb.checked
            );
            await this.plugin.saveSettings();
            populate();
            this.formatLabelEl.setText(this.formatBannerText());
          })();
        };
        cb.addEventListener("change", toggle);
        item.addEventListener("click", (ev) => {
          if (ev.target !== cb && !cb.disabled) {
            cb.checked = !cb.checked;
            toggle();
          }
        });
      }
    };
    populate();
  }

  private buildOverflowMenu(anchor: HTMLElement, onClose: () => void): HTMLElement {
    // The toolbar's own document and window: see floatingMenu.
    const doc = anchor.doc;
    const win = anchor.win;
    const menu = createDiv();
    menu.className = "cci-overflow-menu";
    doc.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    // One number for both the offset and the height clamp — see
    // overflowMenuLayout.ts. The custom property is what lets the CSS max-height
    // subtract how far down the anchor sits.
    const top = overflowMenuTopPx(r.bottom, win.innerHeight);
    menu.style.top = `${top}px`;
    menu.style.setProperty("--cci-overflow-top", `${top}px`);
    menu.style.right = `${Math.max(8, win.innerWidth - r.right)}px`;

    // Single close path. Every caller below goes through it so the node, the
    // listeners and the trigger's reference are always torn down together.
    // `closed` stops the deferred registration below when a resize closed the
    // menu first; every close removes all listeners and the `menuClosers` entry,
    // so it runs once.
    let closed = false;
    const close = () => {
      closed = true;
      this.menuClosers.delete(menu);
      menu.remove();
      doc.removeEventListener("click", off);
      win.removeEventListener("resize", close);
      win.removeEventListener("orientationchange", close);
      onClose();
    };
    this.menuClosers.set(menu, close);
    const off = (e: MouseEvent) => {
      if (e.composedPath().includes(menu)) return;
      close();
    };

    // Returns the checkbox so a caller with several mutually-exclusive rows can
    // repaint the others — this menu stays open after a toggle and is never
    // rebuilt, so nothing else would.
    const checkRow = (label: string, get: () => boolean, set: (v: boolean) => Promise<void>) => {
      const item = menu.createDiv({ cls: "cci-overflow-item" });
      const cb = item.createEl("input", { type: "checkbox" });
      cb.checked = get();
      item.createSpan({ text: label });
      cb.addEventListener("change", () => {
        void (async () => {
          await set(cb.checked);
          this.onChange();
        })();
      });
      item.addEventListener("click", (ev) => {
        if (ev.target !== cb) cb.click();
      });
      return cb;
    };

    // Script first: on mobile, opening Settings mid-read to flip this is
    // painful, and a Traditional reader needs it before anything else works.
    //
    // Three explicit rows rather than one "Traditional characters" checkbox.
    // A checkbox has nowhere to put "Automatic": unchecking it would have to
    // mean Simplified, so from the default two taps would silently drop the
    // reader into the one mode where a Traditional note shatters into single
    // characters — with nothing said. Radio-style rows cost one extra line and
    // make the third state reachable, which is the point of the escape hatch.
    const scriptHint = menu.createDiv({ cls: "cci-overflow-hint" });
    scriptHint.setText("Script");
    // These three are one setting, so they have to behave like radios. The
    // menu stays open and is never rebuilt after a toggle, so every row has to
    // be repainted by hand — otherwise picking Traditional while Automatic is
    // checked leaves BOTH ticked, and clicking the already-active row unticks
    // it while the setting stays put.
    const scriptRows: { value: ScriptVariant; cb: HTMLInputElement }[] = [];
    const repaintScriptRows = () => {
      for (const r of scriptRows) r.cb.checked = this.plugin.settings.scriptVariant === r.value;
    };
    const scriptRow = (label: string, value: ScriptVariant) => {
      const cb = checkRow(
        label,
        () => this.plugin.settings.scriptVariant === value,
        async () => {
          if (this.plugin.settings.scriptVariant !== value) {
            const prev = this.plugin.settings.scriptVariant;
            this.plugin.settings.scriptVariant = value;
            // saveSettings routes through applyScriptSideEffects(), which
            // rebuilds the trie and re-tokenizes. The colour checkboxes below
            // get away with a plain redecorate; this one must not —
            // segmentation itself changes, and a redecorate would reuse the
            // stale tokens.
            await this.plugin.saveSettings();
            if (indexedSetChanged(prev, value)) this.plugin.offerReindexAfterScriptChange();
          }
          // Unconditional: a click on the already-active row still unticks its
          // own box, and only a repaint puts it back.
          repaintScriptRows();
        }
      );
      scriptRows.push({ value, cb });
    };
    scriptRow("Automatic", "auto");
    scriptRow("Traditional characters", "traditional");
    scriptRow("Simplified characters", "simplified");

    const hint = menu.createDiv({ cls: "cci-overflow-hint" });
    hint.setText(
      this.plugin.settings.colorMode === "hsk"
        ? "Show / hide HSK levels"
        : "Show / hide status colors"
    );
    if (this.plugin.settings.colorMode === "hsk") {
      const levels: Array<keyof typeof this.plugin.settings.showHskColors> = [
        "1", "2", "3", "4", "5", "6", "7",
      ];
      for (const lvl of levels) {
        checkRow(
          `HSK ${lvl}`,
          () => this.plugin.settings.showHskColors[lvl],
          async (v) => {
            this.plugin.settings.showHskColors[lvl] = v;
            await this.plugin.saveSettings();
          }
        );
      }
    } else {
      checkRow("Color known", () => this.plugin.settings.showKnownColor, async (v) => {
        this.plugin.settings.showKnownColor = v;
        await this.plugin.saveSettings();
      });
      checkRow("Color partial", () => this.plugin.settings.showPartialColor, async (v) => {
        this.plugin.settings.showPartialColor = v;
        await this.plugin.saveSettings();
      });
      checkRow("Color unknown", () => this.plugin.settings.showUnknownColor, async (v) => {
        this.plugin.settings.showUnknownColor = v;
        await this.plugin.saveSettings();
      });
      checkRow("Color new (untracked)", () => this.plugin.settings.showNewColor, async (v) => {
        this.plugin.settings.showNewColor = v;
        await this.plugin.saveSettings();
      });
    }

    const sep0 = menu.createDiv({ cls: "cci-overflow-sep" });
    sep0.setAttr("role", "separator");

    const displayHint = menu.createDiv({ cls: "cci-overflow-hint" });
    displayHint.setText("Display mode");
    const radioRow = (label: string, value: DisplayMode) => {
      const item = menu.createDiv({ cls: "cci-overflow-item" });
      const cb = item.createEl("input", { type: "radio" });
      cb.name = "cci-display-mode";
      cb.checked = this.plugin.settings.defaultDisplayMode === value;
      item.createSpan({ text: label });
      cb.addEventListener("change", () => {
        void (async () => {
          if (!cb.checked) return;
          this.plugin.settings.defaultDisplayMode = value;
          await this.plugin.saveSettings();
          this.onChange();
        })();
      });
      item.addEventListener("click", (ev) => {
        if (ev.target !== cb) cb.click();
      });
    };
    // Labels name the CONTENT the user has chosen for each row (#56) rather
    // than hardcoding "pinyin" / "pinyin + gloss", which stopped being true
    // once the rows became configurable.
    const CONTENT_LABEL: Record<LineContent, string> = {
      pinyin: "pinyin",
      english: "English",
      mnemonic: "mnemonic",
    };
    // Normalised through the same helper the renderer uses, so the label can
    // never name a row the reader is not actually being shown.
    const l2 = CONTENT_LABEL[normalizeLine2Content(this.plugin.settings.line2Content)];
    const l3 = CONTENT_LABEL[normalizeLine3Content(this.plugin.settings.line3Content)];
    radioRow(`2-line (${l2})`, "two-line");
    radioRow(`3-line (${l3} + ${l2})`, "three-line");
    radioRow("None (no inline annotation)", "none");

    const sepDisplay = menu.createDiv({ cls: "cci-overflow-sep" });
    sepDisplay.setAttr("role", "separator");

    checkRow("Known-word popups", () => this.plugin.settings.knownWordPopups, async (v) => {
      this.plugin.settings.knownWordPopups = v;
      await this.plugin.saveSettings();
    });

    const sep1 = menu.createDiv({ cls: "cci-overflow-sep" });
    sep1.setAttr("role", "separator");

    /** One labelled range row. Four of these differ only in bounds, formatting
     *  and which setting they write, so they share a builder rather than
     *  repeating the save/relabel/onChange dance four times. */
    const sliderRow = (
      label: string,
      opts: {
        min: number;
        max: number;
        step: number;
        value: number;
        format: (v: number) => string;
        apply: (v: number) => void;
      }
    ): void => {
      const row = menu.createDiv({ cls: "cci-overflow-item cci-overflow-slider" });
      row.createSpan({ text: label });
      const input = row.createEl("input", { type: "range" });
      input.min = String(opts.min);
      input.max = String(opts.max);
      input.step = String(opts.step);
      input.value = String(opts.value);
      const valueLabel = row.createSpan({
        cls: "cci-slider-value",
        text: opts.format(opts.value),
      });
      input.addEventListener("input", () => {
        void (async () => {
          const v = parseFloat(input.value);
          opts.apply(v);
          valueLabel.setText(opts.format(v));
          await this.plugin.saveSettings();
          // Applies the CSS variables and restores the scroll position.
          this.onChange();
        })();
      });
    };

    sliderRow("Font size", {
      min: 14,
      max: 40,
      step: 1,
      value: this.plugin.settings.readerFontPx ?? 22,
      format: (v) => `${v}px`,
      apply: (v) => (this.plugin.settings.readerFontPx = v),
    });

    sliderRow("Line spacing", {
      min: 0.15,
      max: 1.2,
      step: 0.05,
      value: this.plugin.settings.readerLineSpacing ?? 1.0,
      format: (v) => `${v.toFixed(2)}×`,
      apply: (v) => (this.plugin.settings.readerLineSpacing = v),
    });

    // #103: mirrored here from Settings because it is something a reader
    // adjusts while reading, like font size — not once during setup.
    sliderRow("Annotation size", {
      min: 50,
      max: 200,
      step: 5,
      value: this.plugin.settings.annotationScalePercent ?? 100,
      format: (v) => `${v}%`,
      apply: (v) => (this.plugin.settings.annotationScalePercent = v),
    });

    // E-ink mode's level number, beside the other size controls for the same
    // reason annotation size is here: it can only be judged by looking at the
    // page. Present only when the numbers exist — E-ink mode on AND HSK colour
    // mode — so it is never a slider that does nothing. The menu is rebuilt each
    // time it opens, so this is evaluated fresh. Goes through the same onChange()
    // as its neighbours, which redecorates (CodeMirror re-measures) and restores
    // the reader's place.
    if (isEinkMode(this.plugin.settings) && this.plugin.settings.colorMode === "hsk") {
      sliderRow("Level-number size", {
        min: EINK_NUMBER_SCALE_MIN,
        max: EINK_NUMBER_SCALE_MAX,
        step: EINK_NUMBER_SCALE_STEP,
        value: clampEinkNumberScale(this.plugin.settings.einkNumberScalePercent),
        format: (v) => `${v}%`,
        apply: (v) => (this.plugin.settings.einkNumberScalePercent = v),
      });
    }

    const sep2 = menu.createDiv({ cls: "cci-overflow-sep" });
    sep2.setAttr("role", "separator");

    const stats = menu.createEl("button", { cls: "cci-overflow-btn", text: "Stats" });
    stats.addEventListener("click", () => {
      close();
      void this.plugin.openStatsView();
    });
    const story = menu.createEl("button", { cls: "cci-overflow-btn", text: "Generate story" });
    story.addEventListener("click", () => {
      close();
      this.plugin.openGenerateStoryModal();
    });
    const mnemonics = menu.createEl("button", { cls: "cci-overflow-btn", text: "Mnemonics for this note…" });
    mnemonics.addEventListener("click", () => {
      close();
      this.plugin.openBatchMnemonicModal(this.getDocText());
    });

    // Defer so the opening click doesn't immediately close it.
    window.setTimeout(() => {
      if (closed) return;
      doc.addEventListener("click", off);
    }, 0);
    // `top`, `right` and the height clamp are all snapshots of the anchor rect and
    // the viewport at open time, so a resize or rotation leaves the menu
    // mis-anchored horizontally as well as mis-sized. Closing is both simpler and
    // more correct than recomputing half of it.
    win.addEventListener("resize", close);
    win.addEventListener("orientationchange", close);
    return menu;
  }
}
