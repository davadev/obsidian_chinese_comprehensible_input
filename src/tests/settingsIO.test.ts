import { describe, it, expect, beforeEach, vi } from "vitest";
import { filterSettingsForSharing, exportSettings, importSettings } from "../settings/SettingsIO";
import { DEFAULT_SETTINGS } from "../settings/defaults";
import { CciSettings } from "../settings/types";

function cloneDefaults(): CciSettings {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
}

beforeEach(() => {
  (globalThis as any).document = {
    body: {
      style: {
        setProperty: vi.fn(),
        removeProperty: vi.fn(),
      },
    },
  };
});

describe("filterSettingsForSharing", () => {
  it("strips ai.ollama.apiKey + ai.usageLog but keeps ollama base URL + model + endpoint mode", () => {
    const s = cloneDefaults();
    s.ai.ollama.apiKey = "secret-do-not-leak";
    s.ai.ollama.baseUrl = "http://192.168.1.10:11434/v1";
    s.ai.ollama.chatModel = "qwen2.5:14b";
    s.ai.ollama.endpointMode = "ollama";
    s.ai.ollama.temperature = 0.42;
    s.ai.keySecrets.openai = "my-openai-key";
    s.ai.usageLog = [
      { ts: Date.now(), provider: "openai", inputTokens: 100, cachedInputTokens: 0, outputTokens: 50 },
    ];
    const out = filterSettingsForSharing(s) as any;
    expect(out.ai.ollama.apiKey).toBeUndefined();
    expect(out.ai.usageLog).toBeUndefined();
    expect(out.ai.keySecrets).toBeUndefined();
    expect(out.ai.ollama.baseUrl).toBe("http://192.168.1.10:11434/v1");
    expect(out.ai.ollama.chatModel).toBe("qwen2.5:14b");
    expect(out.ai.ollama.endpointMode).toBe("ollama");
    expect(out.ai.ollama.temperature).toBe(0.42);
  });

  it("strips traditionalPromptDismissed, which is a per-device dismissal", () => {
    // Sharing it meant "Don't ask again" on one device silenced the
    // Traditional prompt on every other one, where it may still be wanted.
    const s = cloneDefaults();
    s.traditionalPromptDismissed = true;
    s.trackedBaselineRepaired = true;
    const out = filterSettingsForSharing(s) as any;
    expect(out.traditionalPromptDismissed).toBeUndefined();
    // Bookkeeping about work this device has done, like vaultIndexed. Sharing
    // it would let one device's completed baseline pass suppress another's.
    expect(out.trackedBaselineRepaired).toBeUndefined();
    expect(out.vaultIndexed).toBeUndefined();
    // The two settings that DO describe the vault keep syncing.
    expect(out.scriptVariant).toBe(s.scriptVariant);
    expect(out.pronunciationRegion).toBe(s.pronunciationRegion);
  });

  it("strips all sync-config keys that are device-local", () => {
    const s = cloneDefaults();
    s.sync.mirrorEnabled = true;
    s.sync.mirrorPath = "Chinese Learning/vocabulary.json";
    s.sync.settingsMirrorEnabled = true;
    s.sync.settingsMirrorPath = "Chinese Learning/cci-settings.json";
    const out = filterSettingsForSharing(s) as any;
    expect(out.sync.mirrorEnabled).toBeUndefined();
    expect(out.sync.mirrorPath).toBeUndefined();
    expect(out.sync.settingsMirrorEnabled).toBeUndefined();
    expect(out.sync.settingsMirrorPath).toBeUndefined();
  });

  it("keeps sync.statusPriority and sync.mirrorPollIntervalMinutes", () => {
    const s = cloneDefaults();
    s.sync.statusPriority = ["known", "unknown", "new"] as any;
    s.sync.mirrorPollIntervalMinutes = 7;
    const out = filterSettingsForSharing(s) as any;
    expect(out.sync.statusPriority).toEqual(["known", "unknown", "new"]);
    expect(out.sync.mirrorPollIntervalMinutes).toBe(7);
  });

  it("strips top-level device-local keys: schemaVersion, dictionarySource, hskColorsDerivedFromAccent, vaultIndexed", () => {
    const s = cloneDefaults();
    s.dictionarySource = {
      source: "CC-CEDICT",
      versionLine: "v1",
      downloadedAt: "2026-01-01T00:00:00Z",
      entryCount: 999,
      outputPath: ".cci-dictionary.json",
    };
    s.hskColorsDerivedFromAccent = true;
    s.vaultIndexed = true;
    const out = filterSettingsForSharing(s) as any;
    expect(out.schemaVersion).toBeUndefined();
    expect(out.dictionarySource).toBeUndefined();
    expect(out.hskColorsDerivedFromAccent).toBeUndefined();
    expect(out.vaultIndexed).toBeUndefined();
  });

  it("keeps display preferences (defaultDisplayMode, colorMode, pinyinStyle, customColors)", () => {
    const s = cloneDefaults();
    s.defaultDisplayMode = "three-line";
    s.colorMode = "hsk";
    s.pinyinStyle = "numbers";
    s.customColors.known = "#abcdef";
    const out = filterSettingsForSharing(s) as any;
    expect(out.defaultDisplayMode).toBe("three-line");
    expect(out.colorMode).toBe("hsk");
    expect(out.pinyinStyle).toBe("numbers");
    expect(out.customColors.known).toBe("#abcdef");
  });

  it("returns a fresh object — mutating the result does not change the input", () => {
    const s = cloneDefaults();
    s.ai.ollama.chatModel = "original-model";
    const out = filterSettingsForSharing(s) as any;
    out.ai.ollama.chatModel = "mutated";
    expect(s.ai.ollama.chatModel).toBe("original-model");
  });

  it("survives missing nested ai / sync objects without throwing", () => {
    const partial = { defaultDisplayMode: "none" } as any;
    expect(() => filterSettingsForSharing(partial)).not.toThrow();
  });
});

