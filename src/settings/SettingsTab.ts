import {
  App,
  Notice,
  PluginSettingTab,
  SecretComponent,
  Setting,
  SettingDefinitionEmpty,
  SettingDefinitionItem,
  SettingDefinitionPage,
  SettingDefinitionRender,
  normalizePath,
} from "obsidian";
import type CciPlugin from "../main";
import { indexVaultWithNotice } from "../vocabulary/VaultIndexer";
import { indexedSetChanged } from "./scriptChange";
import { renderStatusPriorityList } from "./StatusPriorityList";
import { renderFormatOptionsList } from "./FormatOptionsList";
import { einkPickerNotice, orderedFormatOptions } from "../editor/formatOptions";
import {
  DEFAULT_CUSTOM_COLORS,
  DEFAULT_SETTINGS,
  DEFAULT_STATUS_PRIORITY,
  DEFAULT_TEXT_COLORS,
} from "./defaults";
import {
  DEFAULT_MNEMONIC_USER_TEMPLATE,
  EXPLAIN_SYSTEM_PROMPT,
  PHRASE_SYSTEM_PROMPT,
  PROOFREAD_SYSTEM_PROMPT,
  SIMPLIFY_SYSTEM_PROMPT,
  type TunablePrompt,
} from "../ai/prompts";
import { deriveHskColorsFromAccent } from "../ui/colorTheme";
import {
  EINK_NUMBER_SCALE_MAX,
  EINK_NUMBER_SCALE_MIN,
  EINK_NUMBER_SCALE_STEP,
  isEinkMode,
} from "../view/einkMode";
import { VOCAB_MIRROR_PATH_DEFAULT } from "../constants";
import { WordStatus } from "../vocabulary/VocabularyTypes";
import type { AiProviderKind, ScriptVariant } from "./types";
import {
  exportSettings,
  importSettings,
  SETTINGS_EXPORT_DEFAULT_PATH,
} from "./SettingsIO";
import { getByPath, setByPath } from "./settingsPath";
import {
  OPENAI_MODELS,
  computeOpenAiCostUsd,
  resolveOpenAiChoice,
} from "../ai/openaiProfile";
import { clearLegacyKey } from "../ai/secrets";
import { confirmAsync } from "../ui/confirmInput";
import { renderBackupList } from "./BackupList";
import { mirrorPathProblem } from "./mirrorPath";
import type { BackupEntry } from "../data/backupPolicy";

const DOCS_BASE =
  "https://github.com/davadev/obsidian_chinese_comprehensible_input/blob/main/docs/";

/** Keys whose value is stored somewhere other than `plugin.settings`.
 *  `ui:` → transient state of this tab (export / import paths). */
/** Settings whose only effect is a CSS custom property on the view root. They
 *  need the view's appearance re-applied, which `refreshChineseViews()` does
 *  not do — see the branch in `persist()`. */
const APPEARANCE_KEYS = new Set([
  "readerFontPx",
  "readerLineSpacing",
  "annotationScalePercent",
  "einkNumberScalePercent",
]);

/**
 * Settings whose value is a vault path that a file gets written to. They are NOT saved on every keystroke: the box used
 * to save, and write the whole mirror, for every intermediate string, so typing or pasting a path left files and
 * folders such as `vocabulary.` and `vocabulary.json nowledgebase/` in the vault, each one a multi-megabyte write for a
 * sync tool to upload. What is typed is held until the typing stops (or the page is closed), and a path that is not a
 * usable .json path is never applied.
 */
const PATH_KEYS = new Set(["sync.mirrorPath", "sync.settingsMirrorPath"]);
const PATH_IDLE_MS = 1_500;

const UI_PREFIX = "ui:";

/**
 * Declarative settings tab (Obsidian 1.13+).
 *
 * `getSettingDefinitions()` describes every setting, which is what makes
 * them findable in Obsidian's settings search. `display()` is deliberately
 * NOT implemented: Obsidian skips it whenever definitions are returned, and
 * `manifest.minAppVersion` is 1.13.0 so there is no older host to fall back
 * for.
 *
 * Values are read and written through `getControlValue` / `setControlValue`
 * below, which map a flat `key` onto this plugin's nested settings object.
 */
export class CciSettingsTab extends PluginSettingTab {
  /** Transient, not persisted: the paths typed into the backup/restore rows. */
  private exportPath = SETTINGS_EXPORT_DEFAULT_PATH;
  private importPath = SETTINGS_EXPORT_DEFAULT_PATH;
  /** Typed but not yet applied path values (see PATH_KEYS), and the idle timers that will apply them. */
  private pendingPaths = new Map<string, string>();
  private pathTimers = new Map<string, number>();

  constructor(app: App, private plugin: CciPlugin) {
    super(app, plugin);
  }

  // ─────────────────────────── value plumbing ───────────────────────────

  getControlValue(key: string): unknown {
    if (key === UI_PREFIX + "exportPath") return this.exportPath;
    if (key === UI_PREFIX + "importPath") return this.importPath;
    // The box shows what is being typed, not the (older) value that is actually in use.
    if (PATH_KEYS.has(key) && this.pendingPaths.has(key)) return this.pendingPaths.get(key);
    // The slider works in whole percent; the setting stores a 0..1 fraction.
    if (key === "topHskComfortThreshold") {
      return Math.round((this.plugin.settings.topHskComfortThreshold ?? 0.67) * 100);
    }
    return getByPath(this.plugin.settings, key);
  }

  setControlValue(key: string, value: unknown): void | Promise<void> {
    if (key === UI_PREFIX + "exportPath") {
      this.exportPath = String(value).trim() || SETTINGS_EXPORT_DEFAULT_PATH;
      return;
    }
    if (key === UI_PREFIX + "importPath") {
      this.importPath = String(value).trim();
      return;
    }
    if (PATH_KEYS.has(key)) {
      this.pendingPaths.set(key, String(value));
      const old = this.pathTimers.get(key);
      if (old !== undefined) window.clearTimeout(old);
      this.pathTimers.set(key, window.setTimeout(() => void this.commitPath(key), PATH_IDLE_MS));
      return;
    }
    // Captured before the write: persist() needs to know whether the script
    // move actually changed what the tokenizer indexes, and by then the new
    // value is already in place.
    // Turning the notes back on re-arms them: the next start shows the current release's note again.
    if (key === "showWhatsNew" && value === true && !this.plugin.settings.showWhatsNew) {
      this.plugin.settings.lastSeenVersion = "";
    }
    const prevScript = key === "scriptVariant" ? this.plugin.settings.scriptVariant : undefined;
    if (key === "topHskComfortThreshold") {
      this.plugin.settings.topHskComfortThreshold = Number(value) / 100;
    } else {
      setByPath(this.plugin.settings as unknown as Record<string, unknown>, key, value);
    }
    return this.persist(key, prevScript);
  }

  /** Apply a typed path if it is a usable one; otherwise say why not and leave the setting in use untouched. */
  private async commitPath(key: string): Promise<void> {
    const timer = this.pathTimers.get(key);
    if (timer !== undefined) window.clearTimeout(timer);
    this.pathTimers.delete(key);
    const typed = this.pendingPaths.get(key);
    if (typed === undefined) return;
    const problem = mirrorPathProblem(typed);
    if (problem) {
      new Notice(`Chinese plugin: "${typed.trim()}" was not saved. ${problem}`, 8_000);
      return; // the box keeps showing what was typed, so the person can correct it
    }
    this.pendingPaths.delete(key);
    setByPath(this.plugin.settings as unknown as Record<string, unknown>, key, typed.trim());
    await this.persist(key);
  }

  /** Closing Settings applies a path that was typed just before; an unusable one is dropped, and the old value stays. */
  hide(): void {
    for (const [key, typed] of [...this.pendingPaths]) {
      if (mirrorPathProblem(typed)) {
        const t = this.pathTimers.get(key);
        if (t !== undefined) window.clearTimeout(t);
        this.pathTimers.delete(key);
        this.pendingPaths.delete(key);
      } else {
        void this.commitPath(key);
      }
    }
  }

