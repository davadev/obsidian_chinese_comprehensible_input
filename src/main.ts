import { addIcon, MarkdownView, normalizePath, Notice, Platform, Plugin, TAbstractFile, TFile, TFolder, WorkspaceLeaf } from "obsidian";
import { DEFAULT_SETTINGS } from "./settings/defaults";
import { applyCustomColors, deriveHskColorsFromAccent } from "./ui/colorTheme";
import {
  DictionaryCustomWord,
  DictionaryCustomWords,
  DictionaryOverride,
  DictionaryOverrides,
} from "./dictionary/DictionaryTypes";
import { clearTokenCache } from "./tokenizer/tokenCache";
import { AiUsageEntry, CciSettings, ViewMode } from "./settings/types";
import { migrateAiSettingsToV2, migrateMnemonicPrompt, migrateOverrideKeys } from "./settings/migrations";
import {
  DEFAULT_CRASH_STATE,
  crashStatePath,
  decideOnLoad,
  readCrashState,
  writeCrashState,
} from "./crashGuard";
import { indexedSetChanged, planScriptChange } from "./settings/scriptChange";
import { CciSettingsTab } from "./settings/SettingsTab";
import { SettingsMirror } from "./settings/SettingsMirror";
import { filterSettingsForSharing } from "./settings/SettingsIO";
import { DictionaryService } from "./dictionary/DictionaryService";
import { looksTraditional } from "./dictionary/scriptDetect";
import { DictionaryDownloader } from "./dictionary/DictionaryDownloader";
import { TokenizerService } from "./tokenizer/TokenizerService";
import { VocabularyStore } from "./vocabulary/VocabularyStore";
import { ExposureTracker } from "./vocabulary/ExposureTracker";
import { indexVaultWithNotice } from "./vocabulary/VaultIndexer";
import { SrsScheduler } from "./srs/SrsScheduler";
import { AiProviderService } from "./ai/AiProviderService";
import { StoryGenerator } from "./ai/StoryGenerator";
import { EnhanceDictionaryService } from "./ai/EnhanceDictionaryService";
import { ExplainService } from "./ai/ExplainService";
import { PhraseExplainService } from "./ai/PhraseExplainService";
import { ProofreadService } from "./ai/ProofreadService";
import { SimplifyService } from "./ai/SimplifyService";
import { measureText } from "./ai/simplifyMeasure";
import { MnemonicService } from "./ai/MnemonicService";
import { ChineseTextFileView } from "./view/ChineseTextFileView";
import {
  highlightColorForId,
  highlightWrap,
  resolveHighlightPalette,
  type HighlightWrap,
} from "./editor/highlightPalette";
import { effectiveFormats } from "./editor/formatOptions";
import { StatsView, extractSentenceAround } from "./ui/StatsView";
import { WordPopup } from "./ui/WordPopup";
import { BatchMnemonicModal } from "./ui/BatchMnemonicModal";
import { ExplainModal } from "./ui/ExplainModal";
import { PhraseModal } from "./ui/PhraseModal";
import { phraseActionOf } from "./ai/phraseCost";
import { prepareSelection } from "./ai/phrase";
import { isHanChar } from "./ai/mnemonicFacts";
import { AiSetupModal } from "./ui/AiSetupModal";
import { WhatsNewModal } from "./ui/whatsNew/WhatsNewModal";
import { notesOfLine, notesToShow } from "./ui/whatsNew/releaseNotes";
import { aiConfigured } from "./ai/aiConfigured";
import { loadApiKey, migrateLegacyKeys } from "./ai/secrets";
import { GenerateStoryModal } from "./ui/GenerateStoryModal";
import { PLUGIN_ICON, VIEW_TYPE_CHINESE, VIEW_TYPE_STATS } from "./constants";
import { noticeWithActions } from "./ui/notice";
import { WordStatus } from "./vocabulary/VocabularyTypes";
import { createQueuedDataBlobUpdater, PluginDataBlob, PluginDataMutation } from "./data/pluginDataUpdater";
import { BackupContext, BackupService, RestoreResult, StartupResult, createGzipCodec, sha256Hex } from "./data/BackupService";
import { formatBytes } from "./data/backupPolicy";
import { RestoreBackupModal } from "./ui/RestoreBackupModal";

/** Settings that are a group of plain values, and top-level lists: loaded as copies completed from the defaults. */
const SETTING_GROUPS = ["exposure", "srs", "story", "sync", "showHskColors", "progressChartSeries", "hskCoverageBuckets"] as const;
const SETTING_LISTS = ["enabledFormats", "formatOrder", "formatHidden", "topicRadarTopics"] as const;

/** A plugin load within this many ms of the page starting is Obsidian starting up, not a reload after an update. */
const PLUGIN_STARTUP_WINDOW_MS = 45_000;

export default class CciPlugin extends Plugin {
  settings: CciSettings = DEFAULT_SETTINGS;
  dictionary!: DictionaryService;
  dictDownloader!: DictionaryDownloader;
  settingsMirror!: SettingsMirror;
  tokenizer!: TokenizerService;
  vocab!: VocabularyStore;
  exposure!: ExposureTracker;
  srs!: SrsScheduler;
  ai!: AiProviderService;
  story!: StoryGenerator;
  enhance!: EnhanceDictionaryService;
  mnemonic!: MnemonicService;
  explain!: ExplainService;
  phraseExplain!: PhraseExplainService;
  proofread!: ProofreadService;
  simplify!: SimplifyService;
  /** Made with the plugin, not in onload: onunload closes it even after a load that failed early. */
  readonly popup: WordPopup = new WordPopup(this);
  /**
   * Per-entry dictionary overrides + user-added custom words. Live at
   * top-level in the plugin data blob so they survive a dictionary
   * redownload (which only rewrites .cci-dictionary.json).
   */
  dictionaryOverrides: DictionaryOverrides = {};
  /** Last `scriptVariant` the reader was actually rebuilt for. Drives
   *  {@link applyScriptSideEffects}; see that method for why. */
  private lastAppliedScriptVariant: CciSettings["scriptVariant"] = "simplified";
  /** Last `pronunciationRegion` the reader was actually rebuilt for. */
  private lastAppliedRegion: CciSettings["pronunciationRegion"] = "mainland";
  /** One Traditional-script suggestion per session, at most. */
  private traditionalPromptShown = false;
  dictionaryCustomWords: DictionaryCustomWords = {};

  private viewMode: ViewMode = "read";
  /** Surface being assembled while viewMode === "select-word". */
  pendingCustomSurface = "";
  /** Document offset of the first tapped word while viewMode === "format". */
  pendingFormatStart: number | null = null;
  /** First tap of the lightbulb tool: where the selection starts (a document offset), and the word that was tapped. */
  pendingPhraseStart: number | null = null;
  pendingPhraseStartSurface: string | null = null;
  /** Surface of that first tapped word, shown in the banner as feedback (#21). */
  pendingFormatStartSurface: string | null = null;
  private injectedMarkdownViews = new WeakSet<MarkdownView>();

  /** Counter timer that resets the persisted crash counter ~30s after
   *  onload completes (i.e. once we've proven we don't crash). */
  private crashResetTimer: number | null = null;
  /** Automatic backups (#149). Created in `startupData()`, before `data.json` is used for anything. */
  backups!: BackupService;
  /** `settings` as read from `data.json` at start-up, for the backup context until `this.settings` exists. */
  private startupSettings: Partial<CciSettings> | undefined;
  /** True when there was no saved settings blob at all at start-up: a new install has nothing to be told has changed. */
  private freshInstall = false;
  /** Set when this start is a downgrade the user has not yet answered; consumed once the sync bootstrap is done. */
  private pendingDowngrade: StartupResult["downgrade"] | null = null;
  private static CRASH_THRESHOLD = 5;
  private static CRASH_RESET_DELAY_MS = 30_000;
  private readonly queuedDataBlobUpdate = createQueuedDataBlobUpdater(
    () => this.loadData(),
    (blob) => this.saveData(blob)
  );

  async updateDataBlob(mutate: PluginDataMutation): Promise<void> {
    await this.queuedDataBlobUpdate(mutate);
  }

  /** Typed wrapper around Obsidian's `loadData()`. Returning a real
   *  `PluginDataBlob` shape stops the `any` taint from `loadData()` from
   *  cascading the `no-unsafe-*` lint cluster through every reader. */
  private async loadPluginData(): Promise<PluginDataBlob> {
    const raw = (await this.loadData()) as PluginDataBlob | null;
    return raw ?? {};
  }

  /** Path of the ~30-byte crash-state file. Computed once; `manifest.dir` is
   *  optional in Obsidian's API, hence the config-dir fallback. */
  private crashStatePath(): string {
    return crashStatePath(this.manifest, this.app.vault.configDir);
  }

