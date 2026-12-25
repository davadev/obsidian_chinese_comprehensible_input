import { Notice, Platform, TextFileView, WorkspaceLeaf } from "obsidian";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxHighlighting } from "@codemirror/language";
import type CciPlugin from "../main";
import { PLUGIN_ICON, VIEW_TYPE_CHINESE } from "../constants";
import { ViewToolbar } from "./ViewToolbar";
import { applyEinkToRoot } from "./einkMode";
import { cciMarkdownHighlight } from "../editor/markdownHighlight";
import { buildChineseDecorations, cciRedecorateEffect, cciReTokenizeEffect } from "../editor/chineseDecorations";
import { wordInteractionPlugin } from "../editor/wordInteractionPlugin";
import { buildMarkdownRendering, markdownLinkClickHandler } from "../editor/markdownRendering";
import {
  buildFormatChanges,
  buildRemoveFormatChanges,
  buildUnformatChanges,
  formattingPreservesContent,
} from "../editor/formatApply";
import type { HighlightWrap } from "../editor/highlightPalette";

/**
 * Splits a Markdown file's YAML `---` … `---` frontmatter from its body.
 * Returns `{ frontmatter: "", body: data }` when no frontmatter is present.
 * The closing newline after the second `---` is included in `frontmatter`
 * so the body starts cleanly. Pure string ops — no CM6 dependency.
 */
function splitFrontmatter(data: string): { frontmatter: string; body: string } {
  if (!data.startsWith("---")) return { frontmatter: "", body: data };
  const firstNL = data.indexOf("\n");
  if (firstNL === -1) return { frontmatter: "", body: data };
  if (data.substring(0, firstNL).trim() !== "---") return { frontmatter: "", body: data };
  let pos = firstNL + 1;
  for (let i = 0; i < 200 && pos <= data.length; i++) {
    const nextNL = data.indexOf("\n", pos);
    const lineEnd = nextNL === -1 ? data.length : nextNL;
    if (data.substring(pos, lineEnd).trim() === "---") {
      const cut = nextNL === -1 ? data.length : nextNL + 1;
      return { frontmatter: data.substring(0, cut), body: data.substring(cut) };
    }
    if (nextNL === -1) break;
    pos = nextNL + 1;
  }
  return { frontmatter: "", body: data };
}

/**
 * Custom view that owns its own CodeMirror 6 editor pointed at the underlying
 * Markdown file. Extends TextFileView so Obsidian wires save/load and the
 * file lifecycle correctly across mobile and desktop.
 */
export class ChineseTextFileView extends TextFileView {
  private toolbar: ViewToolbar | null = null;
  private previewActionsEl: HTMLElement | null = null;
  private editorContainer: HTMLElement | null = null;
  private editor: EditorView | null = null;
  private editableComp = new Compartment();
  private suppressNextSetData = false;
  /**
   * YAML frontmatter is stripped before reaching the editor and re-prefixed
   * on save. The editor never sees the `---` … `---` block, which keeps the
   * Chinese decoration pipeline simple and avoids the CM6 layout breakage
   * that plagued the in-editor hide attempts (0.1.13 / 0.1.14).
   */
  private frontmatterText = "";

  constructor(leaf: WorkspaceLeaf, private plugin: CciPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_CHINESE;
  }

  getDisplayText(): string {
    return this.file ? `中文: ${this.file.basename}` : "Chinese Learning";
  }

  getIcon(): string {
    return PLUGIN_ICON;
  }

  // TextFileView API ---------------------------------------------------

  getViewData(): string {
    if (!this.editor) return this.data;
    return this.frontmatterText + this.editor.state.doc.toString();
  }

  setViewData(data: string, _clear: boolean): void {
    this.data = data;
    this.refreshPreviewActions();
    if (this.suppressNextSetData) {
      this.suppressNextSetData = false;
      return;
    }
    const split = splitFrontmatter(data);
    this.frontmatterText = split.frontmatter;
    void this.swapDocContent(split.body);
  }