  /**
   * Save, then run the side effects the imperative handlers used to run
   * inline. Refreshing both view types on every change is cheap (they
   * redecorate in place) and removes a whole class of "changed a setting,
   * the reader didn't notice" bugs; only the sync keys need extra work.
   */
  private async persist(key: string, prevScript?: ScriptVariant): Promise<void> {
    await this.plugin.saveSettings();
    this.plugin.refreshChineseViews();
    this.plugin.refreshStatsViews();

    if (APPEARANCE_KEYS.has(key)) {
      // refreshChineseViews() above only redecorates; it does not re-apply the
      // CSS custom properties these keys drive, so before this branch existed a
      // font-size change made from Settings did nothing until the view was
      // reopened. The plugin-side helper also preserves the scroll position
      // across the reflow a size change causes — and deliberately does NOT
      // redecorate a second time, since these are sliders and the refresh above
      // has already done it for this tick.
      this.plugin.refreshChineseViewAppearance();
    } else if (key === "einkMode") {
      // Two things, both needed. The attribute and size variable are applied
      // through the same appearance path as the sizes, and `refreshDomState()`
      // re-evaluates the `disabled` / `visible` predicates that depend on this
      // key (the greyed colour pickers, the slider's visibility). It cannot just
      // join APPEARANCE_KEYS: that is the first branch of this chain and would
      // skip the second call.
      this.plugin.refreshChineseViewAppearance();
      this.refreshDomState();
      if (isEinkMode(this.plugin.settings)) {
        // The picker changes under the user's hands (colours gone, plain highlight
        // always there); say so once, with the way back.
        const notice = einkPickerNotice(this.plugin.app, this.plugin.settings);
        if (notice) new Notice(notice);
      }
    } else if (key === "backupsEnabled") {
      // Greys out "Backups to keep" without rebuilding the page.
      this.refreshDomState();
    } else if (key === "line2Content" || key === "line3Content" || key === "colorMode") {
      // Re-evaluate the duplicate-content warning's `visible` predicate (and,
      // for colorMode, the level-number slider's `disabled` state).
      // `refreshDomState()` and not `update()`: this changes no definition
      // structure, only whether one existing row is shown, and it is documented
      // as the cheap in-place path — `update()` re-runs getSettingDefinitions()
      // and re-renders, which moves the page under the reader's cursor.
      this.refreshDomState();
    } else if (key === "tokenizerEngine") {
      // refreshChineseViews() above only redecorates from the tokens the view
      // already holds. Changing the engine changes segmentation itself, so the
      // open notes have to be re-tokenized — TokenizerService drops its caches
      // on the engine change, and this makes the views ask again right away
      // instead of on the next edit.
      this.plugin.forceRetokenizeViews();
    } else if (key === "sync.mirrorEnabled" || key === "sync.mirrorPath") {
      if (this.plugin.settings.sync.mirrorEnabled) await this.plugin.refreshSyncMirror();
    } else if (key === "sync.mirrorPollIntervalMinutes") {
      this.plugin.startSyncMirrorPoller();
    } else if (key === "sync.settingsMirrorEnabled") {
      if (this.plugin.settings.sync.settingsMirrorEnabled) {
        await this.plugin.settingsMirror.bootstrap();
      }
    } else if (key === "scriptVariant") {
      // saveSettings() above already routed through applyScriptSideEffects(),
      // which rebuilt the trie. All that is left is to offer a re-index: a
      // vault indexed under the old script recorded single-character
      // exposures for every note in the other one.
      //
      // Only when the indexed set actually moved, though — Automatic and
      // Traditional build the same trie, so re-indexing between them would
      // walk the whole vault to report "0 new exposures".
      if (prevScript && indexedSetChanged(prevScript, this.plugin.settings.scriptVariant)) {
        this.plugin.offerReindexAfterScriptChange();
      }
    } else if (key === "ai.provider" || key === "ai.openaiModel") {
      // Swaps which provider block is visible — a structural change, so the
      // definitions have to be re-evaluated rather than just re-read.
      this.update();
    }
  }

  // ───────────────────────────── item helpers ─────────────────────────────

  /** A "Read the guide →" row linking into the repo's docs/ folder. */
  /** Evaluated by `visible` / `disabled` predicates on every render and on `refreshDomState()`. */
  private readonly einkOn = (): boolean => isEinkMode(this.plugin.settings);

  private docLink(name: string, blurb: string, docFile: string): SettingDefinitionEmpty {
    const desc = createFragment((f) => {
      f.createSpan({ text: blurb + " " });
      f.createEl("a", {
        text: "Read the guide on GitHub →",
        href: DOCS_BASE + docFile,
        attr: { target: "_blank", rel: "noopener" },
      });
    });
    return { name, desc };
  }

  /** A paragraph of section prose. Not a setting, so kept out of search. */
  private prose(text: string): SettingDefinitionRender {
    return {
      name: "",
      searchable: false,
      render: (setting: Setting) => {
        setting.settingEl.empty();
        setting.settingEl.addClass("cci-settings-prose");
        setting.settingEl.createEl("p", { cls: "cci-settings-section-desc", text });
      },
    };
  }

  /** Like `prose`, but styled as a warning — the default is muted body text,
   *  which would make a warning read as description. */
  private warnProse(text: string): SettingDefinitionRender {
    return {
      name: "",
      searchable: false,
      render: (setting: Setting) => {
        setting.settingEl.empty();
        setting.settingEl.addClass("cci-settings-prose");
        setting.settingEl.createEl("p", { cls: "cci-settings-warn", text });
      },
    };
  }

  /**
   * An API-key row. The declarative API has no secret control, so this is the one place that builds Obsidian's
   * `SecretComponent` by hand. It picks (or creates) a named secret; only that name is stored in the settings.
   */
  private secretRow(
    name: string,
    desc: string,
    provider: AiProviderKind,
    visible: () => boolean
  ): SettingDefinitionRender {
    return {
      name,
      desc,
      visible,
      render: (setting: Setting) => {
        setting.setName(name).setDesc(desc);
        setting.addComponent((el) =>
          new SecretComponent(this.app, el)
            .setValue(this.plugin.settings.ai.keySecrets[provider])
            .onChange((secretName: string) => {
              this.plugin.settings.ai.keySecrets[provider] = secretName;
              // Clearing the key must really clear it: the pre-0.9.2 copy is a fallback and would bring it back.
              if (!secretName) clearLegacyKey(this.app, provider);
              void this.plugin.saveSettings();
            })
        );
      },
    };
  }

  /** Wrap an imperative block that has no declarative equivalent. */
  private custom(
    name: string,
    render: (el: HTMLElement) => void,
    searchable = false
  ): SettingDefinitionRender {
    return {
      name,
      searchable,
      render: (setting: Setting) => {
        setting.settingEl.empty();
        setting.settingEl.addClass("cci-settings-custom");
        render(setting.settingEl);
      },
    };
  }