  async onload(): Promise<void> {
    // Crash protection: if previous launches kept dying before the
    // stability mark fired, auto-disable so the user can recover via
    // Community plugins instead of being stuck in a reload loop.
    //
    // Reads and writes its own tiny file rather than the main data blob. The
    // blob is ~4.8 MB, and doing this through it meant two full parses and a
    // full rewrite on the critical path before Obsidian even shows the ribbon
    // icon — plus a re-upload of the blob on every launch of every synced
    // device. The write stays AWAITED: the increment has to be durable before
    // any risky work runs, or the guard cannot see the crash it exists for.
    try {
      const path = this.crashStatePath();
      const decision = decideOnLoad(
        await readCrashState(this.app.vault.adapter, path),
        CciPlugin.CRASH_THRESHOLD
      );
      await writeCrashState(this.app.vault.adapter, path, decision.next);
      if (decision.action === "clear-auto-disable") {
        new Notice(
          "Chinese plugin auto-disabled after repeated crashes. Re-enable it in Obsidian's community plugins settings after fixing the cause.",
          0
        );
        void this.app.plugins?.disablePlugin?.(this.manifest.id);
        return;
      }
      if (decision.action === "trip-threshold") {
        new Notice(
          `Chinese plugin auto-disabled: hit ${CciPlugin.CRASH_THRESHOLD} crashes in a row. Open Community plugins to re-enable.`,
          0
        );
        void this.app.plugins?.disablePlugin?.(this.manifest.id);
        return;
      }
    } catch (e) {
      // Fail open, as before: a crash-state problem must never stop the
      // plugin loading.
      console.warn("CCI crash-counter probe failed", e);
    }

    try {
      await this.onloadInner();
      // Schedule a "we're stable" reset of the crash counter. If anything
      // crashes the app within 30s of onload, the counter survives.
      this.crashResetTimer = window.setTimeout(() => {
        void this.resetCrashCounter(); // never rejects: it reports its own failures
      }, CciPlugin.CRASH_RESET_DELAY_MS);
      this.registerInterval(this.crashResetTimer);
    } catch (e) {
      console.error("CCI onload failed", e);
      // Sticky Notice so the actual error is visible to the user — on iOS
      // Obsidian's own "encountered an error while loading" is otherwise
      // opaque and there's no console.
      try {
        new Notice(
          `Chinese plugin failed to load: ${(e as Error)?.message ?? String(e)}`,
          0
        );
      } catch {
        /* if even Notice fails, give up — the throw below still flags it */
      }
      throw e;
    }
  }

  private async resetCrashCounter(): Promise<void> {
    try {
      const path = this.crashStatePath();
      const state = await readCrashState(this.app.vault.adapter, path);
      // Unconditional write would be cheap now, but skipping the no-op keeps
      // the file's mtime still on an already-clean launch.
      if (state.counter !== 0 || state.autoDisabled) {
        await writeCrashState(this.app.vault.adapter, path, DEFAULT_CRASH_STATE);
      }
    } catch (e) {
      console.warn("CCI crash-counter reset failed", e);
    }
  }

  /** `<plugin folder>`; `manifest.dir` is optional in Obsidian's API, hence the config-dir fallback. */
  private pluginDir(): string {
    return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }

  private makeBackupService(): BackupService {
    const dir = this.pluginDir();
    this.backups = new BackupService({
      adapter: this.app.vault.adapter,
      codec: createGzipCodec(),
      sha256: sha256Hex,
      now: () => new Date(),
      notify: (message, durationMs) => void new Notice(message, durationMs),
      dir: `${dir}/backups`,
      dataPath: `${dir}/data.json`,
      version: this.manifest.version,
      context: () => this.backupContext(),
    });
    return this.backups;
  }

  /** Read at the moment of use, so a settings change (or a moved mirror) is honoured without a restart. */
  private backupContext(): BackupContext {
    const s = (this.settings as CciSettings | undefined) ?? this.startupSettings ?? {};
    const keep =
      typeof s.backupsKeep === "number" && Number.isFinite(s.backupsKeep)
        ? Math.min(50, Math.max(1, Math.floor(s.backupsKeep)))
        : DEFAULT_SETTINGS.backupsKeep;
    return {
      enabled: s.backupsEnabled !== false,
      keep,
      vocabMirrorPath: s.sync?.mirrorEnabled && s.sync.mirrorPath ? s.sync.mirrorPath : null,
      settingsMirrorPath: s.sync?.settingsMirrorEnabled && s.sync.settingsMirrorPath ? s.sync.settingsMirrorPath : null,
    };
  }

  /**
   * Everything that must happen to data.json BEFORE the rest of the plugin starts using it, in this order:
   *  1. apply a restore the user queued last time (so no stale in-memory state exists yet that could overwrite it),
   *  2. read data.json (read-only),
   *  3. take the version-change snapshot of what the previous version left, or notice a downgrade.
   * Never throws: the service fails open, and a failure here must not stop the plugin loading.
   */
  private async startupData(): Promise<PluginDataBlob> {
    const backups = this.makeBackupService();
    try {
      const restore = await backups.applyPendingRestore();
      this.announceRestore(restore);
    } catch (e) {
      console.warn("CCI: applying a queued restore failed", e);
    }
    const blob = await this.loadPluginData();
    this.startupSettings = blob.settings;
    try {
      const result = await backups.startup();
      this.pendingDowngrade = result.downgrade ?? null;
    } catch (e) {
      console.warn("CCI: backup start-up check failed", e);
    }
    return blob;
  }

  private announceRestore(restore: RestoreResult): void {
    if (restore.status !== "applied" || !restore.entry) return;
    new Notice(
      `Chinese plugin: restored your data from the backup of ${new Date(restore.entry.createdAt).toLocaleString()}. What was here before is kept in Settings → Backups, so you can undo this.`,
      15_000
    );
  }

  /** After a downgrade: offer the backup of the data as this version's predecessor left it. Asked once per start. */
  private async promptDowngradeRestore(): Promise<void> {
    const d = this.pendingDowngrade;
    this.pendingDowngrade = null;
    if (!d) return;
    if (!d.candidate) {
      // Nothing to offer, and asking every start about something that cannot be acted on would only be noise.
      new Notice(
        `Chinese plugin: you went back from ${d.from} to ${d.to}. There is no earlier backup to restore, so your data stays as ${d.from} left it.`,
        15_000
      );
      await this.backups.keepCurrent();
      return;
    }
    const candidate = d.candidate;
    const choice = await new Promise<"restore" | "keep" | "later">((resolve) => {
      new RestoreBackupModal(
        this.app,
        {
          from: d.from,
          to: d.to,
          backupDate: new Date(candidate.createdAt),
          includesSyncFiles: candidate.includes.some((i) => i !== "data"),
        },
        resolve
      ).open();
    });
    if (choice === "restore") {
      const r = await this.backups.stageRestore(candidate.id);
      new Notice(`Chinese plugin: ${r.message}`, r.ok ? 0 : 15_000);
    } else if (choice === "keep") {
      await this.backups.keepCurrent();
    }
  }

  /**
   * Did this load of the plugin happen as part of Obsidian starting up? Obsidian loads plugins within the first seconds of
   * a start, whereas an update applied while it is running (the community browser, BRAT) reloads the plugin much later in
   * the same window. The difference matters: only after a real start has the update fully applied (open views rebuilt,
   * new settings groups registered).
   */
  private loadedAtStartup(): boolean {
    return performance.now() < PLUGIN_STARTUP_WINDOW_MS;
  }

  /**
   * The one-time "What's new" popup after an upgrade. A new install is told nothing (nothing has changed for it); anyone
   * else is shown the notes newer than the last version they were told about.
   *
   * It appears only after a real start of Obsidian, so that what it describes is actually there. An update applied while
   * Obsidian was running gets a single hint to restart instead, and the popup follows on the next start. The version is
   * saved BEFORE the popup opens, so it cannot appear twice, not even if Obsidian is closed while it is open.
   */
  async maybeShowWhatsNew(): Promise<void> {
    const current = this.manifest.version;
    if (this.freshInstall && this.settings.lastSeenVersion === "") {
      this.settings.lastSeenVersion = current;
      await this.saveSettingsSilently();
      return;
    }
    if (!this.settings.showWhatsNew) return;
    const notes = notesToShow(this.settings.lastSeenVersion, current);
    if (notes.length === 0) return;
    if (!this.loadedAtStartup()) {
      const newest = notes[notes.length - 1].version;
      if (this.settings.whatsNewHintedFor !== newest) {
        this.settings.whatsNewHintedFor = newest;
        await this.saveSettingsSilently();
        new Notice(
          `Chinese plugin updated to ${current}. Restart Obsidian to finish updating; a short “What's new” will appear then.`,
          12_000
        );
      }
      return;
    }
    this.settings.lastSeenVersion = current;
    await this.saveSettingsSilently();
    new WhatsNewModal(this.app, notes, () => void this.stopShowingWhatsNew()).open();
  }

  /** "Don't show again" in the popup: turns the setting off and says where to turn it back on. */
  private async stopShowingWhatsNew(): Promise<void> {
    this.settings.showWhatsNew = false;
    await this.saveSettingsSilently();
    new Notice("Release notes turned off. You can turn them back on in this plugin's settings, in the about section.", 8_000);
  }

  /** The "Show what's new" command: the notes of the whole running minor line again, on demand. */
  showWhatsNew(): void {
    const notes = notesOfLine(this.manifest.version);
    if (notes.length === 0) {
      new Notice("There are no release notes for this version.");
      return;
    }
    new WhatsNewModal(this.app, notes, () => void this.stopShowingWhatsNew()).open();
  }

  /** Is an AI provider usable (AI on, and a key or a server address)? */
  aiConfigured(): boolean {
    return aiConfigured(this.settings.ai, (p) => loadApiKey(this.app, this.settings.ai, p));
  }

  /** Tell a user who has not set AI up to do so, and take them to the settings. */
  promptAiSetup(what: string): void {
    new AiSetupModal(this.app, this.manifest.id, what).open();
  }

  /** The "Back up plugin data now" command. */
  async backupNow(): Promise<void> {
    const r = await this.backups.snapshot();
    if (r.entry) {
      new Notice(`Chinese plugin: backed up your data (${formatBytes(r.entry.storedBytes)}).`);
    } else if (r.skipped === "unchanged") {
      new Notice("Chinese plugin: nothing has changed since the last backup, so there is nothing new to save.");
    } else if (r.skipped === "no-data") {
      new Notice("Chinese plugin: there is no saved data to back up yet.");
    }
    // A failure has already been reported by the service.
  }