  /**
   * Replace the editor's document with the new file's body. We must
   * pre-warm the tokenizer BEFORE dispatching so the Chinese decoration
   * plugin's synchronous build path hits a populated cache for the new
   * content. Then dispatch the doc change together with
   * `cciRedecorateEffect` so both decoration plugins rebuild against the
   * new content immediately — otherwise an in-flight tokenize from the
   * previous file can leave `this.tokenPromise` non-null and the new
   * doc's scheduleTokenize is skipped. This was the bug where clicking
   * a wikilink loaded the target text but left it unannotated.
   */
  private async swapDocContent(visible: string): Promise<void> {
    if (!this.editor) {
      this.ensureEditor(visible);
      return;
    }
    try {
      await this.plugin.tokenizer.tokenize(visible);
    } catch {
      // dictionary not ready — the existing async path will still
      // dispatchRedecorate when tokens land.
    }
    if (!this.editor) return;
    const current = this.editor.state.doc.toString();
    if (current !== visible) {
      this.editor.dispatch({
        changes: { from: 0, to: current.length, insert: visible },
        effects: cciRedecorateEffect.of(null),
      });
    } else {
      this.editor.dispatch({ effects: cciRedecorateEffect.of(null) });
    }
  }

  clear(): void {
    this.frontmatterText = "";
    if (this.editor) {
      this.editor.dispatch({
        changes: { from: 0, to: this.editor.state.doc.length, insert: "" },
      });
    }
  }

  // Lifecycle ----------------------------------------------------------

