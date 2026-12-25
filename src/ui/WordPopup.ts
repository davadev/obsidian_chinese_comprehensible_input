import { Notice, Platform } from "obsidian";
import type CciPlugin from "../main";
import { KnownAxes, WordRecord } from "../vocabulary/VocabularyTypes";
import { axesFromStatus } from "../vocabulary/axes";
import { clampGraphemes } from "../vocabulary/mnemonicText";
import { DictionaryCustomWord, DictionaryEntry } from "../dictionary/DictionaryTypes";
import { makeKey } from "../dictionary/normalizeChinese";
import { counterpartSurface, displayPinyin, displaySurface } from "../dictionary/displayForms";

export class WordPopup {
  private el: HTMLElement | null = null;
  /** The surface the user actually tapped. Kept so the headword always
   *  matches the characters on the page, and so `refresh()` does not have
   *  to read it back out of the DOM. */
  private surface = "";
  /** The click listener that closes the popup, and the document it listens on (the anchor's). */
  private outside: { doc: Document; handler: (e: MouseEvent) => void } | null = null;
  /** Sentence the clicked word was found in. Populated by the
   *  wordInteractionPlugin so the AI "Enhance" action has context to
   *  tune the rewritten dictionary entry. Empty when the click didn't
   *  resolve to a sentence (e.g. lone word in a heading). */
  private sentence = "";

  constructor(private plugin: CciPlugin) {}

  open(surface: string, anchor: HTMLElement, _ev: Event, sentence?: string): void {
    this.close();
    // The anchor's own document: Obsidian 1.16 can show views in a document of their own, and pop-outs have theirs.
    const doc = anchor.doc;
    (doc.activeElement as HTMLElement | null)?.blur?.();
    this.sentence = (sentence ?? "").trim();
    this.surface = surface;
    const rec = this.plugin.vocab.ensure(surface);

    if (this.plugin.settings.exposure.popupCountsAsExposure) {
      const noteKey = this.plugin.currentNoteKey();
      this.plugin.exposure.commit(surface, noteKey);
    }
    this.plugin.srs.applyPopupSignal(surface);

    const el = createDiv();
    el.className = "cci-popup";
    if (Platform.isMobile) el.classList.add("cci-bottom-sheet");

    this.renderInto(el, rec);
    doc.body.appendChild(el);
    this.position(el, anchor);
    this.el = el;

    const outside = {
      doc,
      handler: (e: MouseEvent) => {
        if (!this.el) return;
        if (e.composedPath().includes(this.el)) return;
        this.close();
      },
    };
    this.outside = outside;
    window.setTimeout(() => {
      if (this.outside === outside) doc.addEventListener("click", outside.handler);
    }, 0);
  }

  close(): void {
    if (this.outside) {
      this.outside.doc.removeEventListener("click", this.outside.handler);
      this.outside = null;
    }
    if (this.el && this.el.parentElement) {
      this.el.parentElement.removeChild(this.el);
    }
    this.el = null;
  }

  private position(el: HTMLElement, anchor: HTMLElement): void {
    if (el.classList.contains("cci-bottom-sheet")) return;
    const r = anchor.getBoundingClientRect();
    const win = anchor.win;
    const top = Math.min(win.innerHeight - el.offsetHeight - 12, r.bottom + 6);
    const left = Math.max(8, Math.min(win.innerWidth - el.offsetWidth - 8, r.left));
    el.style.top = `${top}px`;
    el.style.left = `${left}px`;
  }

  private currentAxes(rec: WordRecord): KnownAxes {
    return rec.axes ?? axesFromStatus(rec.status) ?? { chars: false, pinyin: false, meaning: false };
  }