describe("settings import/export", () => {
  it("exportSettings writes a wrapped filtered payload", async () => {
    const written = new Map<string, string>();
    const plugin = {
      settings: { ...cloneDefaults(), schemaVersion: 999, ai: { ...cloneDefaults().ai, usageLog: [{ ts: 1, provider: "openai", inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 }] } },
      app: {
        vault: {
          adapter: {
            exists: vi.fn(async () => true),
            mkdir: vi.fn(async () => {}),
            write: vi.fn(async (path: string, content: string) => {
              written.set(path, content);
            }),
          },
        },
      },
    } as any;

    await exportSettings(plugin, "Chinese Learning/export.json");
    const payload = JSON.parse(written.get("Chinese Learning/export.json")!);
    expect(payload.kind).toBe("cci-settings-export");
    expect(payload.settings.schemaVersion).toBeUndefined();
    expect(payload.settings.ai.usageLog).toBeUndefined();
    expect(payload.settings.defaultDisplayMode).toBe(plugin.settings.defaultDisplayMode);
  });

  it("importSettings deep-merges safe settings and reports skipped keys", async () => {
    const saveSettings = vi.fn(async () => {});
    const refreshChineseViews = vi.fn();
    const refreshStatsViews = vi.fn();
    const plugin = {
      settings: cloneDefaults(),
      app: {
        vault: {
          adapter: {
            exists: vi.fn(async () => true),
            read: vi.fn(async () => JSON.stringify({
              settings: {
                defaultDisplayMode: "three-line",
                customColors: { known: "#abcdef" },
                ai: {
                  usageLog: [{ ts: 1 }],
                  ollama: { apiKey: "secret", chatModel: "qwen2.5:14b" },
                },
                sync: {
                  mirrorEnabled: true,
                  mirrorPath: "elsewhere.json",
                  mirrorPollIntervalMinutes: 7,
                },
                schemaVersion: 999,
              },
            })),
          },
        },
      },
      saveSettings,
      applyColors: vi.fn(),
      refreshChineseViews,
      refreshStatsViews,
    } as any;

    const result = await importSettings(plugin, "Chinese Learning/import.json");
    expect(plugin.applyColors).toHaveBeenCalled();
    expect(plugin.settings.defaultDisplayMode).toBe("three-line");
    expect(plugin.settings.customColors.known).toBe("#abcdef");
    expect(plugin.settings.ai.ollama.chatModel).toBe("qwen2.5:14b");
    expect(plugin.settings.ai.usageLog).toEqual([]);
    expect(plugin.settings.sync.mirrorEnabled).toBe(false);
    expect(plugin.settings.sync.mirrorPath).toBe(DEFAULT_SETTINGS.sync.mirrorPath);
    expect(plugin.settings.sync.mirrorPollIntervalMinutes).toBe(7);
    expect(result.skipped.sort()).toEqual([
      "ai.ollama.apiKey",
      "ai.usageLog",
      "schemaVersion",
      "sync.mirrorEnabled",
      "sync.mirrorPath",
    ]);
    expect(saveSettings).toHaveBeenCalledTimes(1);
    expect(refreshChineseViews).toHaveBeenCalledTimes(1);
    expect(refreshStatsViews).toHaveBeenCalledTimes(1);
  });
});

/**
 * E-ink mode is a choice made because of ONE device's screen, so it must never
 * travel. Appearance settings such as the reader font do sync; sharing these
 * would force underlines onto the same person's phone because they switched
 * their e-ink reader to it (#112).
 */
describe("E-ink mode is device-local", () => {
  it("is absent from what the settings mirror and exports share", () => {
    const s = cloneDefaults();
    s.einkMode = true;
    s.einkNumberScalePercent = 120;
    const out = filterSettingsForSharing(s) as any;
    expect(out.einkMode).toBeUndefined();
    expect(out.einkNumberScalePercent).toBeUndefined();
  });

  it("does not change the shared-settings fingerprint, so it neither marks settings as touched nor schedules a mirror write", () => {
    // main.ts saveSettings() compares exactly this fingerprint to decide whether
    // a change is shareable. A device-local change must compare equal.
    const off = cloneDefaults();
    const on = cloneDefaults();
    on.einkMode = true;
    on.einkNumberScalePercent = 130;
    expect(JSON.stringify(filterSettingsForSharing(on))).toBe(JSON.stringify(filterSettingsForSharing(off)));
  });

  it("still shares the settings E-ink mode sits beside", () => {
    // Guards the opposite mistake: filtering too much.
    const s = cloneDefaults();
    s.einkMode = true;
    s.colorMode = "hsk";
    s.readerFontPx = 31;
    const out = filterSettingsForSharing(s) as any;
    expect(out.colorMode).toBe("hsk");
    expect(out.readerFontPx).toBe(31);
  });
});