  async onOpen(): Promise<void> {
    this.containerEl.children[1].empty();
    this.containerEl.children[1].addClass("cci-view");
    this.applyReaderFont();
    this.applyReaderLineSpacing();
    this.applyAnnotationScales();
    this.applyDisplayAttr();

    const top = this.containerEl.children[1].createDiv({ cls: "cci-toolbar-wrap" });
    this.toolbar = new ViewToolbar(
      this.plugin,
      top,
      () => this.handleToolbarChange(),
      () => this.editor?.state.doc.toString() ?? this.data ?? "",
      (surface) => void this.openAddCustomWord(surface)
    );
    this.previewActionsEl = this.containerEl.children[1].createDiv({ cls: "cci-preview-actions" });
    this.refreshPreviewActions();

    this.editorContainer = this.containerEl.children[1].createDiv({ cls: "cci-editor" });
    const split = splitFrontmatter(this.data ?? "");
    this.frontmatterText = split.frontmatter;
    // Pre-warm the shared token cache BEFORE creating the editor. The
    // decoration ViewPlugin's constructor reads the cache synchronously and
    // builds decorations in time for the first paint, so the user sees
    // annotations on first open without having to toggle the display mode.
    try {
      await this.plugin.tokenizer.tokenize(split.body);
    } catch {
      // tokenizer not ready (no dictionary yet) — the ViewPlugin will fall
      // back to its async path and dispatchRedecorate when it finishes
    }
    this.ensureEditor(split.body);
    this.refreshPreviewActions();
    // After the dictionary is warm (the tokenize above), so the detector has
    // the traditional-form index it needs.
    this.plugin.maybeSuggestTraditional(split.body);

    // Header action next to the standard view controls — single-tap path to
    // Obsidian's Markdown view in edit mode. Matches the affordance position
    // of Obsidian's own read/edit toggle on MarkdownView.
    this.addAction("pencil", "Edit in Markdown", () => void this.openAsRegularMarkdown());

    // One clean redecorate after the first paint settles. On startup (Obsidian
    // restoring this note) the editor can paint before the tokenizer is warm,
    // which left highlight + ruby decorations in a transient duplicated state
    // until the view was reopened. This forces a stable rebuild of the
    // decoration sets once layout has settled.
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => this.redecorate());
    });
  }

  /**
   * Display-mode / font toggle from the toolbar. Does NOT rebuild the
   * editor — that path destroys the EditorView and races CM6's first
   * measure on rebuild, which is what kept losing the scroll position.
   * Instead: capture the topmost-visible doc offset, change CSS + ask
   * the decoration plugin to redecorate, then scroll the captured
   * offset back to the top of the viewport on the next frame.
   */
  /**
   * Re-apply appearance settings to an already-open view.
   *
   * `refreshChineseViews()` only redecorates — it never re-applies the CSS
   * variables — so before this existed, changing the reader font size from the
   * Settings tab did nothing until the view was reopened. The toolbar's copy of
   * that control worked only because it routed through `handleToolbarChange`.
   *
   * Delegating here rather than calling the appliers directly is deliberate:
   * changing the font reflows the editor and loses the scroll position, and
   * `handleToolbarChange` is the path that captures and restores it.
   *
   * `redecorate: false` because the size settings are pure CSS — no decoration
   * depends on them — and the Settings tab has already redecorated via
   * `refreshChineseViews()` by the time it calls this. Redecorating again would
   * mean two full passes over every open view for every tick of a slider drag.
   */
  applySettingsToView(): void {
    this.handleToolbarChange({ redecorate: false });
  }

  private handleToolbarChange(opts: { redecorate?: boolean } = {}): void {
    let topOffset = 0;
    if (this.editor) {
      try {
        topOffset = this.editor.lineBlockAtHeight(
          this.editor.scrollDOM.scrollTop + 1
        ).from;
      } catch {
        topOffset = 0;
      }
    }
    this.applyReaderFont();
    this.applyReaderLineSpacing();
    this.applyAnnotationScales();
    this.applyDisplayAttr();
    if (opts.redecorate !== false) this.redecorate();
    this.toolbar?.refresh();
    if (this.editor) {
      const target = Math.min(topOffset, this.editor.state.doc.length);
      window.requestAnimationFrame(() => {
        try {
          this.editor?.dispatch({
            effects: EditorView.scrollIntoView(target, { y: "start" }),
          });
        } catch {
          // best-effort
        }
      });
    }
  }

  applyReaderFont(): void {
    const root = this.containerEl.children[1] as HTMLElement;
    const px = Math.max(12, Math.min(48, this.plugin.settings.readerFontPx ?? 22));
    root.style.setProperty("--cci-reader-font", `${px}px`);
  }

  applyReaderLineSpacing(): void {
    const root = this.containerEl.children[1] as HTMLElement;
    const m = Math.max(0.15, Math.min(1.5, this.plugin.settings.readerLineSpacing ?? 1.0));
    root.style.setProperty("--cci-line-spacing", String(m));
  }

  /**
   * Per-row scale factors (#103). Written to the view root — NOT document.body
   * — so they sit on the same element as `--cci-reader-font` and stay scoped to
   * the reading view rather than leaking into the rest of the vault.
   *
   * Stored as an integer percent; styles.css wants a multiplier. Clamped here
   * as well as in the slider, because settings also arrive by import and by
   * sync mirror, neither of which passes through the settings tab — and the
   * floor must match the slider's or such a value is silently pulled back up.
   */
  applyAnnotationScales(): void {
    const root = this.containerEl.children[1] as HTMLElement;
    const pct = Math.max(50, Math.min(200, this.plugin.settings.annotationScalePercent ?? 100));
    root.style.setProperty("--cci-annotation-scale", String(pct / 100));
  }

  applyDisplayAttr(): void {
    const root = this.containerEl.children[1] as HTMLElement;
    root.setAttribute("data-display", this.plugin.settings.defaultDisplayMode);
    // E-ink mode rides the same path as the display attribute: this runs from
    // onOpen() and from handleToolbarChange(), so first paint and every live
    // change are both covered with no new call site. It must stay on that path
    // rather than become a bare CSS-variable write: handleToolbarChange and the
    // persist() that precedes it redecorate, which makes CodeMirror re-measure.
    // Without that, a change that rewraps text leaves its cached line heights
    // stale and clicks land on the wrong word (measured: 38 mis-hits -> 0).
    applyEinkToRoot(root, this.plugin.settings);
  }

  async onClose(): Promise<void> {
    // The word card and the toolbar's menus hang in the page's body, not in this view: without this they stayed on
    // screen over whatever came next (on a phone, the card's bottom sheet over the next note).
    this.plugin.closeWordPopup();
    this.toolbar?.closeMenus();
    if (this.editor) {
      this.editor.destroy();
      this.editor = null;
    }
    this.plugin.exposure.resetSession();
  }

  /** Toolbar callback — opens the EditDictionaryModal in custom-word mode. */
  private async openAddCustomWord(surface: string): Promise<void> {
    const cleaned = surface.replace(/\s+/g, "");
    if (!cleaned) {
      new Notice("Select one or more Chinese characters first.");
      return;
    }
    const { EditDictionaryModal } = await import("../ui/EditDictionaryModal");
    const existing = this.plugin.dictionaryCustomWords[cleaned];
    new EditDictionaryModal(this.plugin.app, this.plugin, {
      mode: "custom",
      surface: cleaned,
      isExistingCustom: !!existing,
      initial: existing
        ? {
            traditional: existing.traditional,
            pinyin: existing.pinyin,
            definitions: existing.definitions,
            hskLevel: existing.hsk?.levels?.[0],
          }
        : { pinyin: this.guessPinyinForSurface(cleaned) },
    }).open();
  }

  /**
   * Build a best-effort pinyin pre-fill by looking up each character in
   * the dictionary and concatenating the top entry's pinyin. The user can
   * still overwrite the field; this only saves typing for the common case
   * (proper names whose characters are individually in the dictionary).
   */
  private guessPinyinForSurface(surface: string): string {
    // If the whole surface already resolves to a dictionary entry, use it.
    const whole = this.plugin.dictionary.lookup(surface)[0];
    if (whole?.pinyin) return whole.pinyin;
    const parts: string[] = [];
    for (const ch of Array.from(surface)) {
      const entry = this.plugin.dictionary.lookup(ch)[0];
      if (entry?.pinyin) parts.push(entry.pinyin);
    }
    return parts.join(" ");
  }

  /**
   * Swap the current leaf to Obsidian's built-in Markdown editor on the
   * same file. To come back, the user hits the "Open in Chinese
   * Learning View" ribbon icon (registered in main.ts onload).
   */
  private async openAsRegularMarkdown(): Promise<void> {
    const file = this.file;
    if (!file) return;
    await this.leaf.setViewState({
      type: "markdown",
      state: { file: file.path, mode: "source" },
    });
  }

  refreshToolbar(): void {
    this.toolbar?.refresh();
    this.refreshPreviewActions();
  }

  private refreshPreviewActions(): void {
    const host = this.previewActionsEl;
    if (!host) return;
    host.empty();
    const file = this.file;
    if (!file || file.path !== this.plugin.story.previewPath()) return;

    host.createSpan({ cls: "cci-preview-actions-label", text: "Unsaved smart story preview" });
    const save = host.createEl("button", { text: "Save as note" });
    save.addEventListener("click", () => {
      void (async () => {
      try {
        const saved = await this.plugin.story.commitPreviewAsNote({
          story: { textChinese: "", title: "", targetLevel: "", glossary: [], targetWordsUsed: [] },
          targets: [],
          targetHsk: "0",
          score: 0,
          file,
          iterations: 0,
        });
        new Notice(`Saved to ${saved.path}.`);
        await this.plugin.openFileInChineseView(saved);
      } catch (err) {
        new Notice("Save failed: " + (err as Error).message);
      }
      })();
    });

    const discard = host.createEl("button", { text: "Discard" });
    discard.addEventListener("click", () => {
      void (async () => {
      try {
        await this.plugin.app.fileManager.trashFile(file);
      } catch {
        // best-effort: file may already be gone
      }
      await this.openSmartStories();
      })();
    });

    const regen = host.createEl("button", { text: "Generate again" });
    regen.addEventListener("click", () => {
      void (async () => {
      regen.setAttribute("disabled", "true");
      regen.setText("Generating...");
      try {
        await this.plugin.story.deletePreview({
          story: { textChinese: "", title: "", targetLevel: "", glossary: [], targetWordsUsed: [] },
          targets: [],
          targetHsk: "0",
          score: 0,
          file,
          iterations: 0,
        });
        const settings = this.plugin.settings;
        const preview = await this.plugin.story.generatePreview({
          dueCount: settings.story.defaultDueCount,
          lengthChars: settings.story.defaultLengthChars,
          style: settings.story.defaultStyle,
          targetHsk: "auto",
          includeGlossary: settings.story.includeGlossary,
        });
        await this.plugin.openFileInChineseView(preview.file);
      } catch (err) {
        new Notice("Generation failed: " + (err as Error).message);
        regen.setText("Generate again");
        regen.removeAttribute("disabled");
      }
      })();
    });

    const back = host.createEl("button", { text: "Back to smart stories" });
    back.addEventListener("click", () => void this.openSmartStories());
  }

  private async openSmartStories(): Promise<void> {
    this.plugin.settings.flashcardsMode = "smart";
    await this.plugin.saveSettings();
    await this.plugin.openStatsView();
  }

  private ensureEditor(initialDoc: string): void {
    if (!this.editorContainer) return;
    if (this.editor) {
      this.editor.destroy();
      this.editor = null;
    }
    const state = EditorState.create({
      doc: initialDoc,
      extensions: [
        EditorView.lineWrapping,
        // The GFM flavour, not the CommonMark default: `~~strike~~` (the Strikethrough format) is only parsed there, and
        // both the hidden `~~` marks and the line-through style hang off that node.
        markdown({ base: markdownLanguage }),
        syntaxHighlighting(cciMarkdownHighlight),
        buildChineseDecorations(this.plugin),
        buildMarkdownRendering(this.plugin),
        markdownLinkClickHandler(this.plugin),
        wordInteractionPlugin(this.plugin),
        EditorView.updateListener.of((u) => {
          if (!u.docChanged) return;
          // Only treat USER-originated edits as save triggers. Programmatic
          // dispatches (clear() before a file load, setViewData applying
          // new file contents, our own redecorate effects) carry no
          // userEvent annotation and must not write to disk — otherwise
          // a file load will save empty content over the new file before
          // setViewData has had a chance to inject it. That bug surfaced
          // when wikilink clicks started routing through
          // openFileInChineseView and overwrote the target file.
          const userEdit = u.transactions.some(
            (tr) => typeof tr.annotation === "function" && tr.annotation(Transaction.userEvent)
          );
          if (!userEdit) {
            this.toolbar?.refresh();
            return;
          }
          this.suppressNextSetData = true;
          this.requestSave();
          this.toolbar?.refresh();
        }),
        this.editableComp.of(EditorView.editable.of(this.plugin.activeViewMode() === "edit")),
      ],
    });
    this.editor = new EditorView({
      state,
      parent: this.editorContainer,
    });

    // iOS: a tap in a non-edit mode can leave `contentDOM` focused (no keyboard,
    // since the view is read-only there). The first tap on a header action like
    // "Edit in Markdown" is then swallowed dismissing that focus, so it takes two
    // taps. Keep the editor unfocused outside edit mode — only the caret/keyboard
    // focus is dropped; CM keeps selection in its state and scroll is independent,
    // so no positions are lost. Mobile-only so desktop text selection is intact.
    this.editor.contentDOM.addEventListener("focusin", () => {
      if (!Platform.isMobile) return;
      if (this.plugin.activeViewMode() === "edit") return;
      window.setTimeout(() => {
        if (this.plugin.activeViewMode() !== "edit") this.editor?.contentDOM.blur();
      }, 0);
    });
  }

  reconfigureEditor(): void {
    if (!this.editor) return;
    let topOffset = 0;
    try {
      topOffset = this.editor.lineBlockAtHeight(
        this.editor.scrollDOM.scrollTop + 1
      ).from;
    } catch {
      topOffset = 0;
    }
    const editable = this.plugin.activeViewMode() === "edit";
    this.editor.dispatch({
      effects: [
        this.editableComp.reconfigure(EditorView.editable.of(editable)),
        cciRedecorateEffect.of(null),
      ],
    });
    const target = Math.min(topOffset, this.editor.state.doc.length);
    window.requestAnimationFrame(() => {
      try {
        this.editor?.dispatch({
          effects: EditorView.scrollIntoView(target, { y: "start" }),
        });
      } catch {
        // scroll restore is best-effort
      }
    });
  }

  /**
   * Lightweight redraw that does NOT rebuild the editor — used after status
   * changes (mark known/unknown) so the user's scroll position is preserved.
   * Forces the decoration view-plugin to recompute by dispatching an empty
   * transaction; the plugin's `update()` runs on every transaction.
   */
  redecorate(): void {
    if (!this.editor) return;
    this.editor.dispatch({ effects: cciRedecorateEffect.of(null) });
  }

  /** Drop cached tokens and force a fresh tokenization on next decoration build. */
  forceRetokenize(): void {
    if (!this.editor) return;
    this.editor.dispatch({ effects: cciReTokenizeEffect.of(null) });
  }

  /** The whole document as the editor holds it (frontmatter is not in it), or null when the editor is not open. */
  docText(): string | null {
    return this.editor ? this.editor.state.doc.toString() : null;
  }

  /** The document text between two offsets, or null when the editor is not open. */
  docSlice(from: number, to: number): string | null {
    if (!this.editor) return null;
    const doc = this.editor.state.doc;
    if (from < 0 || to > doc.length || from > to) return null;
    return doc.sliceString(from, to);
  }

  /**
   * Proof read: replace [from, to) with `replacement`, but only if the document there is still exactly `expected`. The
   * dialog can stay open while the note changes, so the offsets it remembers may no longer point at what it showed; writing
   * anyway would damage the note. Dispatches a user-event-annotated transaction so the existing listener saves the file.
   * Returns whether the replacement was made, after telling the user why not.
   */
  replaceRange(from: number, to: number, expected: string, replacement: string): boolean {
    if (this.docSlice(from, to) !== expected) {
      new Notice("The note has changed since you selected this text, so nothing was replaced. Select it again.");
      return false;
    }
    (this.editor as EditorView).dispatch({
      changes: { from, to, insert: replacement },
      annotations: Transaction.userEvent.of("input.cci-proofread"),
    });
    return true;
  }

  /**
   * Format mode (#21): wrap [from, to) in the armed markdown formats. Dispatches
   * a user-event-annotated transaction so the existing updateListener saves the
   * file, and the Chinese/markdown decorations rebuild on the doc change.
   */
  applyFormatToRange(
    from: number,
    to: number,
    formats: string[],
    hlWrap?: HighlightWrap,
    reverse = false
  ): void {
    if (!this.editor) return;
    const doc = this.editor.state.doc.toString();
    // Nothing armed = clear all. Otherwise add (default) or reverse (remove).
    const changes =
      formats.length === 0
        ? buildUnformatChanges(doc, from, to)
        : reverse
        ? buildRemoveFormatChanges(doc, from, to, formats)
        : buildFormatChanges(doc, from, to, formats, hlWrap);
    if (changes.length === 0) return;
    // Data-loss guard: a formatting edit must only add/remove markup, never
    // alter the underlying text. If the guard trips, abort without writing.
    if (!formattingPreservesContent(doc, changes)) {
      new Notice("Formatting change aborted — it would have altered note content.");
      console.warn("CCI format guard tripped", { from, to, formats, changes });
      return;
    }
    this.editor.dispatch({
      changes,
      annotations: Transaction.userEvent.of("input.cci-format"),
    });
  }
}