  private renderInto(el: HTMLElement, rec: WordRecord): void {
    el.empty();

    // The tapped surface, not surfaces[0], which is merely the first form this word was ever seen in.
    const shown = this.surface;
    const dictTop = this.plugin.dictionary.lookup(shown)[0]
      ?? this.plugin.dictionary.lookup(rec.surfaces[0])[0];

    const script = this.plugin.settings.scriptVariant;
    const head = el.createDiv({ cls: "cci-popup-head" });
    // Exactly the characters the user tapped. Never a converted form: the
    // headword has to stay a surface `vocab.bySurface()` can resolve, because
    // refresh() re-reads the record by it after every marking action.
    head.textContent = shown;

    const pinyin = displayPinyin(dictTop, rec, this.plugin.settings.pronunciationRegion);
    if (pinyin) {
      const py = el.createDiv({ cls: "cci-popup-pinyin" });
      py.textContent = pinyin;
    }

    // The other script, but only when the mapping is unambiguous — see
    // displayForms.ts for why guessing is worse than saying nothing.
    const other = counterpartSurface(dictTop, shown, script, this.plugin.dictionary);
    if (other) {
      const tr = el.createDiv({ cls: "cci-popup-meta" });
      tr.createSpan({ text: `${other.label}:` });
      tr.createSpan({ text: other.value });
    }

    const defs = el.createDiv({ cls: "cci-popup-defs cci-popup-defs-scroll" });
    if (this.plugin.settings.mnemonicsFirst) this.renderMnemonic(defs, rec);
    for (const d of dictTop?.definitions ?? rec.definitions ?? []) defs.createDiv({ text: `• ${d}` });
    const grammar = dictTop?.grammar;
    if (grammar) {
      defs.createDiv({ cls: "cci-popup-grammar", text: `Grammar: ${grammar}` });
    }
    if (!this.plugin.settings.mnemonicsFirst) this.renderMnemonic(defs, rec);

    // Knowledge checkboxes — the primary marking control.
    this.renderAxesCheckboxes(el, rec);

    const meta = el.createDiv({ cls: "cci-popup-meta" });
    if (rec.hsk?.levels?.length) {
      meta.createSpan({ text: "HSK:" });
      meta.createSpan({ text: rec.hsk.levels.join("/") });
    }
    meta.createSpan({ text: "Seen:" });
    meta.createSpan({ text: String(rec.seenCount) });
    meta.createSpan({ text: "Last:" });
    meta.createSpan({ text: rec.lastSeenAt ? rec.lastSeenAt.slice(0, 10) : "—" });
    meta.createSpan({ text: "Status:" });
    meta.createSpan({ text: rec.status });
    meta.createSpan({ text: "Due:" });
    meta.createSpan({ text: rec.srs?.dueAt ? rec.srs.dueAt.slice(0, 10) : "—" });

    this.renderSparkline(el, rec);

    const actions = el.createDiv({ cls: "cci-popup-actions" });
    this.action(actions, "Ignore", () => {
      this.plugin.markWordIgnored(rec.surfaces[0]);
      this.refresh();
    });
    this.action(actions, "Mnemonic", () => this.openMnemonicEditor(rec));
    // Always offered: with AI not set up, pressing it explains what to do instead of hiding the feature.
    this.action(actions, "Explain", () => this.openExplain(rec));
    this.action(actions, "Edit", () => this.openDictionaryEditor(rec));
    this.maybeRenderEnhance(actions, rec);
    this.maybeRenderRevert(actions, rec);
  }