  // ─────────────────────────────── the tab ───────────────────────────────

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      this.dataManagementGroup(),
      this.displayGroup(),
      this.scriptGroup(),
      this.tokenizerGroup(),
      this.exposureGroup(),
      this.srsGroup(),
      this.aiGroup(),
      this.storyGroup(),
      this.explainGroup(),
      this.dictionaryGroup(),
      this.dataGroup(),
      this.syncGroup(),
      this.aboutGroup(),
    ];
  }

  private dataManagementGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "Data management",
      items: [
        {
          name: "Open dashboard",
          desc: "Dashboard, per-note breakdown, flashcards, and the full word list.",
          action: () => void this.plugin.openStatsView(),
        },
      ],
    };
  }

  /**
   * Script & region. Deliberately a top-level group placed right after
   * Display rather than an item inside "Advanced display": a Traditional
   * reader has to find this before anything else in the plugin works for
   * them, so it must not be buried behind a sub-page.
   */
  private scriptGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "Script & region",
      items: [
        this.docLink(
          "Traditional Chinese",
          "How Traditional support works, what the Taiwan readings cover, and why the plugin never converts between scripts.",
          "traditional-chinese.md"
        ),
        {
          name: "Text script",
          desc:
            "Automatic recognises both scripts and shows each word the way you read it — pick this unless " +
            "you have a reason not to. Simplified indexes a little less (about 29 MB less memory) but cannot " +
            "read a Traditional note. Your notes are never rewritten.",
          control: {
            type: "dropdown",
            key: "scriptVariant",
            options: {
              auto: "Automatic (recognise both)",
              simplified: "Simplified (Mainland / Singapore)",
              traditional: "Traditional (Taiwan / Hong Kong)",
            },
          },
        },
        {
          name: "Pronunciation",
          desc:
            "Taiwan uses the Taiwan reading wherever the dictionary records one — 垃圾 is lè sè rather than " +
            "lā jī. About 500 words are covered; everything else is unchanged.",
          control: {
            type: "dropdown",
            key: "pronunciationRegion",
            options: {
              mainland: "Mainland (pǔtōnghuà)",
              taiwan: "Taiwan (guóyǔ)",
            },
          },
        },
      ],
    };
  }

  private displayGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "Display",
      items: [
        this.docLink(
          "Display modes & colors guide",
          "Two-line vs three-line, what goes on each annotation row, the three text-size " +
            "controls, pinyin styles, and what each color toggle controls.",
          "display-modes.md"
        ),
        {
          name: "E-ink mode",
          desc:
            "Underlines instead of coloured highlights, for e-ink and other black-and-white " +
            "screens (also handy if colours are hard to tell apart). Status mode: known = light " +
            "underline, partial = dotted, unknown = solid, new = none. HSK mode: one underline " +
            "plus the level (1\u20137) as a small number. This device only. The colour pickers are " +
            "switched off while this is on and come back when you turn it off.",
          control: { type: "toggle", key: "einkMode" },
        },
        {
          name: "Level-number size",
          desc:
            "Size of the small HSK level number next to each word, as a percentage of the " +
            "default. Only used in HSK colour mode.",
          visible: this.einkOn,
          control: {
            type: "slider",
            key: "einkNumberScalePercent",
            min: EINK_NUMBER_SCALE_MIN,
            max: EINK_NUMBER_SCALE_MAX,
            step: EINK_NUMBER_SCALE_STEP,
            // The number only exists in HSK colour mode. A slider that silently does
            // nothing in Status mode would be exactly the kind of setting that lies
            // that #126 removed, so it is greyed instead.
            disabled: () => this.plugin.settings.colorMode !== "hsk",
          },
        },
        {
          name: "Default display mode",
          desc:
            "How many rows sit above the characters. What goes on each row is set " +
            "under Advanced display \u2192 Annotation lines. Color and popup behaviour " +
            "are independent \u2014 see the color-mode toggle below.",
          control: {
            type: "dropdown",
            key: "defaultDisplayMode",
            options: {
              // Deliberately not "(pinyin)" / "(pinyin + gloss)": #56 made the row
              // CONTENT a user choice, and these labels are baked at definition
              // time, so naming a row here would go stale the moment someone
              // changes it. The reading view's More menu can name them because it
              // rebuilds its labels every time it opens.
              "two-line": "Two-line (characters + one row)",
              "three-line": "Three-line (characters + two rows)",
              none: "None (no inline annotation)",
            },
          },
        },
        {
          name: "Color mode",
          desc: "Status colors highlight your known / partial / unknown words. HSK level colors highlight words by HSK 1–7.",
          control: {
            type: "dropdown",
            key: "colorMode",
            options: {
              status: "By status (known/partial/unknown)",
              hsk: "By HSK level (1–7)",
            },
          },
        },
        {
          name: "Known-word popups",
          control: { type: "toggle", key: "knownWordPopups" },
        },
        {
          type: "page",
          name: "Advanced display",
          desc: "Pinyin style, reader sizing, per-status and HSK colors, reader text colors, and the formatting picker.",
          items: [
            this.docLink(
              "Text size & annotation rows",
              "Reader font size, annotation size, and what to put on each row \u2014 including " +
                "how to make the Chinese bigger without enlarging the rows above it.",
              "display-modes.md"
            ),
            {
              name: "Pinyin style",
              control: {
                type: "dropdown",
                key: "pinyinStyle",
                options: {
                  marks: "Tone marks",
                  numbers: "Tone numbers",
                  none: "None",
                },
              },
            },
            {
              name: "Reader font size (px)",
              desc: "Base font size used inside the Chinese learning view.",
              control: { type: "slider", key: "readerFontPx", min: 14, max: 40, step: 1 },
            },
            {
              name: "Annotation size (%)",
              desc:
                "Size of the pinyin and translation rows. Raise it if they are hard to read " +
                "on a high-resolution screen, or lower it — together with a larger reader font " +
                "size — to make the Chinese bigger without enlarging them. Note it also changes " +
                "word spacing: each word is as wide as its widest row, and the translation is " +
                "usually that row.",
              control: { type: "slider", key: "annotationScalePercent", min: 50, max: 200, step: 5 },
            },
            {
              // Word-popup ordering, not an annotation row. It sits here in the
              // page's un-headed general block because every heading below is a
              // divider that would otherwise claim it.
              name: "Show mnemonic before full definition",
              control: { type: "toggle", key: "mnemonicsFirst" },
            },
            { type: "group", heading: "Annotation lines", items: [] },
            this.prose(
              "Rows are numbered upward from the Chinese: line 2 sits directly above the " +
                "characters, line 3 above that. Line 3 only appears in three-line mode."
            ),
            {
              name: "Line 2 (directly above the characters)",
              control: {
                type: "dropdown",
                key: "line2Content",
                options: {
                  pinyin: "Pinyin",
                  english: "English translation",
                  mnemonic: "Mnemonic",
                },
              },
            },
            {
              name: "Line 3 (above line 2)",
              desc:
                "Pinyin is not offered here: it is aligned one syllable per character, " +
                "which only works directly above them.",
              control: {
                type: "dropdown",
                key: "line3Content",
                options: { english: "English translation", mnemonic: "Mnemonic" },
              },
            },
            {
              ...this.warnProse(
                "⚠ Line 3 is set to the same content as line 2. That is allowed, but in " +
                  "three-line mode it renders the same text twice above every word."
              ),
              // Shown whenever the two match, including in two-line mode where
              // line 3 is not rendered — the setting is still wrong and the
              // reader should see that before switching modes. The wording says
              // "is set to" rather than "is showing" for exactly that reason.
              visible: () =>
                (this.plugin.settings.line2Content as string) ===
                (this.plugin.settings.line3Content as string),
            },
            {
              name: "Shorten translations",
              desc:
                "Drop bracketed notes such as “(Internet slang)” or “(Ming Dynasty)” from the " +
                "translation row. The full text stays on the word card. About 29% of dictionary " +
                "entries carry one, and removing it sheds roughly 20 characters — which also " +
                "narrows the word, since each word is as wide as its widest row.",
              control: { type: "toggle", key: "stripGlossParentheticals" },
            },
            // Closes the "Annotation lines" section above. An empty-items group
            // is a divider, not a container, so without this heading every
            // setting that follows renders under "Annotation lines".
            { type: "group", heading: "Thresholds", items: [] },
            {
              name: "Top HSK comfort threshold (%)",
              desc: "Status-bar 'Top HSK X' shows the highest level where you already know at least this % of the note's HSK 1..X vocabulary. Lower = looser (label climbs higher); higher = stricter.",
              control: {
                type: "slider",
                key: "topHskComfortThreshold",
                min: 50,
                max: 90,
                step: 5,
              },
            },
            ...this.statusColorItems(),
            ...this.textColorItems(),
            ...this.hskColorItems(),
            ...this.formatPickerItems(),
          ],
        },
      ],
    };
  }

  private statusColorItems(): SettingDefinitionItem[] {
    const buckets: Array<["known" | "partial" | "unknown" | "new", string]> = [
      ["known", "Known color"],
      ["partial", "Partial color"],
      ["unknown", "Unknown color"],
      ["new", "New (untracked) color"],
    ];
    return [
      { type: "group", heading: "Status colors", items: [] },
      {
        ...this.prose(
          "E-ink mode is on. The reading view uses underlines, so these colour pickers are " +
            "switched off here \u2014 they still tint the statistics view. The \u201cColor \u2026 " +
            "words\u201d switches below decide which words get an underline."
        ),
        visible: this.einkOn,
      },
      ...buckets.map(
        ([bucket, label]): SettingDefinitionItem => ({
          name: label,
          control: { type: "color", key: `customColors.${bucket}`, disabled: this.einkOn },
        })
      ),
      {
        name: "Color known words",
        control: { type: "toggle", key: "showKnownColor" },
      },
      {
        name: "Color partial words",
        control: { type: "toggle", key: "showPartialColor" },
      },
      {
        name: "Color unknown words",
        control: { type: "toggle", key: "showUnknownColor" },
      },
      {
        name: "Color new (untracked) words",
        control: { type: "toggle", key: "showNewColor" },
      },
    ];
  }

  private textColorItems(): SettingDefinitionItem[] {
    return [
      { type: "group", heading: "Reader text colors", items: [] },
      this.prose(
        "Font color for each row of the reader — Chinese characters, pinyin, and the English gloss. " +
          "This is the text color, not the known/unknown/HSK background tint, so the two can be combined. " +
          "The three pickers below only take effect while the toggle is on; with it off your theme " +
          "decides all three (so dark themes keep working). While E-ink mode is on, the pinyin and " +
          "translation rows are black and their two pickers are switched off."
      ),
      {
        name: "Use custom text colors",
        desc: "Off: follow the theme. On: use the three colors below.",
        control: { type: "toggle", key: "textColors.enabled" },
      },
      { name: "Characters color (light themes)", control: { type: "color", key: "textColors.chars" } },
      {
        name: "Pinyin color",
        control: { type: "color", key: "textColors.pinyin", disabled: this.einkOn },
      },
      {
        name: "English translation color",
        control: { type: "color", key: "textColors.gloss", disabled: this.einkOn },
      },
      {
        name: "Reset text colors",
        desc: "Back to black characters with grey pinyin and translation.",
        action: () => {
          void (async () => {
            this.plugin.settings.textColors = { ...DEFAULT_TEXT_COLORS, enabled: true };
            await this.persist("textColors");
            this.update();
          })();
        },
      },
    ];
  }

  private hskColorItems(): SettingDefinitionItem[] {
    const levels = ["1", "2", "3", "4", "5", "6", "7"] as const;
    return [
      { type: "group", heading: "HSK level colors", items: [] },
      this.prose(
        "Used when Color mode is set to HSK. Defaults are derived from your Obsidian accent color " +
          "(HSK 1 lightest, HSK 7 darkest). Each level has a color picker AND a visibility toggle."
      ),
      ...levels.flatMap((level): SettingDefinitionItem[] => [
        {
          name: `HSK ${level} color`,
          control: { type: "color", key: `customColors.hsk.${level}`, disabled: this.einkOn },
        },
        {
          name: `Show HSK ${level} color`,
          control: { type: "toggle", key: `showHskColors.${level}` },
        },
      ]),
      {
        name: "Reset HSK colors to accent gradient",
        desc: "Re-derive HSK 1–7 from your current Obsidian accent color (light → dark).",
        disabled: this.einkOn,
        action: () => {
          void (async () => {
            this.plugin.settings.customColors.hsk = deriveHskColorsFromAccent(this.plugin.app.workspace.containerEl.doc);
            this.plugin.settings.hskColorsDerivedFromAccent = true;
            await this.persist("customColors.hsk");
            this.update();
          })();
        },
      },
      {
        name: "Reset all colors to defaults",
        desc: "Reset status colors AND HSK colors. HSK re-derives from the accent.",
        disabled: this.einkOn,
        action: () => {
          void (async () => {
            this.plugin.settings.customColors = {
              ...DEFAULT_CUSTOM_COLORS,
              hsk: deriveHskColorsFromAccent(this.plugin.app.workspace.containerEl.doc),
            };
            this.plugin.settings.hskColorsDerivedFromAccent = true;
            await this.persist("customColors");
            this.update();
          })();
        },
      },
    ];
  }

  private formatPickerItems(): SettingDefinitionItem[] {
    const renderList = (host: HTMLElement) => {
      const options = orderedFormatOptions(this.plugin.app, this.plugin.settings, true);
      const hidden = this.plugin.settings.formatHidden;
      renderFormatOptionsList(host, {
        rows: options.map((o) => ({
          id: o.id,
          label: o.label,
          color: o.color,
          visible: !hidden.includes(o.id),
        })),
        onChange: async (rows) => {
          this.plugin.settings.formatOrder = rows.map((r) => r.id);
          this.plugin.settings.formatHidden = rows.filter((r) => !r.visible).map((r) => r.id);
          await this.persist("formatOrder");
        },
      });
    };

    return [
      { type: "group", heading: "Formatting picker", items: [] },
      this.docLink(
        "Formatting & highlighting",
        "Tap-to-format mode: the add/remove highlighter, colored highlights, and how they render.",
        "formatting.md"
      ),
      this.docLink(
        "Themes & plugin compatibility",
        "Things-style checkboxes, Highlightr, sync tools, and what other plugins can and cannot do inside the Chinese view.",
        "compatibility.md"
      ),
      {
        name: "Show highlight colors without Highlightr",
        desc:
          "Expose highlight color options even when the Highlightr plugin is not installed. " +
          "Colors render inside the Chinese view; install Highlightr to render them elsewhere and to customize the palette. " +
          "Not used while E-ink mode is on: it offers only the plain highlight, in grey.",
        control: {
          type: "toggle",
          key: "showHighlightColorsWithoutPlugin",
          disabled: this.einkOn,
        },
      },
      {
        name: "Highlight overrides status / HSK colors",
        desc:
          "When a word has both a highlight and a status/HSK color, show the highlight and hide " +
          "the status color. Turn off to keep the status color and hide the highlight.",
        control: { type: "toggle", key: "highlightOverridesStatus" },
      },
      this.custom("Formatting picker order", (el) => {
        el.createEl("p", {
          cls: "cci-settings-section-desc",
          text: "Drag to reorder the formatting picker, and untick to hide an option from it.",
        });
        renderList(el.createDiv());
      }),
      {
        name: "Reset formatting order & visibility",
        action: () => {
          void (async () => {
            this.plugin.settings.formatOrder = [...DEFAULT_SETTINGS.formatOrder];
            this.plugin.settings.formatHidden = [];
            await this.persist("formatOrder");
            this.update();
          })();
        },
      },
    ];
  }

  private tokenizerGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "Tokenizer",
      items: [
        this.docLink(
          "Word states & marking guide",
          "What new / partial / known / unknown / ignored mean and how to mark words from the reading view.",
          "word-states.md"
        ),
        {
          type: "page",
          name: "Advanced tokenizer",
          desc: "Segmentation engine and which HSK word lists to overlay.",
          items: [
            {
              name: "Engine",
              control: {
                type: "dropdown",
                key: "tokenizerEngine",
                options: {
                  lattice: "Dictionary lattice (recommended)",
                  "intl-segmenter": "Intl.Segmenter (helper/fallback)",
                  experimental: "Experimental WASM (not bundled)",
                },
              },
            },
            {
              name: "HSK source",
              control: {
                type: "dropdown",
                key: "hskSource",
                options: {
                  "2.0": "HSK 2.0",
                  "3.0": "HSK 3.0 / new HSK",
                  both: "Both",
                },
              },
            },
          ],
        },
      ],
    };
  }

  private exposureGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "Exposure tracking",
      items: [
        this.docLink(
          "Exposure tracking guide",
          "What counts as 'seeing' a word, the dedup rules, and how exposure pushes status changes.",
          "exposure.md"
        ),
        {
          type: "page",
          name: "Advanced exposure",
          desc: "Dedup rules and how much exposure history is kept per word.",
          items: [
            {
              name: "Limit: one exposure per word per note per session",
              control: { type: "toggle", key: "exposure.maxOncePerNotePerSession" },
            },
            {
              name: "Limit: one exposure per word per day",
              control: { type: "toggle", key: "exposure.maxOncePerDay" },
            },
            {
              name: "Popup counts as exposure",
              control: { type: "toggle", key: "exposure.popupCountsAsExposure" },
            },
            {
              name: "Generated stories count as exposure",
              control: { type: "toggle", key: "exposure.generatedReadingCountsAsExposure" },
            },
            {
              name: "Exact timestamp retention limit (per word)",
              control: { type: "number", key: "exactTimestampRetentionLimit", min: 0 },
            },
            {
              name: "Store ALL exact timestamps (storage-heavy)",
              desc: "Warning: enabling this disables retention pruning and can grow storage large over time.",
              control: { type: "toggle", key: "storeAllExactTimestamps" },
            },
          ],
        },
      ],
    };
  }

  private srsGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "Spaced repetition",
      items: [
        this.docLink(
          "Spaced repetition guide",
          "How reviews get scheduled in this plugin and which knobs to touch first.",
          "srs.md"
        ),
        {
          type: "page",
          name: "Advanced SRS",
          desc: "Scheduling of known words and the starting interval / ease.",
          items: [
            {
              name: "Review known words occasionally",
              control: { type: "toggle", key: "srs.scheduleKnownOccasionally" },
            },
            {
              name: "Popup on a due word counts as a failed recall",
              control: { type: "toggle", key: "srs.popupOnDueIsFailedRecall" },
            },
            {
              name: "Initial interval (days)",
              control: { type: "number", key: "srs.initialIntervalDays", min: 1 },
            },
            {
              name: "Initial ease",
              control: { type: "number", key: "srs.initialEase", min: 1.3, step: "any" },
            },
          ],
        },
      ],
    };
  }

  private aiGroup(): SettingDefinitionItem {
    const isOpenAi = () => this.plugin.settings.ai.provider === "openai";
    const isOllama = () => !isOpenAi();
    /** Show these only while Ollama is the provider (the page they sit on is shared with provider-neutral settings). */
    const ollamaOnly = (items: SettingDefinitionItem[]): SettingDefinitionItem[] => items.map((i) => ({ ...i, visible: isOllama }));

    return {
      type: "group",
      heading: "AI provider",
      items: [
        this.prose(
          "Plugin works fully without AI. Pick a provider below: OpenAI is the 'just works' path " +
            "(paste an API key, done); Ollama exposes all the knobs for self-hosting power-users. " +
            "Switching providers preserves the inactive provider's settings."
        ),
        { name: "Enabled", control: { type: "toggle", key: "ai.enabled" } },
        {
          name: "Provider",
          desc: "OpenAI: cloud, pay-per-token, one of two hardcoded models (below). Ollama: self-hosted, free, your choice of model.",
          control: {
            type: "dropdown",
            key: "ai.provider",
            options: {
              ollama: "Ollama (local / self-hosted)",
              openai: "OpenAI",
            },
          },
        },

        // ── OpenAI ──
        { ...this.docLink(
            "OpenAI setup & cost guide",
            "What gets sent, what it costs, how to create an API key, and how to keep the bill under $1/month.",
            "openai-setup.md"
          ), visible: isOpenAi },
        this.secretRow(
          "OpenAI API key",
          "Choose or create a secret that holds your sk-… key. Obsidian keeps the key itself; " +
            "only the secret's name is saved here, never the key.",
          "openai",
          isOpenAi
        ),
        {
          name: "OpenAI model",
          desc:
            `${OPENAI_MODELS.default.display} is the default: about 9× cheaper, and in our side-by-side tests it wrote graded stories of comparable quality. ` +
            `Switch to ${OPENAI_MODELS.legacy.display} if its text reads worse for you.`,
          visible: isOpenAi,
          control: {
            type: "dropdown",
            key: "ai.openaiModel",
            options: {
              default: OPENAI_MODELS.default.display,
              legacy: OPENAI_MODELS.legacy.display,
            },
          },
        },
        {
          ...this.custom("OpenAI usage & pricing", (el) => this.renderOpenAiUsage(el)),
          visible: isOpenAi,
        },

        // ── Ollama ──
        { ...this.docLink(
            "Ollama tips & model choice",
            "Picking a model (7B vs 14B vs 32B), bumping repair iterations for weaker models, and when to send known words.",
            "ollama-tips.md"
          ), visible: isOllama },
        {
          name: "Base URL",
          visible: isOllama,
          control: { type: "text", key: "ai.ollama.baseUrl" },
        },
        this.secretRow(
          "Ollama API key (optional)",
          "Only needed for protected Ollama proxies. Obsidian keeps the key itself; only the secret's name is saved here.",
          "ollama",
          isOllama
        ),
        {
          name: "Chat model",
          visible: isOllama,
          control: { type: "text", key: "ai.ollama.chatModel" },
        },
        {
          name: "Test connection",
          desc: "Check that the active provider answers.",
          action: () => {
            void (async () => {
              try {
                const ok = await this.plugin.ai.testConnection();
                new Notice(ok ? "AI provider reachable." : "AI provider unreachable.");
              } catch (e) {
                new Notice("AI test error: " + (e as Error).message);
              }
            })();
          },
        },
        {
          type: "page",
          name: "Advanced AI",
          desc: "Self-hosted model options, how pinyin is handled when enhancing, and request tracing. Most people never need this page.",
          items: [
            ...ollamaOnly([
            {
              name: "Endpoint mode",
              desc:
                "Pick 'Ollama native' if you reach Ollama directly (especially over Tailscale from iPhone). " +
                "Some Ollama builds expose CORS on /api/* but not /v1/*, which makes the OpenAI-compat path fail with 'Load failed'. " +
                "/v1/responses is OpenAI-only.",
              control: {
                type: "dropdown",
                key: "ai.ollama.endpointMode",
                options: {
                  chat: "OpenAI-compat /v1/chat/completions",
                  ollama: "Ollama native /api/chat (recommended for Ollama)",
                  responses: "OpenAI /v1/responses",
                },
              },
            },
            {
              name: "Temperature",
              control: { type: "number", key: "ai.ollama.temperature", min: 0, max: 2, step: "any" },
            },
            {
              name: "Max output tokens",
              control: { type: "number", key: "ai.ollama.maxOutputTokens", min: 1 },
            },
            {
              name: "Timeout (ms)",
              control: { type: "number", key: "ai.ollama.timeoutMs", min: 1000 },
            },
            {
              name: "Max repair iterations",
              control: { type: "number", key: "ai.ollama.maxRepairIterations", min: 0 },
            },
            {
              name: "Structured-output format",
              desc:
                "json_object works on the widest range of providers (Ollama, OpenAI, vLLM). " +
                "json_schema is stricter but only OpenAI + Ollama >= 0.5.7 honour it. " +
                "none sends no response_format flag — the prompt alone steers the model. " +
                "Explain, Proof read and mnemonics need an exact shape, so they ask a local model for the schema " +
                "(unless this is none), whatever is chosen here; if the server refuses it they fall back to this setting.",
              control: {
                type: "dropdown",
                key: "ai.ollama.responseFormat",
                options: {
                  json_object: "json_object (recommended)",
                  json_schema: "json_schema (strict)",
                  none: "none",
                },
              },
            },
            {
              name: "Stream responses (SSE)",
              desc:
                "Stream tokens as the model generates instead of waiting for the full reply. " +
                "Required when the connection goes through Tailscale / a VPN / a load balancer that kills idle HTTP connections, " +
                "because streaming keeps bytes flowing so the connection never goes idle.",
              control: { type: "toggle", key: "ai.ollama.stream" },
            },
            {
              name: "Suppress thinking trace",
              desc:
                "Append /no_think to the system prompt so qwen3-style reasoning models skip the long thought trace " +
                "that otherwise eats the completion-token budget. Harmless to non-thinking models.",
              control: { type: "toggle", key: "ai.ollama.suppressThinking" },
            },
            ]),
            {
              name: "Allow AI to rewrite pinyin when enhancing entries",
              desc:
                "Off (default): the 'Enhance' button on the word popup only rewrites English definitions and the optional grammar note. " +
                "On: the model may also propose a new pinyin reading when the sentence disambiguates a polyphone (e.g. 行 xíng vs háng). " +
                "Pinyin in this plugin is canonical from CC-CEDICT, so leave this off unless you know what you're trading.",
              control: { type: "toggle", key: "ai.enhanceCanRewritePinyin" },
            },
            {
              name: "Verbose AI debug notifications",
              desc:
                "When on, a persistent Notice tracks each AI request: fetch issued → HTTP status → first byte → streaming chunks → finish_reason. " +
                "Console logs the same milestones with elapsed seconds. Use while diagnosing a stuck request; turn off in normal use.",
              control: { type: "toggle", key: "ai.debug" },
            },
          ],
        },
        this.aiPromptsPage(),
      ],
    };
  }

  /** Everything the learner can say to the AI in one place: extra instructions, the mnemonic template, whole-prompt replacement. */
  private aiPromptsPage(): SettingDefinitionPage {
    const extra = (name: string, key: TunablePrompt, desc: string): SettingDefinitionItem => ({
      name,
      desc,
      control: { type: "textarea", key: `ai.promptExtras.${key}`, rows: 3, placeholder: "e.g. Explain in German. I am at HSK 3, keep it simple." },
    });
    return {
      type: "page",
      name: "AI prompts",
      desc: "Tell the AI how you like things explained. Our tested prompts stay in place underneath.",
      items: [
        this.docLink(
          "Prompts guide",
          "What each prompt does, what your own instructions can and cannot change, and examples worth copying.",
          "explain.md"
        ),
        this.prose(
          "Your own instructions are added to the end of the built-in prompt. Use them for the language of the answer, your level, " +
            "or what you care about. The answer format is checked by the plugin whatever you write, so a vague instruction cannot break a note. " +
            "Leave a box empty to use the built-in prompt as it is. OpenAI sees these words with every request."
        ),
        extra("Explain a word", "explain", "Added to the prompt that writes a word's usage note."),
        extra("Explain a phrase or sentence", "phrase", "Added to the prompt behind the lightbulb tool's Explain."),
        extra("Proof read", "proofread", "Added to the prompt behind the lightbulb tool's Proof read."),
        extra("Simplify", "simplify", "Added to the prompt behind the lightbulb tool's Simplify."),
        this.mnemonicPromptPage(),
        this.replacePromptsPage(),
      ],
    };
  }

  /** Whole-prompt replacement for the four Explain-family prompts; empty means the built-in one. */
  private replacePromptsPage(): SettingDefinitionPage {
    const builtins: Record<TunablePrompt, [string, string]> = {
      explain: ["Explain a word", EXPLAIN_SYSTEM_PROMPT],
      phrase: ["Explain a phrase or sentence", PHRASE_SYSTEM_PROMPT],
      proofread: ["Proof read", PROOFREAD_SYSTEM_PROMPT],
      simplify: ["Simplify", SIMPLIFY_SYSTEM_PROMPT],
    };
    const rows: SettingDefinitionItem[] = [];
    for (const key of Object.keys(builtins) as TunablePrompt[]) {
      const [label, builtin] = builtins[key];
      rows.push(
        {
          name: `${label}: replacement prompt`,
          desc: "Empty = use the built-in prompt. Anything here replaces it completely (your extra instructions are still added after it).",
          control: { type: "textarea", key: `ai.promptOverrides.${key}`, rows: 10 },
        },
        {
          name: `${label}: start from the built-in prompt`,
          desc: "Copies the built-in prompt into the box above so you can edit it.",
          action: () => void this.setPromptOverride(key, builtin),
        },
        {
          name: `${label}: go back to the built-in prompt`,
          action: () => void this.setPromptOverride(key, ""),
        }
      );
    }
    return {
      type: "page",
      name: "Replace a whole prompt",
      desc: "For experts. The built-in prompts were tested against real answers; yours will not be.",
      items: [
        this.warnProse(
          "The answer must still be the JSON the plugin asks for. If a replacement prompt ignores that, the plugin tries once to repair the answer and then tells you what is wrong instead of saving a broken note."
        ),
        ...rows,
      ],
    };
  }

  private async setPromptOverride(key: TunablePrompt, text: string): Promise<void> {
    this.plugin.settings.ai.promptOverrides[key] = text;
    await this.persist(`ai.promptOverrides.${key}`);
    this.update();
  }

  /** User half of the mnemonic prompt (#49); the system prompt is fixed. */
  private mnemonicPromptPage(): SettingDefinitionPage {
    return {
      type: "page",
      name: "Mnemonics",
      desc: "Which words \"Mnemonics for this note\" covers, and what the AI is asked for a mnemonic.",
      items: [
        {
          name: "Words covered by \"Mnemonics for this note\"",
          desc:
            "The reader's ⋯ menu (Mnemonics for this note…) can generate a mnemonic for every word in " +
            "the open note that has none yet, or regenerate them all. Known and ignored words are " +
            "never included, and generating the missing ones never touches a word that already " +
            "has a mnemonic.",
          control: {
            type: "dropdown",
            key: "batchMnemonicScope",
            options: {
              notKnown: "All words that are not known",
              marked: "Words I marked unknown or partial (not new ones)",
              unknown: "Only words marked unknown",
            },
          },
        },
        this.docLink(
          "Mnemonics",
          "How the generated mnemonic is built (a picture per character, tone numbers, story) and how to make it yours.",
          "mnemonics.md"
        ),
        this.prose(
          "Sent to the model when you press \"Generate with AI\" in a word's Mnemonic editor. " +
            "Personalise it — name the imagery you remember best, the language you want it in, how rude or silly it may be. " +
            "Placeholders: {word}, {pinyin}, {traditional}, {definitions}, {sentence}, {hsk}, {existing}, {existingStory}. " +
            "The emoji-line rules live in the fixed system prompt and the plugin adds the character list and tone numbers itself, so your edits here keep them. " +
            "Leave it empty to fall back to the built-in prompt."
        ),
        {
          name: "Prompt template",
          control: { type: "textarea", key: "ai.mnemonicPrompt", rows: 10 },
        },
        {
          name: "Reset to default prompt",
          action: () => {
            void (async () => {
              this.plugin.settings.ai.mnemonicPrompt = DEFAULT_MNEMONIC_USER_TEMPLATE;
              await this.persist("ai.mnemonicPrompt");
              this.update();
            })();
          },
        },
      ],
    };
  }

  /** Active-model info card + rolling token / cost totals. Mimics the
   *  OpenAI pricing page layout. */
  private renderOpenAiUsage(c: HTMLElement) {
    const model = OPENAI_MODELS[resolveOpenAiChoice(this.plugin.settings.ai.openaiModel)];
    const wrap = c.createDiv({ cls: "cci-openai-usage" });
    wrap.createDiv({ cls: "cci-openai-usage-name", text: model.display });
    wrap.createEl("p", { cls: "cci-openai-usage-desc", text: model.desc });

    const priceBlock = wrap.createDiv({ cls: "cci-openai-usage-pricing" });
    priceBlock.createDiv({ cls: "cci-openai-usage-section", text: "Price" });
    const priceRow = (label: string, value: string) => {
      const row = priceBlock.createDiv({ cls: "cci-openai-usage-row" });
      row.createSpan({ cls: "cci-openai-usage-label", text: label });
      row.createSpan({ cls: "cci-openai-usage-value", text: value });
    };
    priceRow("Input:", `$${model.price.input.toFixed(2)} / 1M tokens`);
    priceRow("Cached input:", `$${model.price.cachedInput.toFixed(3)} / 1M tokens`);
    priceRow("Output:", `$${model.price.output.toFixed(2)} / 1M tokens`);

    const usageBlock = wrap.createDiv({ cls: "cci-openai-usage-spent" });
    usageBlock.createDiv({ cls: "cci-openai-usage-section", text: "Your usage" });

    const now = Date.now();
    const windows = [
      { label: "24h", ms: 24 * 60 * 60 * 1000 },
      { label: "7d", ms: 7 * 24 * 60 * 60 * 1000 },
      { label: "30d", ms: 30 * 24 * 60 * 60 * 1000 },
    ];
    const entries = (this.plugin.settings.ai.usageLog ?? []).filter(
      (e) => e.provider === "openai"
    );
    const fmtTok = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 0 });
    const fmtUsd = (n: number) => (n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

    const grid = usageBlock.createDiv({ cls: "cci-openai-usage-grid" });
    grid.createSpan({ cls: "cci-openai-usage-gridhead", text: "" });
    for (const w of windows) {
      grid.createSpan({ cls: "cci-openai-usage-gridhead", text: w.label });
    }
    for (const metric of ["Input", "Cached", "Output", "Cost"] as const) {
      grid.createSpan({ cls: "cci-openai-usage-gridlabel", text: metric });
      for (const w of windows) {
        const cutoff = now - w.ms;
        const slice = entries.filter((e) => e.ts >= cutoff);
        const totals = slice.reduce(
          (acc, e) => ({
            inputTokens: acc.inputTokens + e.inputTokens,
            cachedInputTokens: acc.cachedInputTokens + e.cachedInputTokens,
            outputTokens: acc.outputTokens + e.outputTokens,
          }),
          { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
        );
        let text: string;
        if (metric === "Input") text = fmtTok(totals.inputTokens);
        else if (metric === "Cached") text = fmtTok(totals.cachedInputTokens);
        else if (metric === "Output") text = fmtTok(totals.outputTokens);
        // Each call is billed at its own model's price, so the cost cannot be derived from the token totals.
        else text = fmtUsd(slice.reduce((sum, e) => sum + computeOpenAiCostUsd(e, e.model), 0));
        grid.createSpan({ cls: "cci-openai-usage-gridval", text });
      }
    }
  }

  private storyGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "Generated stories",
      items: [
        this.docLink(
          "Story generation guide",
          "What Smart Story does end-to-end, the repair loop, and which knobs help when results disappoint.",
          "story-generation.md"
        ),
        {
          name: "Auto-generate a daily story",
          desc: "When the AI provider is reachable, generate one story per day at the time below. Saves to the folder. Retries every 30 min on failure; failed days are dropped at midnight — no carry-over.",
          control: { type: "toggle", key: "story.autoGenerateEnabled" },
        },
        {
          name: "Daily generation time",
          desc: "Local 24-hour HH:MM. Default 08:00.",
          control: {
            type: "text",
            key: "story.autoGenerateTime",
            placeholder: "08:00",
            validate: (v: string) =>
              /^\d{1,2}:\d{2}$/.test(v.trim()) ? undefined : "Use HH:MM, e.g. 08:00.",
          },
        },
        {
          name: "Folder",
          desc: "Where generated story notes are saved.",
          control: { type: "folder", key: "story.folder" },
        },
        {
          name: "Default due word count",
          control: { type: "number", key: "story.defaultDueCount", min: 1 },
        },
        {
          name: "Default length (chars)",
          control: { type: "number", key: "story.defaultLengthChars", min: 50 },
        },
        {
          name: "Default style",
          control: {
            type: "dropdown",
            key: "story.defaultStyle",
            options: { story: "Story", article: "Article", dialogue: "Dialogue" },
          },
        },
        {
          type: "page",
          name: "Advanced story options",
          desc: "Coverage threshold, glossary, and whether known words are sent to the model.",
          items: [
            {
              name: "Known coverage threshold (0..1)",
              control: {
                type: "number",
                key: "story.knownCoverageThreshold",
                min: 0,
                max: 1,
                step: "any",
              },
            },
            {
              name: "Include glossary in note",
              control: { type: "toggle", key: "story.includeGlossary" },
            },
            {
              name: "Send known words to AI",
              desc: "Opt in to include a sample of your known vocabulary in story prompts, so the model sees examples of your current Chinese level.",
              control: { type: "toggle", key: "story.sendKnownWords" },
            },
            {
              name: "Known words sample percent",
              desc: "When sending known words, randomly include this percent of all known words. Lower values keep prompts smaller.",
              control: {
                type: "number",
                key: "story.knownWordsSamplePercent",
                min: 1,
                max: 100,
              },
            },
          ],
        },
      ],
    };
  }

  private explainGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "Explain & proof read",
      items: [
        this.docLink(
          "Explain guide",
          "What Explain and Proof read write, what is sent to the AI, and how saved notes are found again. To change what the AI is asked, see AI provider → AI prompts.",
          "explain.md"
        ),
        {
          name: "Folder",
          desc: "Where explanation notes are saved when you press Save in the Explain dialog.",
          control: { type: "folder", key: "explain.folder" },
        },
        {
          name: "Open the note after saving",
          control: { type: "toggle", key: "explain.openAfterSave" },
        },
        {
          name: "Longest text to explain or proof read (characters)",
          desc: "The lightbulb tool refuses a longer selection: it costs more and the answer gets worse. 150 is about two or three sentences.",
          control: { type: "number", key: "explain.maxPhraseChars", min: 20, max: 400 },
        },
        {
          type: "page",
          name: "Advanced explain",
          desc: "Pinyin under examples.",
          items: [
            {
              name: "Pinyin under example sentences",
              desc: "Show a pinyin line under each example and combination. The reader can also show pinyin over the Chinese itself.",
              control: { type: "toggle", key: "explain.pinyinInExamples" },
            },
          ],
        },
      ],
    };
  }

  private dictionaryGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "Dictionary",
      items: [
        this.prose(
          "Plugin ships with a tiny seed dictionary. For real use, download CC-CEDICT (~8 MB, CC BY-SA 4.0). " +
            "Data is written to a vault-side file and loaded lazily at runtime."
        ),
        this.custom("Dictionary status", (el) => this.renderDictionaryStatus(el)),
        {
          name: "Download CC-CEDICT",
          desc: "Fetches the latest CC-CEDICT archive and installs it into the vault.",
          action: () => void this.downloadDictionary(),
        },
        {
          name: "Remove downloaded dictionary",
          desc: "Deletes the CC-CEDICT file from the vault; the seed dictionary takes over again.",
          action: () => void this.removeDictionary(),
        },
      ],
    };
  }

  /** Live status line, refreshed by the downloader's own status events. */
  private renderDictionaryStatus(el: HTMLElement): void {
    const statusEl = el.createDiv({ cls: "setting-item-description" });
    const paint = () => {
      const meta = this.plugin.settings.dictionarySource;
      const live = this.plugin.dictDownloader.getStatus();
      if (live.state === "downloading" || live.state === "parsing" || live.state === "writing") {
        statusEl.setText(`${live.message} (parsed ${live.entriesParsed})`);
        return;
      }
      if (meta) {
        statusEl.setText(
          `Active: ${meta.source} · ${meta.versionLine || "version unknown"} · ` +
            `${meta.entryCount} entries · downloaded ${meta.downloadedAt.slice(0, 10)} · file ${meta.outputPath}`
        );
      } else {
        statusEl.setText("No external dictionary downloaded yet (seed dictionary in use).");
      }
    };
    paint();
    const unsub = this.plugin.dictDownloader.onStatus(() => paint());
    this.plugin.register(() => unsub());
  }

  private async downloadDictionary(): Promise<void> {
    try {
      const count = await this.plugin.dictDownloader.run();
      const status = this.plugin.dictDownloader.getStatus();
      this.plugin.settings.dictionarySource = {
        source: "CC-CEDICT",
        versionLine: status.versionLine ?? "",
        downloadedAt: status.downloadedAt ?? new Date().toISOString(),
        entryCount: count,
        outputPath: ".cci-dictionary.json",
      };
      await this.plugin.saveSettings();
      await this.plugin.dictionary.reload();
      this.plugin.vocab.clearSurfaceCache();
      this.plugin.tokenizer.invalidate();
      new Notice(`Dictionary installed: ${count} entries.`);
    } catch (e) {
      new Notice("Download failed: " + (e as Error).message);
    }
    this.update();
  }

  private async removeDictionary(): Promise<void> {
    if (!(await confirmAsync(this.app, "Delete the downloaded CC-CEDICT file from the vault?"))) {
      return;
    }
    const path = normalizePath(
      this.plugin.settings.dictionarySource?.outputPath ?? ".cci-dictionary.json"
    );
    try {
      if (await this.app.vault.adapter.exists(path)) {
        await this.app.vault.adapter.remove(path);
      }
      this.plugin.settings.dictionarySource = undefined;
      await this.plugin.saveSettings();
      await this.plugin.dictionary.reload();
      this.plugin.vocab.clearSurfaceCache();
      this.plugin.tokenizer.invalidate();
      new Notice("Dictionary removed; seed dictionary back in use.");
    } catch (e) {
      new Notice("Remove failed: " + (e as Error).message);
    }
    this.update();
  }

  /**
   * Automatic backups (#149). Not the "Sync > Backup / restore" rows, which export only portable SETTINGS: this
   * protects the vocabulary and everything else in the plugin's data against a newer version changing it, and offers a
   * way back after going back to an older release.
   */
  private backupsPage(): SettingDefinitionPage {
    return {
      type: "page",
      name: "Backups",
      desc: "Automatic copies of the plugin's data, taken before an update, and how to go back to one.",
      items: [
        this.prose(
          "Before the plugin changes version, a copy of its data (settings, vocabulary, dictionary edits and this device's sync files) is saved in the plugin's own folder. If you later go back to an older release that has this feature, it offers to restore the copy taken just before the newer one first ran. Copies are never stored in your vault."
        ),
        {
          name: "Automatic backups",
          desc: "Take a copy when the plugin version changes.",
          control: { type: "toggle", key: "backupsEnabled" },
        },
        {
          name: "Backups to keep",
          desc: "The newest copies are kept, plus always the newest one written by a stable release, so a run of betas can never push out the way back.",
          control: {
            type: "number",
            key: "backupsKeep",
            min: 1,
            max: 50,
            disabled: () => !this.plugin.settings.backupsEnabled,
          },
        },
        {
          name: "Back up now",
          desc: "Save a copy of the current data straight away.",
          action: () => void this.backupNowFromSettings(),
        },
        this.custom("Backups", (el) => void this.renderBackups(el)),
        this.docLink("Backups guide", "What is saved, where, and what sync can undo.", "backups.md"),
        this.warnProse(
          "Only versions that include this feature can restore. Going back to a release from before it (0.7.9 or earlier) cannot be undone this way. If another device still has newer data and syncs it back, some of it can reappear after a restore: pause sync and restore the same copy there too."
        ),
      ],
    };
  }

  private async renderBackups(el: HTMLElement): Promise<void> {
    try {
      await renderBackupList(el, {
        list: () => this.plugin.backups.list(),
        pending: () => this.plugin.backups.pendingRestore(),
        onRestore: (entry) => this.restoreFromList(entry),
        onDelete: (entry, isWayBack) => this.deleteFromList(entry, isWayBack),
        onCancelPending: async () => {
          await this.plugin.backups.cancelRestore();
          this.update();
        },
      });
    } catch (e) {
      // This runs from a settings render callback and is not awaited: a list that cannot be read must not become an
      // unhandled rejection or an empty page.
      console.warn("CCI: could not list backups", e);
      try {
        el.empty();
        el.createDiv({ cls: "setting-item-description", text: "The list of backups could not be read." });
      } catch {
        /* nothing to draw into */
      }
    }
  }

  private async backupNowFromSettings(): Promise<void> {
    await this.plugin.backupNow();
    this.update();
  }

  /** The Restore button on a row: confirm, queue it for the next start, redraw. */
  private async restoreFromList(entry: BackupEntry): Promise<void> {
    const when = new Date(entry.createdAt).toLocaleString();
    const ok = await confirmAsync(
      this.app,
      `Restore your data from the backup of ${when} (data written by ${entry.fromVersion === "unknown" ? "an earlier version" : entry.fromVersion})? ` +
        "Anything you changed since will be lost. Your current data is saved first, so you can undo this from this list. " +
        "The change takes effect after you restart Obsidian (or turn this plugin off and on).",
      "Restore"
    );
    if (!ok) return;
    const r = await this.plugin.backups.stageRestore(entry.id);
    new Notice(`Chinese plugin: ${r.message}`, r.ok ? 0 : 15_000);
    this.update();
  }

  /** The Delete button on a row: confirm (loudly for the way back to stable), delete, redraw. */
  private async deleteFromList(entry: BackupEntry, isWayBack: boolean): Promise<void> {
    const when = new Date(entry.createdAt).toLocaleString();
    const ok = await confirmAsync(
      this.app,
      `Delete the backup of ${when}? ` +
        (isWayBack
          ? "This is the newest copy written by a stable release, so it is your way back to that release. Without it you cannot return to the stable version's data. "
          : "") +
        "This cannot be undone.",
      "Delete"
    );
    if (!ok) return;
    const r = await this.plugin.backups.deleteBackup(entry.id);
    new Notice(`Chinese plugin: ${r.message}`, r.ok ? 4000 : 15_000);
    this.update();
  }

  private dataGroup(): SettingDefinitionItem {
    const doImport = async (text: string) => {
      const result = await this.plugin.vocab.importJson(text);
      new Notice(`Imported ${result.added} new, ${result.updated} updated.`);
      this.plugin.refreshChineseViews();
      this.plugin.refreshStatsViews();
    };

    return {
      type: "group",
      heading: "Data",
      items: [
        {
          name: "Index vault",
          desc:
            "Scan every Markdown file for Chinese words and record exposures. " +
            "Runs automatically once on first plugin load; use this to scan again after large vault edits. " +
            "Scanning again records additional exposures for matching words.",
          action: () => {
            void (async () => {
              this.plugin.settings.vaultIndexed = false;
              await this.plugin.saveSettings();
              await indexVaultWithNotice(this.plugin);
            })();
          },
        },
        {
          name: "Export vocabulary JSON",
          desc: "Copies the full vocabulary store to the clipboard.",
          action: () => {
            void (async () => {
              const json = await this.plugin.vocab.exportJson();
              await navigator.clipboard.writeText(json);
              new Notice("Vocabulary JSON copied to clipboard.");
            })();
          },
        },
        {
          name: "Export vocabulary CSV",
          desc: "Copies the vocabulary store to the clipboard as CSV.",
          action: () => {
            void (async () => {
              const csv = await this.plugin.vocab.exportCsv();
              await navigator.clipboard.writeText(csv);
              new Notice("Vocabulary CSV copied to clipboard.");
            })();
          },
        },
        {
          name: "Import vocabulary from clipboard",
          desc: "Merges records by key. Existing entries are updated; new keys are added.",
          action: () => {
            void (async () => {
              try {
                await doImport(await navigator.clipboard.readText());
              } catch (err) {
                new Notice("Import failed: " + (err as Error).message);
              }
            })();
          },
        },
        {
          name: "Import vocabulary from file",
          desc: "Pick a JSON export from disk.",
          action: () => {
            const input = createEl("input");
            input.type = "file";
            input.accept = ".json,application/json";
            input.addEventListener("change", () => {
              void (async () => {
                const file = input.files?.[0];
                if (!file) return;
                try {
                  await doImport(await file.text());
                } catch (err) {
                  new Notice("Import failed: " + (err as Error).message);
                }
              })();
            });
            input.click();
          },
        },
        this.backupsPage(),
        {
          type: "page",
          name: "Advanced data",
          items: [
            {
              name: "Auto-download dictionary on first load",
              desc: "Silently fetch CC-CEDICT from MDBG when the vault doesn't have a dictionary yet.",
              control: { type: "toggle", key: "autoDownloadDictionary" },
            },
          ],
        },
        {
          name: "Reset plugin data",
          desc: "Permanently deletes all word records and resets settings. Cannot be undone.",
          action: () => {
            void (async () => {
              if (await confirmAsync(this.app, "Really reset all plugin data?", "Reset")) {
                await this.plugin.vocab.resetAll();
                new Notice("Plugin data reset.");
              }
            })();
          },
        },
      ],
    };
  }

  private syncGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "Sync (remotely-save)",
      items: [
        this.docLink(
          "Vault-mirror sync guide",
          `Why this exists for users who don't sync ${this.app.vault.configDir}/, vocab vs settings mirror, and what's filtered out.`,
          "sync-mirror.md"
        ),
        this.docLink(
          "Conflict resolution guide",
          "How the priority list resolves two-device disagreements on word status.",
          "conflicts.md"
        ),
        this.prose(
          "Write a vault-side JSON mirror of your vocabulary so the remotely-save plugin syncs it " +
            "between devices without enabling its \"sync config dir\" toggle. Each device merges " +
            "incoming changes idempotently — no double-counted exposures, and \"new\" never overrides " +
            "a classified status."
        ),
        {
          name: "Mirror vocabulary to a vault file",
          desc: "When on, the plugin writes a copy of your vocabulary to the path below on every save and merges the file back in when remotely-save pulls a remote update.",
          control: { type: "toggle", key: "sync.mirrorEnabled" },
        },
        {
          name: "Mirror file path",
          desc: `Default: ${VOCAB_MIRROR_PATH_DEFAULT}. Must be a regular vault path (not under ${this.app.vault.configDir}/) so remotely-save picks it up.`,
          control: {
            type: "file",
            key: "sync.mirrorPath",
            placeholder: VOCAB_MIRROR_PATH_DEFAULT,
          },
        },
        {
          name: "Write the mirror file in place",
          desc:
            "Off by default: the plugin writes a temporary file and renames it, so a sync tool never sees a half-written file. " +
            "Turn this on if your sync tool reports errors on the mirror file (for example Remotely Save over WebDAV answering 405 Method Not Allowed).",
          control: { type: "toggle", key: "sync.mirrorWriteInPlace" },
        },
        {
          name: "Auto re-sync interval (minutes)",
          desc:
            "How often to re-check the mirror file on disk for changes pulled in by remotely-save. " +
            "0 disables auto-poll (manual \"Force re-sync now\" still works). Minimum effective interval is 30 seconds.",
          control: { type: "number", key: "sync.mirrorPollIntervalMinutes", min: 0 },
        },
        {
          name: "Force re-sync now",
          desc: "Re-read the mirror file, merge any pending changes (including remotely-save conflict files), and write the result back.",
          action: () => {
            void (async () => {
              if (!this.plugin.settings.sync.mirrorEnabled) {
                new Notice("Mirror is off — enable it first.");
                return;
              }
              await this.plugin.vocab.reloadMirror();
              this.plugin.refreshChineseViews();
              this.plugin.refreshStatsViews();
              new Notice("Vocabulary mirror re-synced.");
            })();
          },
        },
        {
          type: "page",
          name: "Advanced sync",
          desc: "Conflict priority, settings mirror, and settings backup / restore.",
          items: [
            { type: "group", heading: "Conflict resolution priority", items: [] },
            this.prose(
              "When two devices set different statuses on the same word, the status higher in this list wins — " +
                "overriding the timestamp. \"New\" always loses to any classified status (hardcoded). " +
                "Drag rows or use the arrow buttons to reorder."
            ),
            this.custom("Status priority list", (el) => {
              renderStatusPriorityList(el.createDiv(), {
                values: this.plugin.settings.sync.statusPriority,
                onChange: async (next: WordStatus[]) => {
                  this.plugin.settings.sync.statusPriority = next;
                  await this.plugin.saveSettings();
                },
              });
            }),
            {
              name: "Reset priority list to default",
              action: () => {
                void (async () => {
                  this.plugin.settings.sync.statusPriority = [...DEFAULT_STATUS_PRIORITY];
                  await this.plugin.saveSettings();
                  this.update();
                })();
              },
            },

            { type: "group", heading: "Sync between devices", items: [] },
            this.prose(
              "Optional: mirror your display + behavioral settings to a vault-side JSON file so other " +
                "devices can pick them up via remotely-save / Nextcloud. Excluded from the mirror: " +
                "AI credentials, mirror paths, per-device dictionary state."
            ),
            {
              name: "Mirror settings to a vault file",
              control: { type: "toggle", key: "sync.settingsMirrorEnabled" },
            },
            {
              name: "Settings mirror file path",
              control: {
                type: "file",
                key: "sync.settingsMirrorPath",
                placeholder: "Chinese Learning/cci-settings.json",
              },
            },
            {
              name: "Push current settings to mirror now",
              desc: "Force-write this device's settings to the mirror file, bypassing the fresh-install touched check. Use when the other device's changes haven't propagated and you want to seed the file from here.",
              action: () => {
                void (async () => {
                  if (!this.plugin.settings.sync.settingsMirrorEnabled) {
                    new Notice("Settings mirror is off — enable it first.");
                    return;
                  }
                  try {
                    await this.plugin.settingsMirror.forcePushNow();
                    new Notice("Settings pushed to mirror.");
                  } catch (e) {
                    new Notice("Push failed: " + (e as Error).message);
                  }
                })();
              },
            },
            {
              name: "Pull settings from mirror now",
              desc: "Re-read the mirror file and apply it to this device, even if we believe we are already in sync. The counterpart to the push above — use it when this device is the one holding the wrong values.",
              action: () => {
                void (async () => {
                  if (!this.plugin.settings.sync.settingsMirrorEnabled) {
                    new Notice("Settings mirror is off — enable it first.");
                    return;
                  }
                  try {
                    const applied = await this.plugin.settingsMirror.forcePullNow();
                    new Notice(
                      applied
                        ? "Settings pulled from mirror."
                        : "Nothing to pull — no mirror file, or a conflict prompt is already open."
                    );
                  } catch (e) {
                    new Notice("Pull failed: " + (e as Error).message);
                  }
                })();
              },
            },

            { type: "group", heading: "Backup / restore", items: [] },
            this.prose(
              "Export your settings to a JSON file inside the vault, or restore from one. " +
                "Sensitive fields (AI key, sync paths) are excluded from both directions."
            ),
            {
              name: "Export path",
              control: {
                type: "text",
                key: UI_PREFIX + "exportPath",
                placeholder: SETTINGS_EXPORT_DEFAULT_PATH,
              },
            },
            {
              name: "Export settings",
              action: () => {
                void (async () => {
                  try {
                    await exportSettings(this.plugin, this.exportPath);
                    new Notice(`Settings exported to ${this.exportPath}`);
                  } catch (e) {
                    new Notice("Export failed: " + (e as Error).message);
                  }
                })();
              },
            },
            {
              name: "Import path",
              control: {
                type: "file",
                key: UI_PREFIX + "importPath",
                placeholder: SETTINGS_EXPORT_DEFAULT_PATH,
              },
            },
            {
              name: "Import settings",
              desc: "Overwrites your current settings where the file has values.",
              action: () => void this.importSettingsFromPath(),
            },
          ],
        },
      ],
    };
  }

  private async importSettingsFromPath(): Promise<void> {
    if (!this.importPath) {
      new Notice("Pick an import path first.");
      return;
    }
    const ok = await confirmAsync(
      this.app,
      "Import settings from " +
        this.importPath +
        "? Your current settings will be overwritten where the file has values.",
      "Import"
    );
    if (!ok) return;
    try {
      const { applied, skipped } = await importSettings(this.plugin, this.importPath);
      const skip = skipped.length ? ` (skipped: ${skipped.join(", ")})` : "";
      new Notice(`Imported ${applied} top-level keys${skip}.`);
      this.update();
    } catch (e) {
      new Notice("Import failed: " + (e as Error).message);
    }
  }

  private aboutGroup(): SettingDefinitionItem {
    return {
      type: "group",
      heading: "About / licenses",
      items: [
        {
          name: "Show what's new after an update",
          desc: "A short popup at the first start of Obsidian after the plugin is updated. Turn it off and on again to see the current one at the next start.",
          control: { type: "toggle", key: "showWhatsNew" },
        },
        {
          name: "Show what's new now",
          desc: "Open the release note for this version.",
          action: () => this.plugin.showWhatsNew(),
        },
        this.docLink(
          "Documentation index",
          "Browse the full set of user guides on GitHub: FAQ, AI tips, SRS, sync, word states, and more.",
          "index.md"
        ),
        this.docLink(
          "Frequently asked questions",
          "Quick answers to the top issues users hit.",
          "faq.md"
        ),
        this.custom("Licenses", (el) => {
          const ul = el.createEl("ul");
          ul.createEl("li", { text: "Dictionary: CC-CEDICT (CC BY-SA 4.0)" });
          ul.createEl("li", { text: "HSK overlay: Complete HSK vocabulary (MIT)" });
          ul.createEl("li", { text: "Plugin code: MIT" });
          el.createEl("p", {
            text: "See NOTICE.md in the plugin folder for attribution details.",
          });
        }),
      ],
    };
  }
}