  private async onloadInner(): Promise<void> {
    // Custom icon: the character 中 (zhōng / middle) — clearly signals
    // "Chinese view" and avoids visual collision with Obsidian's native
    // read/edit toggle which uses book-open / pencil.
    addIcon(
      PLUGIN_ICON,
      '<text x="50" y="82" text-anchor="middle" font-family="-apple-system, system-ui, sans-serif" font-size="95" font-weight="600" fill="currentColor">中</text>'
    );

    // Keep onload light. Load just settings + small services.
    //
    // `startupData()` is the ONLY place that reads data.json before the first write, and everything below that can
    // write (the fire-and-forget saves at the HSK colour derivation, the override re-key,
    // dedupeOnLoad, the vault bootstrap) comes after it. Keep it that way: a snapshot is only worth anything if it is
    // taken before the first thing that could change the data (pinned by src/tests/backupWiring.test.ts).
    const blob = await this.startupData();
    const rawSettings = blob.settings ?? {};
    this.freshInstall = Object.keys(rawSettings).length === 0;
    // Run pre-merge migrations on the raw blob so legacy flat-shaped
    // ai.* fields (v1) get folded into ai.ollama.* before DEFAULT_SETTINGS
    // injects an empty ai.ollama and erases them.
    const { migrated, rescuedOllamaApiKey } = migrateAiSettingsToV2(rawSettings);
    this.settings = { ...DEFAULT_SETTINGS, ...migrated };
    // Merge ai sub-objects deeply so partial blobs keep their usageLog
    // across reloads when DEFAULT_SETTINGS.ai would otherwise replace it
    // wholesale.
    if (migrated.ai) {
      this.settings.ai = {
        ...DEFAULT_SETTINGS.ai,
        ...migrated.ai,
        ollama: { ...DEFAULT_SETTINGS.ai.ollama, ...migrated.ai.ollama },
        usageLog: migrated.ai.usageLog ?? [],
        // Copies, and merged key by key: a hand-edited blob may hold only some of the keys, and the defaults object
        // must never be the one a settings change writes into.
        promptExtras: { ...DEFAULT_SETTINGS.ai.promptExtras, ...migrated.ai.promptExtras },
        promptOverrides: { ...DEFAULT_SETTINGS.ai.promptOverrides, ...migrated.ai.promptOverrides },
      };
      // Belt-and-suspenders: the localStorage move means apiKey must
      // never be persisted to data.json. Force it back to "" in case a
      // hand-edited or older blob slipped one in.
      this.settings.ai.ollama.apiKey = "";
      this.settings.ai.mnemonicPrompt = migrateMnemonicPrompt(this.settings.ai.mnemonicPrompt);
    }
    // Always a copy, key by key: a blob from before 0.9.2 has none, and the defaults object must never be the one
    // a key rescue writes into.
    this.settings.ai = {
      ...this.settings.ai,
      keySecrets: { ...DEFAULT_SETTINGS.ai.keySecrets, ...this.settings.ai.keySecrets },
    };
    // One-time display-mode migration: popup-only and color-only used to be
    // separate options but rendered identically (no inline annotation, with
    // a color tint). Collapse both into "none". Run before applyCustomColors
    // and before any view picks up the value.
    const dm = this.settings.defaultDisplayMode as string;
    if (dm === "popup-only" || dm === "color-only") {
      this.settings.defaultDisplayMode = "none";
    }
    // Every plain group is completed key by key and is always a copy: a blob that lacks a group (a fresh install) or a
    // key of one (written before the key existed, hand-edited, or mirrored from an older device) must get the default,
    // and the defaults object must never be the one a settings change writes into.
    for (const key of SETTING_GROUPS) {
      const saved = (migrated as Record<string, unknown>)[key];
      const kept = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
      (this.settings as unknown as Record<string, unknown>)[key] = { ...structuredClone(DEFAULT_SETTINGS[key]), ...kept };
    }
    for (const key of SETTING_LISTS) this.settings[key] = [...this.settings[key]] as never;
    // Same for the Explain settings (#186): a blob from before 0.9.0 has none, and a hand-edited one may miss a key.
    this.settings.explain = { ...DEFAULT_SETTINGS.explain, ...this.settings.explain };
    // Merge customColors deeply so older blobs missing hsk subkeys get the defaults.
    this.settings.customColors = {
      ...DEFAULT_SETTINGS.customColors,
      ...(this.settings.customColors ?? {}),
      hsk: {
        ...DEFAULT_SETTINGS.customColors.hsk,
        ...((this.settings.customColors?.hsk) ?? {}),
      },
    };
    // Same deep-merge for the reader text colors (#22) so a blob written
    // before 0.5.0 — or a settings-mirror patch carrying only `enabled` —
    // still ends up with all three hexes present.
    this.settings.textColors = {
      ...DEFAULT_SETTINGS.textColors,
      ...(this.settings.textColors ?? {}),
    };
    // The reader is about to be built for whatever script is stored, so
    // record it as already applied — otherwise the first saveSettings()
    // would see a change from the "simplified" field initialiser and
    // re-tokenize for nothing. Set BEFORE the accent-derivation save below:
    // saveSettingsSilently() runs applyScriptSideEffects() synchronously, so
    // leaving these at their initialisers would let a stored "traditional"
    // fire view refreshes here, before tokenizer/vocab even exist.
    this.lastAppliedScriptVariant = this.settings.scriptVariant;
    this.lastAppliedRegion = this.settings.pronunciationRegion;
    // Move an API key kept by an older version (v1 ai.apiKey, or the pre-0.9.2 localStorage copy) into Obsidian's
    // secret storage, so the learner does not have to paste it again.
    if (migrateLegacyKeys(this.app, this.settings.ai, { ollama: rescuedOllamaApiKey ?? "" })) {
      void this.saveSettingsSilently();
    }
    // First install: derive the HSK palette from the active Obsidian
    // accent color so the default looks intentional rather than rainbow.
    // Subsequent loads honor whatever the user has saved.
    if (!this.settings.hskColorsDerivedFromAccent) {
      this.settings.customColors.hsk = deriveHskColorsFromAccent(this.app.workspace.containerEl.doc);
      this.settings.hskColorsDerivedFromAccent = true;
      // System-driven save (not a user setting change) — don't mark the
      // device as "touched". Otherwise a fresh install would start
      // broadcasting defaults via the settings mirror.
      void this.saveSettingsSilently();
    }
    this.applyColors();
    // Snapshot the initial filtered-settings fingerprint so saveSettings
    // can tell whether a UI change actually altered a sync-eligible field.
    this.lastSharedFingerprint = JSON.stringify(filterSettingsForSharing(this.settings));

    // 0.6.0 re-keys dictionary overrides after the pinyin repair. Unlike
    // WordRecords — which dedupeOnLoad() re-derives every load — overrides
    // are a plain map that is never re-derived, so they need this one-shot
    // pass or the ~1,070 affected entries would be orphaned. Pure string
    // transform: it must not consult the dictionary, which is still
    // unloaded at this point and only reads lazily on first tokenize.
    const migratedOverrides = migrateOverrideKeys(blob.dictionaryOverrides ?? {});
    this.dictionaryOverrides = migratedOverrides.overrides;
    this.dictionaryCustomWords = blob.dictionaryCustomWords ?? {};

    this.dictionary = new DictionaryService(this.app);
    this.dictionary.setOverlay(
      () => this.dictionaryOverrides,
      () => this.dictionaryCustomWords
    );
    this.dictDownloader = new DictionaryDownloader(this.app);
    this.settingsMirror = new SettingsMirror(this);
    this.vocab = new VocabularyStore(this, this.dictionary, () => this.settings);
    this.vocab.setDictionaryMirrorBridge({
      getOverrides: () => this.dictionaryOverrides,
      getCustomWords: () => this.dictionaryCustomWords,
      mergeRemote: (o, c) => this.mergeMirroredDictionaryData(o, c),
    });
    await this.vocab.load(blob);
    if (migratedOverrides.moved > 0) {
      // Write the re-keyed override map back once so the on-disk blob stops
      // carrying legacy keys.
      //
      // Deliberately NOT saveDictionaryUserData(): that flushes through
      // vocab.flushSave(), which schedules a mirror write. At this point
      // `bootstrapMirrorAfterLoad()` has not run yet, so the mirror still
      // holds the remote envelope this device has never merged — writing
      // local-only vocabulary over it would lose whatever another device
      // had. The mirror picks the corrected keys up on its next natural
      // write, after the bootstrap merge.
      //
      // Errors are swallowed rather than floated: an unhandled rejection
      // during onload surfaces as Obsidian's generic "plugin encountered an
      // error while loading", and the migration is idempotent, so failing
      // here just means it runs again next launch.
      void this.updateDataBlob((b) => {
        b.dictionaryOverrides = this.dictionaryOverrides;
      }).catch((e) => console.error("CCI: override key migration write failed", e));
    }
    this.registerSyncMirrorWatchers();
    this.startSyncMirrorPoller();

    this.tokenizer = new TokenizerService(this.dictionary, {
      hasRecord: (s) => !!this.vocab.bySurface(s),
      knownBoost: (s) => {
        const r = this.vocab.bySurface(s);
        if (!r) return 0;
        if (r.status === "known") return 0.3;
        if (r.status === "unknown") return 0.2;
        return 0.1;
      },
    }, () => this.settings);

    this.exposure = new ExposureTracker(this.vocab, () => this.settings);
    this.srs = new SrsScheduler(this.vocab, () => this.settings);
    this.ai = new AiProviderService(
      () => this.settings.ai,
      this.app,
      () => this.settings.story.folder,
      (entry) => this.recordAiUsage(entry)
    );
    this.story = new StoryGenerator(this.app, this.ai, this.tokenizer, this.srs, this.vocab, () => this.settings, this.dictionary);
    this.enhance = new EnhanceDictionaryService(this.ai, () => this.settings);
    this.mnemonic = new MnemonicService(this.ai, () => this.settings);
    const ai = () => this.settings.ai;
    this.explain = new ExplainService(this.ai, () => ({ extra: ai().promptExtras.explain, override: ai().promptOverrides.explain }));
    this.phraseExplain = new PhraseExplainService(this.ai, () => ({ extra: ai().promptExtras.phrase, override: ai().promptOverrides.phrase }));
    this.proofread = new ProofreadService(this.ai, () => ({ extra: ai().promptExtras.proofread, override: ai().promptOverrides.proofread }));
    this.simplify = new SimplifyService(
      this.ai,
      (text) => measureText(text, { tokenize: (t) => this.tokenizer.tokenize(t), statusOf: (s) => this.vocab.bySurface(s)?.status }),
      (text) => looksTraditional(text, this.dictionary),
      () => ({ extra: ai().promptExtras.simplify, override: ai().promptOverrides.simplify })
    );

    this.registerView(VIEW_TYPE_CHINESE, (leaf) => new ChineseTextFileView(leaf, this));
    this.registerView(VIEW_TYPE_STATS, (leaf) => new StatsView(leaf, this));

    this.addSettingTab(new CciSettingsTab(this.app, this));

    this.registerCommands();

    // Ribbon: mobile only. On desktop the MarkdownView header already gets
    // the same action (`injectMarkdownHeaderActions` → `addAction`), so a
    // left-panel ribbon button is redundant. iOS doesn't expose addAction,
    // so the ribbon (== bottom toolbar on mobile) stays as the entry point.
    if (Platform.isMobile) {
      this.addRibbonIcon(PLUGIN_ICON, "Open current note in Chinese learning view", () => {
        void this.openCurrentInChineseView();
      });
    }

    this.registerEvent(
      this.app.workspace.on("file-open", () => this.injectMarkdownHeaderActions())
    );
    // Pop-out windows are documents of their own: give them the colors as they open.
    this.registerEvent(
      this.app.workspace.on("window-open", (win) => {
        this.popoutDocs.add(win.doc);
        this.applyColors();
      })
    );
    this.registerEvent(this.app.workspace.on("window-close", (win) => this.popoutDocs.delete(win.doc)));
    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.injectMarkdownHeaderActions();
        this.restartSyncPollerIfModeChanged();
      })
    );
    // When a Chinese view becomes active, immediately check the mirror so
    // the user sees changes from other devices without waiting for the
    // next poll tick. Also re-evaluate fast / slow poll mode.
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        this.restartSyncPollerIfModeChanged();
        if (leaf && leaf.view?.getViewType?.() === VIEW_TYPE_CHINESE) {
          void this.checkMirrorOnce();
        }
        void this.checkSettingsMirrorOnce();
      })
    );
    // Window focus = user came back to this device, likely after editing
    // settings on the other one. Check the settings mirror immediately.
    this.registerDomEvent(window, "focus", () => {
      void this.checkSettingsMirrorOnce();
    });
    this.app.workspace.onLayoutReady(() => {
      this.injectMarkdownHeaderActions();
      // Pop-outs restored with the layout, or open when the plugin is switched on, fired no window-open for us.
      const main = this.app.workspace.containerEl.doc;
      this.app.workspace.iterateAllLeaves((leaf) => {
        const doc = leaf.view.containerEl.doc;
        if (doc !== main) this.popoutDocs.add(doc);
      });
      this.applyColors();
    });

    // Background bootstrap: auto-download the dictionary if missing, then
    // index the vault on first run so the stats dashboard reflects every
    // Chinese note, not only the ones the user has visited. Fire-and-forget
    // so we don't block onload — but never leak an unhandled rejection
    // (iOS WKWebView surfaces those as load failures).
    this.bootstrapVault().catch((e) => console.error("CCI bootstrap failed", e));

    // Heavy mirror merge runs after layout-ready, isolated from onload, so
    // a stalled / failed Files-provider read (Nextcloud / iCloud on iOS)
    // can never cascade into a plugin load failure.
    this.app.workspace.onLayoutReady(() => {
      const vocabBoot = this.bootstrapVocabMirror();
      const settingsBoot = this.settingsMirror.bootstrap().catch((e) =>
        console.error("CCI settings mirror bootstrap failed", e)
      );
      // The downgrade question comes AFTER both sync bootstraps have settled, so it never stacks on top of the sync
      // conflict dialog (they are both modals) and the data it describes is the data the sync left.
      void Promise.allSettled([vocabBoot, settingsBoot])
        .then(() => this.promptDowngradeRestore())
        .catch((e) => console.warn("CCI: downgrade prompt failed", e))
        // After the downgrade question (both are modals) so the two never stack.
        .then(() => this.maybeShowWhatsNew())
        .catch((e) => console.warn("CCI: what's-new popup failed", e));
      // One-shot auto-story check shortly after layout-ready — covers the
      // case where the user opened the app well after their configured
      // target time and we shouldn't make them wait for the first tick.
      window.setTimeout(() => void this.tickAutoStory(), 3000);
    });
    // Periodic auto-story tick. Cheap when disabled (early-return path).
    const autoStoryHandle = window.setInterval(
      () => void this.tickAutoStory(),
      5 * 60_000
    );
    this.registerInterval(autoStoryHandle);
  }

  /** Wait between concluding "no story yet today" and actually generating
   *  one, so a story written by another device in the same vault has
   *  time to land via the user's sync backend (remotely-save, iCloud,
   *  etc.). Without this, two devices that both hit `tickAutoStory`
   *  near the configured target time would each produce a story. */
  private static AUTO_STORY_SYNC_BUFFER_MS = 3 * 60_000;

  /** Look in the configured story folder for any file whose basename
   *  starts with `${today} - `. `commitPreviewAsNote` uses that exact
   *  prefix, so a true result here means another device (or this device
   *  on a prior tick) already generated today's story. Synced via the
   *  vault, so it survives cross-device. */
  private async todaysStoryExists(today: string): Promise<boolean> {
    const folderPath = normalizePath(this.settings.story.folder);
    const folder = this.app.vault.getAbstractFileByPath(folderPath);
    if (!(folder instanceof TFolder)) return false;
    const prefix = `${today} - `;
    for (const child of folder.children) {
      if (child instanceof TFile && child.basename.startsWith(prefix)) {
        return true;
      }
    }
    return false;
  }

  /** Periodic check that drives the "one auto-generated story per day"
   *  feature. Early-exits unless enabled, the configured local time has
   *  passed, today hasn't yet produced a story, and the 30-min retry
   *  throttle has elapsed. Failures don't carry across midnight — the
   *  date-string equality check resets state implicitly. */
  private async tickAutoStory(): Promise<void> {
    const s = this.settings.story;
    if (!s?.autoGenerateEnabled) return;
    const now = new Date();
    const today = localDateString(now);
    let blob = await this.loadPluginData();
    if (blob.__autoStoryLastSuccessDate === today) return;

    const target = parseHHMMToDate(s.autoGenerateTime, now);
    if (now.getTime() < target.getTime()) return;

    const lastAtt = blob.__autoStoryLastAttemptAt
      ? new Date(blob.__autoStoryLastAttemptAt)
      : null;
    if (lastAtt && now.getTime() - lastAtt.getTime() < 30 * 60_000) return;

    // Cross-device dedup: another device on the same vault may have
    // already generated today's story. Local `__autoStoryLastSuccessDate`
    // lives in data.json which is per-device, so it can't be trusted on
    // its own. Vault file check is the source of truth.
    if (await this.todaysStoryExists(today)) {
      await this.updateDataBlob((b) => {
        b.__autoStoryLastSuccessDate = today;
      });
      return;
    }

    // Mark the attempt before kicking off, so generationInFlight guards
    // can't end up running this tick repeatedly inside the throttle window.
    await this.updateDataBlob((b) => {
      b.__autoStoryLastAttemptAt = now.toISOString();
    });

    if (!this.settings.ai?.enabled) return;

    // Sync buffer: pause briefly then re-check. Lets a story file written
    // by another device arrive via remotely-save / iCloud before we
    // duplicate the work.
    await new Promise<void>((resolve) =>
      window.setTimeout(resolve, CciPlugin.AUTO_STORY_SYNC_BUFFER_MS)
    );
    if (await this.todaysStoryExists(today)) {
      await this.updateDataBlob((b) => {
        b.__autoStoryLastSuccessDate = today;
      });
      return;
    }

    try {
      const preview = await this.story.generatePreview({
        dueCount: s.defaultDueCount,
        lengthChars: s.defaultLengthChars,
        style: s.defaultStyle,
        targetHsk: "auto",
        includeGlossary: s.includeGlossary,
      });
      await this.story.commitPreviewAsNote(preview);
      await this.updateDataBlob((b) => {
        b.__autoStoryLastSuccessDate = today;
      });
      new Notice("Daily Chinese story generated.");
    } catch (e) {
      console.warn("CCI auto-story: generation failed", e);
      // No further bookkeeping — the 30-min throttle handles retries.
      // Day-rollover wipes lastAttempt indirectly via the date check.
    }
  }

  private async bootstrapVocabMirror(): Promise<void> {
    try {
      await this.vocab.bootstrapMirrorAfterLoad();
      this.refreshChineseViews();
      this.refreshStatsViews();
    } catch (e) {
      console.error("CCI sync: mirror bootstrap failed", e);
      try {
        new Notice(
          `Chinese plugin: mirror sync failed — ${(e as Error)?.message ?? String(e)}. The plugin is still usable; use "Force re-sync now" in Settings → Sync to retry.`,
          8000
        );
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Auto-download the dictionary (if enabled + missing), then warm the
   * tokenizer, then scan the vault once to seed vocabulary records.
   * Re-running it records exposures again on the same canonical keys.
   */
  private async bootstrapVault(): Promise<void> {
    try {
      if (this.settings.autoDownloadDictionary && !(await this.dictionary.isOnDisk())) {
        const notice = new Notice("Chinese plugin: downloading dictionary…", 0);
        try {
          await this.dictDownloader.run();
          await this.dictionary.reload();
          this.vocab.clearSurfaceCache();
          notice.setMessage("Chinese plugin: dictionary ready.");
          window.setTimeout(() => notice.hide(), 3000);
        } catch (err) {
          notice.setMessage(
            "Chinese plugin: dictionary download failed — " + (err as Error).message
          );
          window.setTimeout(() => notice.hide(), 6000);
          return;
        }
      } else {
        // Dictionary is already on disk (or auto-download disabled). Make
        // sure it is loaded into memory.
        await this.dictionary.ensureLoaded();
      }
      if (!this.settings.vaultIndexed) {
        await indexVaultWithNotice(this);
      }
    } catch (err) {
      console.error("CCI bootstrap failed", err);
    }
  }

  onunload(): void {
    // The word card lives in the page's body, outside every view: take it (and its click listener) with the plugin.
    this.closeWordPopup();
    // Fire-and-forget the flush chain so Obsidian's void-returning Plugin
    // signature is preserved. Detaching leaves is intentionally skipped: the
    // review lint rule `obsidianmd/detach-leaves` forbids it, because the view would come back at its default
    // location on the next enable even if the learner had moved it. (Obsidian's Workspace page says plugins are
    // responsible for removing leaves they add; we follow the lint and leave them, which Obsidian shows as empty.)
    void (async () => {
      // Clean shutdown = we ran fine. Reset the crash counter eagerly so
      // user-triggered toggles don't accumulate toward the threshold.
      await this.resetCrashCounter();
      await this.vocab.flushSave();
      // Force-flush any pending debounced mirror write so we don't lose
      // the tail of an exposure burst on quit.
      await this.vocab.flushMirrorNow();
      await this.settingsMirror?.flushNow().catch(() => {});
    })();
  }

  /** Fingerprint of the shareable subset of settings at last save. Used
   *  to detect whether a UI change actually altered any sync-eligible
   *  field. Pure sync-config edits (mirror toggle, mirror path, poll
   *  interval) don't change the filtered fingerprint, so they don't
   *  mark the device as touched and don't trigger a clobbering write. */
  private lastSharedFingerprint: string | null = null;

  /**
   * Offer to switch to Traditional when a note plainly is.
   *
   * Shown at most once per session and never again after "Don't ask again",
   * and it never switches on its own — detection is one-directional and
   * deliberately conservative (see `scriptDetect.ts`), but a wrong guess
   * that silently rebuilt the reader would be far worse than a missed one.
   */
  maybeSuggestTraditional(text: string): void {
    if (this.traditionalPromptShown) return;
    if (this.settings.traditionalPromptDismissed) return;
    if (this.settings.scriptVariant !== "simplified") return;
    if (!looksTraditional(text, this.dictionary)) return;
    this.traditionalPromptShown = true;

    noticeWithActions(
      "This note looks like it uses traditional Chinese characters. Switch so words are recognised correctly?",
      [
        {
          label: "Switch to traditional",
          run: () => {
            this.settings.scriptVariant = "traditional";
            void this.saveSettings().then(() => this.offerReindexAfterScriptChange());
          },
        },
        {
          label: "Don't ask again",
          run: () => {
            this.settings.traditionalPromptDismissed = true;
            void this.saveSettings();
          },
        },
      ],
      15000
    );
  }

  /** Documents of pop-out windows that are open (see the `window-open` handler). */
  private readonly popoutDocs = new Set<Document>();

  /**
   * Put the custom colors on every document that shows notes: the workspace's and its pop-outs'.
   * Not `activeDocument`: Obsidian 1.16's native interface can show the settings, where colors are picked and the
   * plugin is switched on, in a document of their own.
   */
  applyColors(): void {
    applyCustomColors(this.settings, [this.app.workspace.containerEl.doc, ...this.popoutDocs]);
  }

  /**
   * Offer to re-index the vault after the user changes the script.
   *
   * A vault index built under the other script tokenized every note in the
   * script it did not know about into single characters. Re-indexing adds
   * the correct multi-character records; it does not remove the old
   * single-character ones, which are real words in their own right.
   *
   * Called from the three paths where a PERSON changed the script — the
   * settings tab, the reading view's overflow menu, and the "this note looks
   * Traditional" prompt — and, with a `reason`, from applyScriptSideEffects()
   * when the change arrived from another device.
   *
   * Offering it on the remote path is safe as of 0.6.0: the index is
   * idempotent now, so the earlier objection — a surprise bulk write on an
   * idle device — no longer applies, and this is only a button either way.
   */
  offerReindexAfterScriptChange(opts: { reason?: string; offerReindex?: boolean } = {}): void {
    const offer = opts.offerReindex ?? true;
    // Nothing to say: a change the user just made here that does not alter what
    // is indexed needs neither a notice nor a re-index.
    if (!offer && !opts.reason) return;
    noticeWithActions(
      offer
        ? `${opts.reason ?? "Text script changed."} Re-index the vault so word counts match the new script?`
        : (opts.reason as string), // set here: no offer and no reason returned above
      offer ? [{ label: "Re-index vault", run: () => void indexVaultWithNotice(this) }] : [],
      12000
    );
  }

  /**
   * Re-tokenize when the script changed, wherever that change came from.
   *
   * Four paths can move `scriptVariant`: the settings tab, the reading
   * view's overflow menu, `importSettings()`, and a remote `SettingsMirror`
   * apply. The last two replace `this.settings` wholesale and then refresh
   * views only — so a script flip arriving that way would repaint fresh
   * colors over a stale trie, with no error anywhere. Rather than remember
   * the invalidation sequence at four call sites, everything funnels
   * through here off a single remembered value.
   *
   * A plain redecorate is not enough: tokens (and the `selected` entry the
   * ruby reads) are captured at tokenize time. Same reasoning as
   * `setDictionaryOverride` above.
   */
  applyScriptSideEffects(opts: { remote?: boolean } = {}): void {
    const next = {
      script: this.settings.scriptVariant,
      region: this.settings.pronunciationRegion,
    };
    const plan = planScriptChange(
      { script: this.lastAppliedScriptVariant, region: this.lastAppliedRegion },
      next,
      { remote: opts.remote }
    );
    if (plan.noop) return;
    const prevScript = this.lastAppliedScriptVariant;
    this.lastAppliedScriptVariant = next.script;
    this.lastAppliedRegion = next.region;

    if (plan.rebuildTrie) {
      this.tokenizer?.invalidate();
      this.vocab?.clearSurfaceCache();
    }
    if (plan.retokenize) {
      clearTokenCache();
      // After clearTokenCache(), never before: invalidateCaches() re-derives
      // the stats view's note scope by re-tokenizing that note, and doing so
      // ahead of the clear would just re-read the stale cached tokens.
      if (plan.rebuildTrie) {
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_STATS)) {
          const v = leaf.view;
          if (v instanceof StatsView) v.invalidateCaches();
        }
      }
      this.forceRetokenizeViews();
      this.refreshChineseViews();
      this.refreshStatsViews();
    }
    if (plan.notifyRemote) {
      // Say where it came from. Without this the reader just re-segments and
      // the flashcards switch script with no explanation on a device the user
      // never touched.
      const label =
        next.script === "traditional" ? "Traditional" :
        next.script === "simplified" ? "Simplified" : "Automatic";
      this.offerReindexAfterScriptChange({
        reason: `Text script changed to ${label} (synced from another device).`,
        // Automatic and Traditional index the same set, so a move between them
        // has nothing to re-index — but the user still deserves to know why
        // their reader just changed.
        offerReindex: indexedSetChanged(prevScript, next.script),
      });
    }
  }

  async saveSettings(): Promise<void> {
    const fp = JSON.stringify(filterSettingsForSharing(this.settings));
    const shareableChanged = fp !== this.lastSharedFingerprint;
    this.lastSharedFingerprint = fp;
    await this.saveSettingsSilently({ markUserTouched: shareableChanged });
    if (shareableChanged) this.settingsMirror?.scheduleWrite();
  }

  /** Persist settings without scheduling a mirror write. Used by
   *  SettingsMirror.absorbExternalChange after applying a remote envelope
   *  (to avoid an echo loop) and by system-driven saves like the HSK
   *  accent derivation at first install (we don't want internal writes
   *  to mark the user as "touched" and start broadcasting defaults). */
  async saveSettingsSilently(
    opts: { markUserTouched?: boolean; remote?: boolean } = {}
  ): Promise<void> {
    // The guard lives here rather than in saveSettings() because
    // SettingsMirror applies a remote settings change through this method
    // directly — putting it one level up would miss exactly the path that
    // is hardest to notice going wrong. `remote` is set by that one caller
    // and by nothing else; every other path is a change the user just made.
    this.applyScriptSideEffects({ remote: opts.remote });
    await this.updateDataBlob((blob) => {
      blob.settings = this.settings;
      if (opts.markUserTouched) {
        blob.__settingsTouchedAt = new Date().toISOString();
      }
    });
    this.applyColors();
  }

  /** Append a token-usage record. Prunes the log to the last 35 days so
   *  the data blob never grows unbounded (one entry per AI call ≈ 60 B).
   *  Debounced save keeps a story-repair-loop burst from thrashing disk. */
  private aiUsageSaveTimer: number | null = null;
  /** Listeners told about every recorded AI call, so a long job can add up what it cost. */
  private aiUsageListeners = new Set<(entry: AiUsageEntry) => void>();
  onAiUsage(listener: (entry: AiUsageEntry) => void): () => void {
    this.aiUsageListeners.add(listener);
    return () => void this.aiUsageListeners.delete(listener);
  }

  recordAiUsage(entry: AiUsageEntry): void {
    for (const l of this.aiUsageListeners) l(entry);
    const cutoff = Date.now() - 35 * 24 * 60 * 60 * 1000;
    const log = (this.settings.ai.usageLog ?? []).filter((e) => e.ts >= cutoff);
    log.push(entry);
    this.settings.ai.usageLog = log;
    if (this.aiUsageSaveTimer != null) window.clearTimeout(this.aiUsageSaveTimer);
    this.aiUsageSaveTimer = window.setTimeout(() => {
      this.aiUsageSaveTimer = null;
      void this.saveSettingsSilently();
    }, 1500);
  }

  /** Has the user changed any setting on this device through the UI? Used
   *  by SettingsMirror to gate writes (fresh device must not overwrite
   *  a remote envelope it hasn't seen yet). */
  async hasUserTouchedSettings(): Promise<boolean> {
    const blob = await this.loadPluginData();
    return !!blob.__settingsTouchedAt;
  }

  /** Persist dictionary overrides + custom words atomically. Also rewrites
   *  the vault mirror (if enabled) so other devices see the change. */
  private async saveDictionaryUserData(): Promise<void> {
    await this.updateDataBlob((blob) => {
      blob.dictionaryOverrides = this.dictionaryOverrides;
      blob.dictionaryCustomWords = this.dictionaryCustomWords;
    });
    // Force a mirror write so the envelope picks up the new dictionary
    // data even when no vocab change is pending.
    await this.vocab.flushSave();
  }

  /**
   * Apply a remote mirror's dictionary user data on top of ours. Per-entry
   * last-write-wins by updatedAt (additive only — no tombstones in v1).
   */
  async mergeMirroredDictionaryData(
    overrides: DictionaryOverrides,
    customWords: DictionaryCustomWords
  ): Promise<void> {
    let mutated = false;
    // A device still on 0.5.1 mirrors override keys in the legacy spelling,
    // so they have to be migrated on the way in as well — the onload pass
    // only ever sees this device's own blob.
    const { overrides: incoming } = migrateOverrideKeys(overrides);
    for (const [k, v] of Object.entries(incoming)) {
      const local = this.dictionaryOverrides[k];
      const localTs = local?.updatedAt ?? "";
      const remoteTs = v?.updatedAt ?? "";
      if (!local || remoteTs > localTs) {
        this.dictionaryOverrides[k] = v;
        mutated = true;
      }
    }
    for (const [k, v] of Object.entries(customWords)) {
      const local = this.dictionaryCustomWords[k];
      const localTs = local?.updatedAt ?? "";
      const remoteTs = v?.updatedAt ?? "";
      if (!local || remoteTs > localTs) {
        this.dictionaryCustomWords[k] = v;
        mutated = true;
      }
    }
    if (!mutated) return;
    // Persist WITHOUT triggering another mirror write loop — the mirror
    // hash will match what was just absorbed, so the watcher would no-op
    // anyway, but skip the redundant work.
    await this.updateDataBlob((blob) => {
      blob.dictionaryOverrides = this.dictionaryOverrides;
      blob.dictionaryCustomWords = this.dictionaryCustomWords;
    });
    // No dictionary reload: overrides and custom words are a live overlay read inside lookup(), and the file on
    // disk did not change. But bySurface() memoises what lookup() resolves, so a newly absorbed custom word
    // could keep resolving to a cached miss.
    this.vocab.clearSurfaceCache();
    this.refreshTokenizerCustomWords();
    this.refreshChineseViews();
    this.refreshStatsViews();
  }

  async setDictionaryOverride(key: string, ov: DictionaryOverride): Promise<void> {
    this.dictionaryOverrides[key] = { ...ov, updatedAt: new Date().toISOString() };
    await this.saveDictionaryUserData();
    this.vocab.clearSurfaceCache();
    this.refreshChineseViews();
    // The 3-line ruby gloss reads from the cached token's `selected`
    // field, which is captured at tokenize-time. A plain redecorate
    // keeps the old definition until the cache is cleared. Mirror the
    // setCustomWord path (see `forceRetokenizeViews()` below) so the
    // ruby picks up the new first definition in the same paint.
    clearTokenCache();
    this.forceRetokenizeViews();
    this.refreshStatsViews();
  }

  async deleteDictionaryOverride(key: string): Promise<void> {
    delete this.dictionaryOverrides[key];
    await this.saveDictionaryUserData();
    this.vocab.clearSurfaceCache();
    this.refreshChineseViews();
    clearTokenCache();
    this.forceRetokenizeViews();
    this.refreshStatsViews();
  }

  async setCustomWord(surface: string, entry: Omit<DictionaryCustomWord, "createdAt" | "updatedAt">): Promise<void> {
    const now = new Date().toISOString();
    const existing = this.dictionaryCustomWords[surface];
    this.dictionaryCustomWords[surface] = {
      ...entry,
      simplified: surface,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await this.saveDictionaryUserData();
    this.vocab.clearSurfaceCache();
    this.refreshTokenizerCustomWords();
    this.refreshChineseViews();
    this.forceRetokenizeViews();
    this.refreshStatsViews();
  }

  async deleteCustomWord(surface: string): Promise<void> {
    delete this.dictionaryCustomWords[surface];
    await this.saveDictionaryUserData();
    this.vocab.clearSurfaceCache();
    this.refreshTokenizerCustomWords();
    this.refreshChineseViews();
    this.forceRetokenizeViews();
    this.refreshStatsViews();
  }

  /**
   * Sync the tokenizer with the current custom-word list. Each custom
   * word becomes a `mergeAs` override so the lattice/trie treats it as a
   * single token. Clears the token cache so the next decoration build
   * re-tokenizes against the new overrides.
   */
  refreshTokenizerCustomWords(): void {
    const overrides = Object.values(this.dictionaryCustomWords).flatMap((w) => {
      const forms = [w.simplified];
      // A custom word met in the other script has to merge too, or it
      // tokenizes character by character there.
      if (w.traditional && w.traditional !== w.simplified) forms.push(w.traditional);
      return forms.map((surface) => ({ surface, mergeAs: surface }));
    });
    this.tokenizer.setOverrides(overrides);
    this.tokenizer.invalidate();
    clearTokenCache();
  }

  /**
   * Called by the Settings tab after the user flips the vocabulary mirror
   * toggle on (or changes the path). Reads the existing mirror first (so
   * a pre-synced file isn't clobbered by the local — possibly empty —
   * store), merges and writes the result, then re-arms the periodic poll.
   */
  async refreshSyncMirror(): Promise<void> {
    await this.vocab.reloadMirror();
    this.startSyncMirrorPoller();
    this.refreshChineseViews();
    this.refreshStatsViews();
  }

  /**
   * Watch the vault for external changes to the mirror file (remotely-save
   * pulled a newer remote version) and for conflict files written by
   * remotely-save. Our own writes are filtered out via the content hash
   * cached inside VocabularyStore.
   */
  private registerSyncMirrorWatchers(): void {
    const isMirrorPath = (path: string): boolean => {
      const mirror = this.settings.sync?.mirrorPath;
      return !!mirror && path === mirror;
    };
    const isMirrorConflict = (path: string): boolean => {
      const mirror = this.settings.sync?.mirrorPath;
      if (!mirror) return false;
      const slash = mirror.lastIndexOf("/");
      const folder = slash >= 0 ? mirror.slice(0, slash) : "";
      const baseFull = slash >= 0 ? mirror.slice(slash + 1) : mirror;
      const base = baseFull.replace(/\.json$/i, "");
      const fileFolderSlash = path.lastIndexOf("/");
      const fileFolder = fileFolderSlash >= 0 ? path.slice(0, fileFolderSlash) : "";
      const name = fileFolderSlash >= 0 ? path.slice(fileFolderSlash + 1) : path;
      return (
        fileFolder === folder &&
        name.startsWith(base) &&
        /conflict/i.test(name) &&
        name.toLowerCase().endsWith(".json")
      );
    };
    const isSettingsMirrorPath = (path: string): boolean => {
      const p = this.settings.sync?.settingsMirrorPath;
      if (!p || !this.settings.sync?.settingsMirrorEnabled) return false;
      return normalizePath(path) === normalizePath(p);
    };
    this.registerEvent(
      this.app.vault.on("modify", async (file: TAbstractFile) => {
        if (this.settings.sync?.mirrorEnabled && isMirrorPath(file.path)) {
          const changed = await this.vocab.absorbExternalMirrorChange();
          if (changed) {
            this.refreshChineseViews();
            this.refreshStatsViews();
          }
          return;
        }
        if (isSettingsMirrorPath(file.path)) {
          await this.settingsMirror.absorbExternalChange();
          return;
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("create", async (file: TAbstractFile) => {
        if (
          this.settings.sync?.mirrorEnabled &&
          (isMirrorPath(file.path) || isMirrorConflict(file.path))
        ) {
          await this.vocab.reloadMirror();
          this.refreshChineseViews();
          this.refreshStatsViews();
          return;
        }
        if (isSettingsMirrorPath(file.path)) {
          await this.settingsMirror.bootstrap();
          return;
        }
      })
    );
  }

  /**
   * Belt-and-suspenders for the `modify` watcher: the vault event can be
   * missed when remotely-save writes while the window is backgrounded or
   * when sync happens via a path that bypasses Obsidian's vault layer.
   * Periodically re-check the mirror file's hash and merge if it diverged.
   *
   * Adaptive cadence: when at least one Chinese view is open, poll every
   * 3 s for near-instant cross-device updates. When no Chinese view is
   * open, fall back to the user's configured `mirrorPollIntervalMinutes`.
   * The 3 s tick is virtually free thanks to the mtime gate inside
   * absorbExternalMirrorChange — no 2.9 MB read unless the file moved.
   */
  private mirrorPollTimer: number | null = null;
  private mirrorPollMode: "fast" | "slow" = "slow";
  private static FAST_POLL_MS = 3_000;

  private chineseViewIsOpen(): boolean {
    return this.app.workspace.getLeavesOfType(VIEW_TYPE_CHINESE).length > 0;
  }

  private syncPollerMs(): number {
    if (this.chineseViewIsOpen()) return CciPlugin.FAST_POLL_MS;
    const minutes = this.settings.sync?.mirrorPollIntervalMinutes ?? 5;
    if (!minutes || minutes <= 0) return 0;
    return Math.max(30_000, Math.floor(minutes * 60_000));
  }

  startSyncMirrorPoller(): void {
    if (this.mirrorPollTimer != null) {
      window.clearInterval(this.mirrorPollTimer);
      this.mirrorPollTimer = null;
    }
    this.mirrorPollMode = this.chineseViewIsOpen() ? "fast" : "slow";
    const ms = this.syncPollerMs();
    if (!ms) return;
    const handle = window.setInterval(() => {
      void (async () => {
      if (this.settings.sync?.mirrorEnabled) {
        try {
          const changed = await this.vocab.absorbExternalMirrorChange();
          if (changed) {
            this.refreshChineseViews();
            this.refreshStatsViews();
          }
        } catch (e) {
          console.error("CCI sync: mirror poll failed", e);
        }
      }
      // Settings mirror absorb piggybacks on the same tick. The file is
      // tiny; the absorb call is hash-gated so it's nearly free when
      // nothing changed. Catches external writes that Obsidian's modify
      // event misses (remotely-save / Nextcloud writes outside the TFile
      // layer).
      if (this.settings.sync?.settingsMirrorEnabled) {
        try {
          await this.settingsMirror.absorbExternalChange();
        } catch (e) {
          console.error("CCI settings mirror poll failed", e);
        }
      }
      })();
    }, ms);
    this.mirrorPollTimer = handle;
    this.registerInterval(handle);
  }

  private restartSyncPollerIfModeChanged(): void {
    const want: "fast" | "slow" = this.chineseViewIsOpen() ? "fast" : "slow";
    if (want !== this.mirrorPollMode) {
      this.startSyncMirrorPoller(); // sets this.mirrorPollMode internally
    }
  }

  /** One-shot mirror check, used on Chinese view activation so the user
   *  doesn't have to wait for the next poll tick. */
  private async checkMirrorOnce(): Promise<void> {
    if (!this.settings.sync?.mirrorEnabled) return;
    try {
      const changed = await this.vocab.absorbExternalMirrorChange();
      if (changed) {
        this.refreshChineseViews();
        this.refreshStatsViews();
      }
    } catch (e) {
      console.error("CCI sync: mirror check failed", e);
    }
  }

  /** One-shot settings-mirror absorb. Hooked into active-leaf-change and
   *  window focus so the user sees settings synced from another device
   *  the moment they switch back to this one. */
  private async checkSettingsMirrorOnce(): Promise<void> {
    if (!this.settings.sync?.settingsMirrorEnabled) return;
    try {
      await this.settingsMirror.absorbExternalChange();
    } catch (e) {
      console.error("CCI settings mirror check failed", e);
    }
  }

  // Commands -----------------------------------------------------------

  private registerCommands(): void {
    this.addCommand({
      id: "backup-now",
      name: "Back up plugin data now",
      icon: "database-backup",
      callback: () => void this.backupNow(),
    });
    this.addCommand({
      id: "open-current-in-chinese-view",
      name: "Open current note in Chinese learning view",
      icon: PLUGIN_ICON,
      callback: () => this.openCurrentInChineseView(),
    });
    this.addCommand({
      id: "generate-review-story",
      name: "Generate Chinese review story",
      icon: "sparkles",
      callback: () => this.openGenerateStoryModal(),
    });
    this.addCommand({
      id: "show-whats-new",
      name: "Show what's new",
      icon: "gift",
      callback: () => this.showWhatsNew(),
    });
    this.addCommand({
      id: "open-vocab-stats",
      name: "Data management",
      icon: "bar-chart-3",
      callback: () => this.openStatsView(),
    });
    this.addCommand({
      id: "toggle-mark-known",
      name: "Toggle Chinese mark-known mode",
      icon: "check-circle-2",
      callback: () => this.changeModeFromCommand((m) => (m === "mark-known" ? "read" : "mark-known")),
    });
    this.addCommand({
      id: "toggle-mark-unknown",
      name: "Toggle Chinese mark-unknown mode",
      icon: "x-circle",
      callback: () => this.changeModeFromCommand((m) => (m === "mark-unknown" ? "read" : "mark-unknown")),
    });
    this.addCommand({
      id: "clear-marking-mode",
      name: "Clear Chinese marking mode",
      icon: "glasses",
      callback: () => this.changeModeFromCommand(() => "read"),
    });
  }

  /**
   * The mode commands act on the reader in front of the person. Run anywhere else (from the phone's bar, say, over a
   * Markdown note) they used to change a mode nobody could see, and the next note opened in the reader then marked
   * words on the first tap. Now they say what is needed and change nothing.
   */
  private changeModeFromCommand(next: (current: ViewMode) => ViewMode): void {
    if (!this.app.workspace.getActiveViewOfType(ChineseTextFileView)) {
      new Notice("Open a note in the Chinese learning view first.");
      return;
    }
    this.setActiveViewMode(next(this.viewMode));
  }

  // View helpers -------------------------------------------------------

  activeViewMode(): ViewMode {
    return this.viewMode;
  }

  /** Modes where a tap is a tool action, so link-following must be suppressed. */
  isInteractiveMode(): boolean {
    const m = this.viewMode;
    return (
      m === "format" ||
      m === "mark-known" ||
      m === "mark-unknown" ||
      m === "mark-partial" ||
      m === "select-word" ||
      m === "explain"
    );
  }

  appendToCustomWordSelection(surface: string): void {
    this.pendingCustomSurface += surface;
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHINESE)) {
      const v = leaf.view;
      if (v instanceof ChineseTextFileView && typeof v.refreshToolbar === "function") {
        try { v.refreshToolbar(); } catch (e) { console.warn("CCI refreshToolbar failed", e); }
      }
    }
  }

  clearCustomWordSelection(): void {
    this.pendingCustomSurface = "";
  }

  /** First tap in format mode: remember where the span starts (and the tapped
   *  surface, so the banner can confirm which start was registered). */
  beginFormatRange(pos: number, surface?: string): void {
    this.pendingFormatStart = pos;
    this.pendingFormatStartSurface = surface ?? null;
    this.refreshChineseViewToolbars();
  }

  /** Second tap in format mode: wrap [start, end) in the armed formats. */
  applyFormatRange(endPos: number): void {
    const anchor = this.pendingFormatStart;
    this.pendingFormatStart = null;
    this.pendingFormatStartSurface = null;
    if (anchor == null) {
      this.refreshChineseViewToolbars();
      return;
    }
    // Normalize so tapping the end before the start (in document order) still
    // produces a valid non-empty range.
    const start = Math.min(anchor, endPos);
    endPos = Math.max(anchor, endPos);
    const formats = effectiveFormats(this.settings);
    const view = this.app.workspace
      .getLeavesOfType(VIEW_TYPE_CHINESE)
      .map((l) => l.view)
      .find((v): v is ChineseTextFileView => v instanceof ChineseTextFileView);
    if (!view) {
      this.refreshChineseViewToolbars();
      return;
    }
    // Resolve a colored-highlight wrap when an `hl:<slug>` option is armed.
    let hlWrap: HighlightWrap | undefined;
    const colorId = formats.find((f) => f.startsWith("hl:"));
    if (colorId) {
      const palette = resolveHighlightPalette(this.app, this.settings);
      const hc = highlightColorForId(colorId, palette);
      if (hc) hlWrap = highlightWrap(hc, this.app);
    }
    // Empty `formats` is intentional: it strips existing formatting from the span.
    view.applyFormatToRange(start, endPos, formats, hlWrap, this.settings.formatReverseMode);
    this.refreshChineseViewToolbars();
  }

  /** First tap of the lightbulb tool: remember where the selection starts, and which word was tapped. */
  beginPhraseRange(pos: number, surface?: string): void {
    this.pendingPhraseStart = pos;
    this.pendingPhraseStartSurface = surface ?? null;
    this.refreshChineseViewToolbars();
  }

  /**
   * Second tap of the lightbulb tool: turn the two taps into a selection and open the dialog for it (explain or proof read,
   * as chosen in the banner). A selection that is too long or has no Chinese is refused with a reason and the start stays
   * armed, so the end word can simply be tapped again. A single word under Explain goes to the word note instead.
   */
  async finishPhraseRange(endPos: number): Promise<void> {
    const anchor = this.pendingPhraseStart;
    if (anchor == null) return;
    const view = this.app.workspace
      .getLeavesOfType(VIEW_TYPE_CHINESE)
      .map((l) => l.view)
      .find((v): v is ChineseTextFileView => v instanceof ChineseTextFileView);
    const from = Math.min(anchor, endPos);
    const to = Math.max(anchor, endPos);
    const abandon = (): void => {
      this.pendingPhraseStart = null;
      this.pendingPhraseStartSurface = null;
      this.refreshChineseViewToolbars();
    };
    if (!view) return abandon();
    const raw = view.docSlice(from, to);
    if (raw === null) return abandon();
    const { text, hasMarkup } = prepareSelection(raw);
    const cap = this.settings.explain.maxPhraseChars;
    const length = Array.from(text).length;
    if (!Array.from(text).some(isHanChar)) {
      new Notice("Select some Chinese text: tap the first word, then the last word.");
      return;
    }
    if (length > cap) {
      new Notice(`${length} characters selected; the limit is ${cap}. Tap an earlier last word.`);
      return;
    }
    this.pendingPhraseStart = null;
    this.pendingPhraseStartSurface = null;
    this.refreshChineseViewToolbars();
    if (!this.aiConfigured()) {
      this.promptAiSetup("Explain, proof read and simplify");
      return;
    }
    const action = phraseActionOf(this.settings.phraseAction);
    if (action === "explain") {
      const words = (await this.tokenizer.tokenize(text)).filter((t) => t.isWord && t.candidates.length > 0);
      const hanChars = Array.from(text).filter(isHanChar).length;
      if (words.length === 1 && Array.from(words[0].surface).length === hanChars) {
        this.openExplainModal(words[0].surface, extractSentenceAround(view.docText() ?? raw, from).text);
        return;
      }
    }
    new PhraseModal(this.app, this, { text, raw, from, to, view, hasMarkup }, action).open();
  }

  private refreshChineseViewToolbars(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHINESE)) {
      const v = leaf.view;
      if (v instanceof ChineseTextFileView && typeof v.refreshToolbar === "function") {
        try { v.refreshToolbar(); } catch (e) { console.warn("CCI refreshToolbar failed", e); }
      }
    }
  }

  setActiveViewMode(m: ViewMode): void {
    const prev = this.viewMode;
    this.viewMode = m;
    // Whenever we leave OR enter select-word mode, clear the running
    // surface so the next pass starts fresh.
    if (prev !== m && (prev === "select-word" || m === "select-word")) {
      this.pendingCustomSurface = "";
    }
    // Entering or leaving format mode drops any half-finished range.
    if (prev !== m && (prev === "format" || m === "format")) {
      this.pendingFormatStart = null;
      this.pendingFormatStartSurface = null;
    }
    if (prev !== m && (prev === "explain" || m === "explain")) {
      this.pendingPhraseStart = null;
      this.pendingPhraseStartSurface = null;
    }
    const editBoundaryCrossed = (prev === "edit") !== (m === "edit");
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHINESE)) {
      const v = leaf.view;
      if (!(v instanceof ChineseTextFileView)) continue;
      try {
        if (typeof v.refreshToolbar === "function") v.refreshToolbar();
        if (editBoundaryCrossed) {
          if (typeof v.reconfigureEditor === "function") v.reconfigureEditor();
        } else {
          if (typeof v.redecorate === "function") v.redecorate();
        }
      } catch (e) {
        console.warn("CCI view refresh failed", e);
      }
    }
  }

  currentNoteKey(): string {
    const f = this.app.workspace.getActiveFile();
    return f?.path ?? "_no_note";
  }

  async openCurrentInChineseView(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("No active note.");
      return;
    }
    await this.openFileInChineseView(file);
  }

  /**
   * Add an "Open in Chinese learning view" action to every MarkdownView's
   * header so the round trip from Obsidian's Markdown editor back to our
   * annotated view is one tap. WeakSet dedupes — file-open fires on every
   * file switch, but MarkdownView instances are reused per leaf.
   */
  private injectMarkdownHeaderActions(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view as MarkdownView;
      if (this.injectedMarkdownViews.has(view)) continue;
      // iOS Obsidian's MarkdownView doesn't expose `addAction` — guard so
      // an iPad load doesn't crash here. Desktop / Android still get the
      // header button.
      if (typeof (view as unknown as { addAction?: unknown }).addAction !== "function") {
        this.injectedMarkdownViews.add(view);
        continue;
      }
      view.addAction(PLUGIN_ICON, "Open in Chinese learning view", () => {
        if (view.file) void this.openFileInChineseView(view.file);
      });
      this.injectedMarkdownViews.add(view);
    }
  }

  async openFileInChineseView(file: TFile): Promise<WorkspaceLeaf> {
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.setViewState({ type: VIEW_TYPE_CHINESE, state: { file: file.path } });
    return leaf;
  }

  /**
   * Open the global stats view scoped to all vocabulary. The per-note view
   * is reached explicitly via `openStatsForNote(notePath)` (used by the
   * toolbar badge); the command palette / ribbon use this method.
   */
  async openStatsView(): Promise<void> {
    return this.openStatsScoped("");
  }

  async openStatsForNote(notePath: string): Promise<void> {
    const useScope = notePath && notePath !== "_no_note" ? notePath : "";
    return this.openStatsScoped(useScope);
  }

  private async openStatsScoped(useScope: string): Promise<void> {
    // If the call originated from the Settings modal, close it so the
    // user actually sees the stats tab they just asked for.
    const setting = this.app.setting;
    if (setting && typeof setting.close === "function") {
      try { setting.close(); } catch { /* best effort */ }
    }
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_STATS);
    if (existing.length) {
      void this.app.workspace.revealLeaf(existing[0]);
      this.app.workspace.setActiveLeaf(existing[0], { focus: true });
      const view = existing[0].view as StatsView;
      await view.setScope(useScope);
      return;
    }
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: VIEW_TYPE_STATS });
    void this.app.workspace.revealLeaf(leaf);
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    const view = leaf.view as StatsView;
    await view.setScope(useScope);
  }

  refreshStatsViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_STATS)) {
      const v = leaf.view;
      // iOS deferred / restored views may not yet have our class methods
      // attached. instanceof + typeof guard prevents
      // `e.view.render is not a function` from leaking into a Notice.
      if (v instanceof StatsView && typeof v.render === "function") {
        try { v.render(); } catch (e) { console.warn("CCI stats render failed", e); }
      }
    }
  }

  /** Word card: write (and optionally save) a thorough usage note for the word (see ExplainModal). */
  openExplainModal(surface: string, sentence: string | undefined): void {
    if (!this.aiConfigured()) {
      this.promptAiSetup("Explain");
      return;
    }
    new ExplainModal(this.app, this, surface, sentence).open();
  }

  /** Reader menu: a mnemonic for every word of the open note that has none (see BatchMnemonicModal). */
  openBatchMnemonicModal(noteText: string): void {
    if (!this.aiConfigured()) {
      this.promptAiSetup("Mnemonics for this note");
      return;
    }
    new BatchMnemonicModal(this.app, this, noteText).open();
  }

  openGenerateStoryModal(): void {
    if (!this.settings.ai.enabled) {
      new Notice("Enable AI in plugin settings first.");
      return;
    }
    if (!this.aiConfigured()) {
      this.promptAiSetup("Story generation");
      return;
    }
    new GenerateStoryModal(this.app, this).open();
  }

  /** Close the word card, if one is open (a closing reader, the plugin unloading). */
  closeWordPopup(): void {
    this.popup.close();
  }

  openWordPopup(surface: string, target: HTMLElement, ev: Event, sentence?: string): void {
    this.popup.open(surface, target, ev, sentence);
  }

  markWord(surface: string, status: WordStatus): void {
    this.vocab.setStatus(surface, status);
    new Notice(`${surface} → ${status}`);
    this.refreshChineseViews();
    this.refreshStatsViews();
  }

  markWordIgnored(surface: string, reason?: string): void {
    this.vocab.setStatus(surface, "ignored", reason);
    new Notice(`${surface} → ignored`);
    this.refreshChineseViews();
    this.refreshStatsViews();
  }

  /**
   * Re-apply appearance settings (font size, line spacing, per-row scale) to
   * every open Chinese view. Separate from `refreshChineseViews()`, which only
   * redecorates: the CSS custom properties live on the view root and nothing
   * rewrites them on a plain redecorate.
   */
  refreshChineseViewAppearance(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHINESE)) {
      const v = leaf.view;
      if (v instanceof ChineseTextFileView && typeof v.applySettingsToView === "function") {
        try { v.applySettingsToView(); } catch (e) { console.warn("CCI appearance refresh failed", e); }
      }
    }
  }

  refreshChineseViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHINESE)) {
      const v = leaf.view;
      if (!(v instanceof ChineseTextFileView)) continue;
      if (typeof v.redecorate === "function") {
        try { v.redecorate(); } catch (e) { console.warn("CCI redecorate failed", e); }
      }
      if (typeof v.refreshToolbar === "function") {
        try { v.refreshToolbar(); } catch (e) { console.warn("CCI refreshToolbar failed", e); }
      }
    }
  }

  /** Force a full re-tokenization on all Chinese views. Needed after custom-word
   *  changes because the cached token list inside the ViewPlugin is stale. */
  forceRetokenizeViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHINESE)) {
      const v = leaf.view;
      if (v instanceof ChineseTextFileView && typeof v.forceRetokenize === "function") {
        try { v.forceRetokenize(); } catch (e) { console.warn("CCI forceRetokenize failed", e); }
      }
    }
  }

  /**
   * Tokenize a Chinese-bearing text and return how many word-level CJK
   * tokens fall into each color bucket. Cached via tokenizer; cheap to
   * call from the toolbar after every redecorate.
   */
  async computeNoteStats(text: string): Promise<{
    total: number;
    known: number;
    partial: number;
    unknown: number;
    newCount: number;
    topHsk: string;
  }> {
    const tokens = await this.tokenizer.tokenize(text);
    const counts = { total: 0, known: 0, partial: 0, unknown: 0, newCount: 0 };
    const hskCounts = new Map<string, number>();
    const hskKnown = new Map<string, number>();
    for (const tok of tokens) {
      if (!tok.isWord || tok.candidates.length === 0) continue;
      counts.total++;
      const hsk = tok.selected?.hsk?.levels?.[0];
      const rec = this.vocab.bySurface(tok.surface);
      const status = rec?.status ?? "new";
      if (status === "ignored") {
        counts.total--; // don't count ignored
        continue;
      }
      if (hsk) {
        hskCounts.set(hsk, (hskCounts.get(hsk) ?? 0) + 1);
        if (status === "known") hskKnown.set(hsk, (hskKnown.get(hsk) ?? 0) + 1);
      }
      if (status === "new") counts.newCount++;
      else if (status === "known") counts.known++;
      else if (status === "unknown") counts.unknown++;
      else counts.partial++;
    }
    const threshold = this.settings.topHskComfortThreshold ?? 0.67;
    const MIN_SAMPLE = 5;
    let cumTotal = 0;
    let cumKnown = 0;
    let topHsk = "";
    for (const lvl of ["1", "2", "3", "4", "5", "6", "7"]) {
      const atLevel = hskCounts.get(lvl) ?? 0;
      cumTotal += atLevel;
      cumKnown += hskKnown.get(lvl) ?? 0;
      // Only a level the note actually has words at can be its top level. A level with none leaves the running share
      // exactly where the level below left it, so without this check any note that passed the threshold once was
      // labelled "Top HSK 7".
      if (atLevel > 0 && cumTotal >= MIN_SAMPLE && cumKnown / cumTotal >= threshold) {
        topHsk = lvl;
      }
    }
    return { ...counts, topHsk };
  }
}

function localDateString(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseHHMMToDate(hhmm: string, ref: Date): Date {
  const [hh, mm] = (hhmm ?? "08:00").split(":").map((s) => parseInt(s, 10));
  const out = new Date(ref);
  out.setHours(Number.isFinite(hh) ? hh : 8, Number.isFinite(mm) ? mm : 0, 0, 0);
  return out;
}