  /** The word's mnemonic, as shown on the card: the short emoji line, plus
   *  a `▾` that expands the story inline. Rendered above or below the
   *  definitions depending on `mnemonicsFirst`. The line is CSS-clamped —
   *  a pre-0.5.0 prose mnemonic that survived migration (because the
   *  record already had a story) must not be able to stretch the card. */
  private renderMnemonic(parent: HTMLElement, rec: WordRecord): void {
    const line = rec.mnemonic?.text?.trim() ?? "";
    const story = rec.mnemonic?.story?.trim() ?? "";
    if (!line && !story) return;

    const wrap = parent.createDiv({ cls: "cci-popup-mnemonic" });
    const head = wrap.createDiv({ cls: "cci-popup-mnemonic-head" });
    // With no emoji line — the state every pre-0.5.0 prose mnemonic lands in
    // after the v3 migration — preview the story itself rather than a
    // placeholder, so the user still recognises their own words.
    const collapsed = line || clampGraphemes(story);
    head.createSpan({ cls: "cci-popup-mnemonic-line", text: `🧠 ${collapsed}` });
    // No toggle when the collapsed row is already the whole story — it would
    // expand to identical text.
    if (!story || collapsed === story) return;

    const body = wrap.createDiv({ cls: "cci-popup-mnemonic-story" });
    body.setText(story);
    body.hide();
    const toggle = head.createEl("button", {
      cls: "cci-popup-mnemonic-toggle",
      text: "▾",
      attr: { "aria-label": "Show story" },
    });
    toggle.addEventListener("click", (e) => {
      e.stopPropagation();
      const showing = body.isShown();
      body.toggle(!showing);
      toggle.setText(showing ? "▾" : "▴");
    });
  }

  /** The single Mnemonic action (#49): read, write, or generate, all in
   *  one modal. The popup is closed as the modal opens, exactly like
   *  `openDictionaryEditor` — that is not cosmetic: `.cci-popup` (and
   *  `.cci-bottom-sheet` on mobile) carry z-indexes above Obsidian's modal
   *  layer, so leaving the card up traps the modal behind it. */
  private openMnemonicEditor(rec: WordRecord): void {
    const sentence = this.sentence;
    void import("./MnemonicModal").then(({ MnemonicModal }) => {
      new MnemonicModal(this.plugin.app, this.plugin, rec, sentence).open();
      this.close();
    });
  }

  /** The Explain action (#186): a thorough usage note, previewed before anything is saved. Closes the card first for the
   *  same z-index reason as the mnemonic editor above. */
  private openExplain(rec: WordRecord): void {
    // The form the learner reads, like the mnemonic editor: never a converted guess.
    const surface = displaySurface(rec, this.plugin.settings.scriptVariant, this.plugin.dictionary);
    this.plugin.openExplainModal(surface, this.sentence);
    this.close();
  }

