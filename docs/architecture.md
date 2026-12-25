# Architecture

## Module overview

- **Entrypoint:** `src/main.ts` — `CciPlugin extends Plugin`. Registers two views (`cci-chinese-view`, `cci-stats-view`) and all commands.
- **Chinese view:** `src/view/ChineseTextFileView.ts` — owns a CodeMirror 6 `EditorView`. Strips YAML frontmatter before feeding text to CM6; prepends it on save.
- **Decorations:** `src/editor/chineseDecorations.ts` — `ViewPlugin` that builds `Decoration.replace` (RubyWidget for 2-line/3-line) or `Decoration.mark` (color-only/popup-only). Uses a shared LRU token cache (`src/tokenizer/tokenCache.ts`).
- **Tokenizer:** `src/tokenizer/TokenizerService.ts` — lattice-based (default) or `Intl.Segmenter`. Caches results in the shared module-level cache.
- **Vocabulary:** `src/vocabulary/` — `WordRecord` store with axes-based color state (`src/vocabulary/axes.ts`). Persisted via Obsidian `loadData`/`saveData`.
- **AI:** `src/ai/` — `StoryGenerator`, `AiProviderService` (OpenAI-compatible/Ollama), and the structured-output services `MnemonicService`, `ExplainService`, `PhraseExplainService`, `ProofreadService`, `SimplifyService`. Each asks for JSON, validates it against facts the plugin already has, and makes one repair attempt (see [Explain](./explain.md), [Mnemonics](./mnemonics.md)). SSE streaming. Not initialized until user enables it in settings.
- **Settings:** `src/settings/defaults.ts` — single `DEFAULT_SETTINGS` object. Schema version tracked in `constants.ts`.
- **Script/region:** `settings.scriptVariant` decides whether the tokenizer trie indexes traditional surfaces as well as simplified (a union, not a swap). Invalidation is centralised in `CciPlugin.applyScriptSideEffects()`, called from `saveSettingsSilently()` — four paths can change the script (settings tab, view toolbar, `importSettings()`, `SettingsMirror`) and the last two replace settings wholesale, so a per-call-site fix would miss them.

## Key files

| Path | Purpose |
|------|---------|
| `src/main.ts` | Plugin lifecycle, command registration, view creation |
| `src/view/ChineseTextFileView.ts` | CM6 editor host, toolbar wiring, `onOpen`/`setViewData` |
| `src/view/ViewToolbar.ts` | Toolbar with display mode selector, marking buttons, overflow menu |
| `src/ai/prompts.ts` | Every built-in prompt and `systemPromptWith()`, which adds the learner's own instructions or replacement (Settings → AI provider → AI prompts) |
| `src/ai/secrets.ts` | API keys: reads the named secret from `app.secretStorage`, falls back to and migrates the pre-0.9.2 localStorage copy (kept for downgrades); settings hold only `ai.keySecrets` names |
| `src/ai/aiActivity.ts`, `src/ui/aiStatus.ts` | What an AI request is doing (`AiProviderService.observe`) and the one honest status line the dialogs show (no progress bar; mobile `requestUrl` buffers, so it only knows "waiting N s") |
| `src/ai/mnemonicFacts.ts` | What the app computes for a mnemonic itself: word shape, tone numbers, the assembled emoji line |
| `src/dictionary/radicals.ts` | `radicalOf()`: a character's Kangxi radical from the generated Unihan table (`radicalMap.generated.ts`, `npm run build:radicals`) |
| `src/ai/explain.ts`, `phrase.ts`, `proofread.ts`, `simplify.ts` | Schemas, validators and the shared `Block` model that the previews and the saved Markdown both render; `simplify.ts` also holds the difficulty measure and ranking that pick the simplest rewrite (the word lookup is `simplifyMeasure.ts`) |
| `src/ui/ExplainModal.ts`, `PhraseModal.ts`, `BatchMnemonicModal.ts` | The Explain, lightbulb (phrase / proof read / simplify) and "Mnemonics for this note" dialogs; `usageMeter.ts` shows the OpenAI cost |
| `src/ui/notice.ts` | `noticeWithActions`: a notice with buttons; plain text plus Obsidian's own notice buttons on a phone, so Obsidian 1.16 draws it natively |
| `src/ui/whatsNew/` | The one-time "What's new" popup: `releaseNotes.ts` (add an entry per release), `figures.ts` (illustrations drawn from the real UI) |
| `src/editor/chineseDecorations.ts` | `RubyWidget` + `buildChineseDecorations` ViewPlugin |
| `src/editor/wordInteractionPlugin.ts` | Click/long-press handler for popup and marking |
| `src/tokenizer/TokenizerService.ts` | Tokenizer orchestration + shared cache |
| `src/vocabulary/axes.ts` | `colorOf()` and `axesFromStatus()` — maps word status to color |
| `src/vocabulary/topicCoverage.ts` | `topicSpokes()` / `resolveRadarTopics()` — frequency-weighted per-topic coverage for the dashboard radar |
| `src/dictionary/topicMap.generated.ts` | GENERATED word → topic / HSK level / frequency table (`npm run build:topics`) |
| `src/dictionary/displayForms.ts` | `displaySurface()` / `displayPinyin()` — script- and region-aware display; never converts between scripts |
| `src/dictionary/scriptDetect.ts` | One-directional Traditional detection for the auto-suggest and the story validator |
| `src/dictionary/taiwanReading.ts` | Parses CC-CEDICT's `Taiwan pr. [...]` gloss into `DictionaryEntry.pinyinTaiwan` |
| `src/settings/types.ts` | All type definitions (`DisplayMode`, `ViewMode`, `CciSettings`, `ScriptVariant`) |
| `src/settings/defaults.ts` | Default settings values |
| `src/constants.ts` | Plugin ID, view type constants, folder defaults |
| `styles.css` | All styling — no CSS-in-JS |