  /** "Enhance" button — only shown when AI is enabled, a sentence was
   *  captured at click time, and there is something to rewrite: a custom
   *  word the user added (saved back into the custom-word map), or a native
   *  dictionary entry (saved as an override). A custom word wins when both
   *  exist, because `lookup()` shows the custom entry first, so an override
   *  on the native entry would change nothing the card displays. */
  private maybeRenderEnhance(parent: HTMLElement, rec: WordRecord): void {
    if (!this.plugin.settings.ai.enabled) return;
    if (!this.sentence) return;
    const surface = rec.surfaces[0];
    const custom = this.plugin.dictionaryCustomWords[surface];
    if (custom) {
      const btn = parent.createEl("button", { text: "Enhance" });
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!this.aiReady("Enhance")) return;
        void this.runEnhanceCustom(btn, custom, surface);
      });
      return;
    }
    const raw = this.plugin.dictionary.lookupRaw(surface);
    const rawTop = raw[0];
    if (!rawTop) return;
    const merged = this.plugin.dictionary.lookup(surface)[0] ?? rawTop;
    const btn = parent.createEl("button", { text: "Enhance" });
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!this.aiReady("Enhance")) return;
      void this.runEnhance(btn, rawTop, merged, surface);
    });
  }

  /** AI is switched on but may still have no key (OpenAI) or address (Ollama): say how to finish setting it up. */
  private aiReady(what: string): boolean {
    if (this.plugin.aiConfigured()) return true;
    this.plugin.promptAiSetup(what);
    this.close();
    return false;
  }

  /** "Revert" button — only shown when an override exists for the top
   *  native entry. Deletes the override so the next lookup falls back to
   *  CC-CEDICT. Manual-edit overrides revert the same way. */
  private maybeRenderRevert(parent: HTMLElement, rec: WordRecord): void {
    const surface = rec.surfaces[0];
    const raw = this.plugin.dictionary.lookupRaw(surface);
    const rawTop = raw[0];
    if (!rawTop) return;
    const key = makeKey(rawTop.simplified, rawTop.pinyin);
    if (!this.plugin.dictionaryOverrides[key]) return;
    const btn = parent.createEl("button", { text: "Revert" });
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.runRevert(key);
    });
  }

  private async runEnhance(
    btn: HTMLButtonElement,
    rawTop: DictionaryEntry,
    merged: DictionaryEntry,
    surface: string
  ): Promise<void> {
    btn.disabled = true;
    btn.textContent = "Enhancing…";
    try {
      const result = await this.plugin.enhance.enhance({
        surface,
        pinyin: merged.pinyin ?? rawTop.pinyin,
        traditional: merged.traditional ?? rawTop.traditional,
        currentDefinitions: merged.definitions ?? rawTop.definitions ?? [],
        sentence: this.sentence,
      });
      const key = makeKey(rawTop.simplified, rawTop.pinyin);
      const allowPinyin = !!this.plugin.settings.ai.enhanceCanRewritePinyin;
      // Spread any prior override so manually-edited fields (traditional,
      // hsk, notes, pinyin) survive an Enhance round-trip — without this,
      // setDictionaryOverride replaces the whole record and silently
      // drops everything except the AI-rewritten fields.
      const existing = this.plugin.dictionaryOverrides[key];
      await this.plugin.setDictionaryOverride(key, {
        ...existing,
        pinyin: allowPinyin && result.pinyin ? result.pinyin : existing?.pinyin,
        definitions: result.definitions,
        grammar: result.grammar,
        source: "ai",
        updatedAt: new Date().toISOString(),
      });
      new Notice("Dictionary entry enhanced.");
      this.refresh();
    } catch (err) {
      new Notice(`Enhance failed: ${(err as Error).message}`);
      btn.disabled = false;
      btn.textContent = "Enhance";
    }
  }

  /** Enhance for a word the user added themselves: same model call, but the result replaces the custom word's own
   *  definitions and grammar note. `setCustomWord` keeps `createdAt`; the spread keeps traditional and HSK. */
  private async runEnhanceCustom(btn: HTMLButtonElement, custom: DictionaryCustomWord, surface: string): Promise<void> {
    btn.disabled = true;
    btn.textContent = "Enhancing…";
    try {
      const result = await this.plugin.enhance.enhance({
        surface,
        pinyin: custom.pinyin,
        traditional: custom.traditional,
        currentDefinitions: custom.definitions,
        sentence: this.sentence,
      });
      const allowPinyin = !!this.plugin.settings.ai.enhanceCanRewritePinyin;
      await this.plugin.setCustomWord(surface, {
        ...custom,
        pinyin: allowPinyin && result.pinyin ? result.pinyin : custom.pinyin,
        definitions: result.definitions,
        grammar: result.grammar,
      });
      new Notice("Dictionary entry enhanced.");
      this.refresh();
    } catch (err) {
      new Notice(`Enhance failed: ${(err as Error).message}`);
      btn.disabled = false;
      btn.textContent = "Enhance";
    }
  }

  private async runRevert(key: string): Promise<void> {
    await this.plugin.deleteDictionaryOverride(key);
    new Notice("Reverted to original dictionary entry.");
    this.refresh();
  }

  private openDictionaryEditor(rec: WordRecord): void {
    const surface = rec.surfaces[0];
    const entries = this.plugin.dictionary.lookup(surface);
    const raw = this.plugin.dictionary.lookupRaw(surface);
    const custom = this.plugin.dictionaryCustomWords[surface];
    if (custom) {
      void import("./EditDictionaryModal").then(({ EditDictionaryModal }) => {
        new EditDictionaryModal(this.plugin.app, this.plugin, {
          mode: "custom",
          surface,
          isExistingCustom: true,
          initial: {
            traditional: custom.traditional,
            pinyin: custom.pinyin,
            definitions: custom.definitions,
            hskLevel: custom.hsk?.levels?.[0],
          },
        }).open();
        this.close();
      });
      return;
    }
    const top = entries[0];
    if (!top) {
      void import("./EditDictionaryModal").then(({ EditDictionaryModal }) => {
        new EditDictionaryModal(this.plugin.app, this.plugin, {
          mode: "custom",
          surface,
          initial: { pinyin: rec.pinyin },
        }).open();
        this.close();
      });
      return;
    }
    const rawTop = raw[0];
    void import("./EditDictionaryModal").then(({ EditDictionaryModal }) => {
      new EditDictionaryModal(this.plugin.app, this.plugin, {
        mode: "override",
        surface,
        originalEntry: rawTop ?? top,
        initial: {
          traditional: top.traditional,
          pinyin: top.pinyin,
          pinyinTaiwan: top.pinyinTaiwan,
          definitions: top.definitions,
          hskLevel: top.hsk?.levels?.[0],
        },
      }).open();
      this.close();
    });
  }

  private renderAxesCheckboxes(parent: HTMLElement, rec: WordRecord): void {
    const axes = this.currentAxes(rec);
    const wrap = parent.createDiv({ cls: "cci-popup-axes" });
    wrap.createDiv({ cls: "cci-popup-axes-hint", text: "I know:" });
    const row = wrap.createDiv({ cls: "cci-popup-axes-row" });

    const surface = rec.surfaces[0];
    const cb = (label: string, key: keyof KnownAxes) => {
      const item = row.createEl("label", { cls: "cci-popup-axis" });
      const input = item.createEl("input", { type: "checkbox" });
      input.checked = !!axes[key];
      item.createSpan({ text: label });
      input.addEventListener("change", (e) => {
        e.stopPropagation();
        const cur = this.currentAxes(this.plugin.vocab.bySurface(surface) ?? rec);
        cur[key] = input.checked;
        this.plugin.vocab.setAxes(surface, cur);
        this.plugin.refreshChineseViews();
        this.refresh();
      });
    };
    cb("Characters", "chars");
    cb("Pinyin", "pinyin");
    cb("Translation", "meaning");
  }

  private renderSparkline(el: HTMLElement, rec: WordRecord): void {
    const days = lastNDays(14);
    const counts = days.map((d) => rec.dailySeenCounts[d] ?? 0);
    const max = Math.max(1, ...counts);
    const svgNs = "http://www.w3.org/2000/svg";
    const svg = activeDocument.createElementNS(svgNs, "svg");
    svg.setAttribute("class", "cci-sparkline");
    svg.setAttribute("viewBox", `0 0 ${days.length * 10} 30`);
    counts.forEach((c, i) => {
      const h = Math.round((c / max) * 28);
      const r = activeDocument.createElementNS(svgNs, "rect");
      r.setAttribute("x", String(i * 10));
      r.setAttribute("y", String(30 - h));
      r.setAttribute("width", "8");
      r.setAttribute("height", String(h));
      r.setAttribute("fill", "currentColor");
      r.setAttribute("opacity", "0.55");
      svg.appendChild(r);
    });
    el.appendChild(svg);
  }

  private action(parent: HTMLElement, label: string, fn: () => void): void {
    const b = parent.createEl("button", { text: label });
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      fn();
    });
  }

  private refresh() {
    if (!this.el) return;
    // Read from the remembered surface, not the rendered headword: the DOM
    // is a display surface and need not be something bySurface() resolves.
    const rec = this.plugin.vocab.bySurface(this.surface);
    if (!rec) return;
    this.renderInto(this.el, rec);
  }
}

function lastNDays(n: number): string[] {
  const out: string[] = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
