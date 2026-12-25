const { Plugin, PluginSettingTab, Setting, Notice, Modal, Platform, normalizePath } = require("obsidian");

const PROTECTED_IDS = new Set(["obsidian-livesync", "installer-and-backup"]);
const SKIP_NAMES = new Set([".git", "node_modules", ".DS_Store", "Thumbs.db"]);
const CORE_CONFIG_FILES = [
  "app.json",
  "appearance.json",
  "community-plugins.json",
  "core-plugins.json",
  "hotkeys.json"
];

const INSTALLER_BACKUP_DEFAULTS = {
  vaultZipPath: "plugin-bundle.zip",
  backupFolder: "vault-plugin-backups",
  maxBackupsToKeep: 5,
  includeSettings: true,
  includeCoreConfigInBackup: true,
  includeThemesAndSnippetsInBackup: true,
  autoEnable: true,
  overwriteSettings: true
};

// --- Pure-JS ZIP Engine (Stored + Deflate-Raw via Web Streams API) ---

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(u8) {
  const stream = new Blob([u8]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function inflateRaw(u8) {
  const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function buildZip(entries) {
  const te = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = te.encode(entry.name);
    const raw = entry.data;
    const crc = crc32(raw);

    let comp = raw;
    let method = 0;
    if (typeof CompressionStream !== "undefined" && raw.length > 0) {
      try {
        const deflated = await deflateRaw(raw);
        if (deflated.length < raw.length) {
          comp = deflated;
          method = 8;
        }
      } catch (_) {
        // Fallback to stored
      }
    }

    const lh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(6, 0x0800, true);
    ldv.setUint16(8, method, true);
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, comp.length, true);
    ldv.setUint32(22, raw.length, true);
    ldv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    localParts.push(lh, comp);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(ch.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, method, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, comp.length, true);
    cdv.setUint32(24, raw.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centralParts.push(ch);

    offset += lh.length + comp.length;
  }

  let cdSize = 0;
  for (const p of centralParts) cdSize += p.length;

  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, cdSize, true);
  edv.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + 22);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.length; }
  for (const p of centralParts) { out.set(p, pos); pos += p.length; }
  out.set(eocd, pos);
  return out;
}

async function readZip(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const td = new TextDecoder("utf-8");

  let eocd = -1;
  const minOff = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOff; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a valid ZIP archive.");

  const totalEntries = dv.getUint16(eocd + 10, true);
  let pos = dv.getUint32(eocd + 16, true);
  const files = [];

  for (let i = 0; i < totalEntries; i++) {
    if (dv.getUint32(pos, true) !== 0x02014b50) throw new Error("Corrupt ZIP central directory.");

    const method = dv.getUint16(pos + 10, true);
    const compSize = dv.getUint32(pos + 20, true);
    const uncompSize = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const localOff = dv.getUint32(pos + 42, true);

    const rawName = td.decode(bytes.subarray(pos + 46, pos + 46 + nameLen)).replace(/\\/g, "/");
    pos += 46 + nameLen + extraLen + commentLen;

    if (!rawName || rawName.endsWith("/")) continue;
    if (rawName.startsWith("/") || rawName.includes("..") || /^[a-zA-Z]:/.test(rawName)) continue;

    if (dv.getUint32(localOff, true) !== 0x04034b50) throw new Error("Corrupt ZIP local header.");
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const slice = bytes.subarray(dataStart, dataStart + compSize);

    let data;
    if (uncompSize === 0 && compSize === 0) {
      data = new Uint8Array(0);
    } else if (method === 0) {
      data = new Uint8Array(slice);
    } else if (method === 8) {
      data = await inflateRaw(slice);
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for ${rawName}`);
    }

    files.push({ name: rawName, data });
  }

  return files;
}

// --- Helpers ---

function makeTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function triggerBrowserDownload(u8, filename) {
  const blob = new Blob([u8], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function ensureDir(adapter, dirPath) {
  const parts = normalizePath(dirPath).split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!(await adapter.exists(cur))) {
      await adapter.mkdir(cur);
    }
  }
}

async function collectFilesRecursive(adapter, baseDir) {
  const out = [];
  async function walk(dir) {
    const listed = await adapter.list(dir);
    for (const file of listed.files) {
      const base = file.split("/").pop();
      if (SKIP_NAMES.has(base)) continue;
      out.push(file);
    }
    for (const folder of listed.folders) {
      const base = folder.split("/").pop();
      if (SKIP_NAMES.has(base)) continue;
      await walk(folder);
    }
  }
  await walk(baseDir);
  return out;
}

function parseBundleEntries(entries) {
  const td = new TextDecoder("utf-8");
  const plugins = new Map();
  const configFiles = [];

  for (const entry of entries) {
    let p = entry.name.replace(/^\.\//, "");
    if (p.startsWith("__MACOSX/")) continue;

    // Backup config entries stored under config/...
    if (p.startsWith("config/")) {
      const rel = p.slice("config/".length);
      if (rel && !rel.startsWith("plugins/")) {
        configFiles.push({ relPath: rel, data: entry.data });
      }
      continue;
    }

    p = p.replace(/^[^/]*\.obsidian\/plugins\//i, "");
    p = p.replace(/^\.obsidian\/plugins\//i, "");
    p = p.replace(/^plugins\//i, "");

    const parts = p.split("/").filter(Boolean);
    if (parts.length < 2) continue;

    const pluginId = parts[0];
    if (pluginId === "__MACOSX" || PROTECTED_IDS.has(pluginId)) continue;

    const relPath = parts.slice(1).join("/");
    if (!plugins.has(pluginId)) {
      plugins.set(pluginId, { id: pluginId, manifest: null, files: [] });
    }
    const item = plugins.get(pluginId);
    item.files.push({ relPath, data: entry.data });

    if (relPath === "manifest.json") {
      try {
        item.manifest = JSON.parse(td.decode(entry.data));
      } catch (_) {
        item.manifest = null;
      }
    }
  }

  for (const [id, info] of plugins.entries()) {
    if (!info.manifest) plugins.delete(id);
  }

  return {
    plugins: Array.from(plugins.values()).sort((a, b) => a.id.localeCompare(b.id)),
    configFiles
  };
}

// --- Export Modal ---

class ExportBundleModal extends Modal {
  constructor(app, plugin, installedPlugins) {
    super(app);
    this.plugin = plugin;
    this.installedPlugins = installedPlugins;
    this.selected = new Set(installedPlugins.map((p) => p.id));
    this.includeSettings = plugin.settings.includeSettings;
    this.zipPath = plugin.settings.vaultZipPath;
  }

  onOpen() {
    this.titleEl.setText("Export bundle to ZIP");
    const { contentEl } = this;
    contentEl.empty();

    new Setting(contentEl)
      .setName("Include settings (data.json)")
      .setDesc("Pack each extension's configuration alongside its code.")
      .addToggle((t) => t.setValue(this.includeSettings).onChange((v) => { this.includeSettings = v; }));

    new Setting(contentEl)
      .setName("Vault ZIP output path")
      .setDesc("Relative path inside your vault.")
      .addText((t) => t.setValue(this.zipPath).onChange((v) => { this.zipPath = v.trim() || "plugin-bundle.zip"; }));

    const quickRow = contentEl.createDiv({ cls: "iab-quick-row" });
    const btnAll = quickRow.createEl("button", { text: "Select all" });
    const btnMobile = quickRow.createEl("button", { text: "Mobile-safe only" });
    const btnNone = quickRow.createEl("button", { text: "Select none" });

    const listEl = contentEl.createDiv({ cls: "iab-plugin-list" });
    const checkboxes = new Map();

    for (const p of this.installedPlugins) {
      const row = listEl.createDiv({ cls: "iab-plugin-row" });
      const cb = row.createEl("input", { type: "checkbox" });
      cb.checked = this.selected.has(p.id);
      cb.addEventListener("change", () => {
        if (cb.checked) this.selected.add(p.id);
        else this.selected.delete(p.id);
      });
      checkboxes.set(p.id, { cb, isDesktopOnly: !!p.manifest.isDesktopOnly });

      row.createSpan({ text: `${p.manifest.name || p.id} (${p.id})` });
      if (p.manifest.isDesktopOnly) {
        row.createSpan({ text: "Desktop only", cls: "iab-badge-desktop" });
      }
    }

    btnAll.addEventListener("click", () => {
      for (const [id, item] of checkboxes) { item.cb.checked = true; this.selected.add(id); }
    });
    btnMobile.addEventListener("click", () => {
      for (const [id, item] of checkboxes) {
        const keep = !item.isDesktopOnly;
        item.cb.checked = keep;
        if (keep) this.selected.add(id); else this.selected.delete(id);
      }
    });
    btnNone.addEventListener("click", () => {
      for (const [id, item] of checkboxes) { item.cb.checked = false; this.selected.delete(id); }
    });

    const actions = contentEl.createDiv({ cls: "iab-actions" });
    const btnDownload = actions.createEl("button", { text: "Download ZIP file" });
    const btnVault = actions.createEl("button", { text: "Save ZIP to vault", cls: "mod-cta" });

    btnVault.addEventListener("click", async () => { await this.runExport("vault"); });
    btnDownload.addEventListener("click", async () => { await this.runExport("download"); });
  }

  async runExport(mode) {
    if (this.selected.size === 0) {
      new Notice("Select at least one item to export.");
      return;
    }
    try {
      new Notice(`Packing ${this.selected.size} items...`);
      const zipBytes = await this.plugin.packBundle(Array.from(this.selected), {
        includeSettings: this.includeSettings,
        includeCoreConfig: false,
        includeThemesAndSnippets: false
      });
      const sizeMB = (zipBytes.length / (1024 * 1024)).toFixed(2);

      if (mode === "vault") {
        const outPath = normalizePath(this.zipPath);
        const parent = outPath.includes("/") ? outPath.slice(0, outPath.lastIndexOf("/")) : "";
        if (parent) await ensureDir(this.app.vault.adapter, parent);
        await this.app.vault.adapter.writeBinary(
          outPath,
          zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength)
        );
        new Notice(`Saved ${outPath} (${sizeMB} MB, ${this.selected.size} items).`);
      } else {
        const filename = this.zipPath.split("/").pop() || "plugin-bundle.zip";
        triggerBrowserDownload(zipBytes, filename);
        new Notice(`Downloaded ${filename} (${sizeMB} MB, ${this.selected.size} items).`);
      }
      this.close();
    } catch (err) {
      console.error("Bundle export failed:", err);
      new Notice(`Export failed: ${err.message}`);
    }
  }
}

// --- Import / Restore Modal ---

class ImportBundleModal extends Modal {
  constructor(app, plugin, parsedBundle, sourceLabel) {
    super(app);
    this.plugin = plugin;
    this.bundlePlugins = parsedBundle.plugins;
    this.configFiles = parsedBundle.configFiles;
    this.sourceLabel = sourceLabel;
    this.overwriteSettings = plugin.settings.overwriteSettings;
    this.autoEnable = plugin.settings.autoEnable;
    this.restoreConfigFiles = false;
    this.selected = new Set(
      this.bundlePlugins
        .filter((p) => !(Platform.isMobile && p.manifest.isDesktopOnly))
        .map((p) => p.id)
    );
  }

  onOpen() {
    this.titleEl.setText("Install or restore from ZIP");
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("p", {
      cls: "iab-note",
      text: `Source: ${this.sourceLabel} (${this.bundlePlugins.length} items, ${this.configFiles.length} config/theme files)`
    });

    new Setting(contentEl)
      .setName("Overwrite existing settings (data.json)")
      .addToggle((t) => t.setValue(this.overwriteSettings).onChange((v) => { this.overwriteSettings = v; }));

    new Setting(contentEl)
      .setName("Auto-enable installed items")
      .addToggle((t) => t.setValue(this.autoEnable).onChange((v) => { this.autoEnable = v; }));

    if (this.configFiles.length > 0) {
      new Setting(contentEl)
        .setName(`Restore vault config, themes, and snippets (${this.configFiles.length} files)`)
        .setDesc("Restores appearance, hotkeys, themes, and CSS snippets from this backup.")
        .addToggle((t) => t.setValue(this.restoreConfigFiles).onChange((v) => { this.restoreConfigFiles = v; }));
    }

    const quickRow = contentEl.createDiv({ cls: "iab-quick-row" });
    const btnAll = quickRow.createEl("button", { text: "Select all" });
    const btnMobile = quickRow.createEl("button", { text: "Mobile-safe only" });
    const btnNone = quickRow.createEl("button", { text: "Select none" });

    const listEl = contentEl.createDiv({ cls: "iab-plugin-list" });
    const checkboxes = new Map();

    for (const p of this.bundlePlugins) {
      const row = listEl.createDiv({ cls: "iab-plugin-row" });
      const cb = row.createEl("input", { type: "checkbox" });
      cb.checked = this.selected.has(p.id);
      cb.addEventListener("change", () => {
        if (cb.checked) this.selected.add(p.id);
        else this.selected.delete(p.id);
      });
      checkboxes.set(p.id, { cb, isDesktopOnly: !!p.manifest.isDesktopOnly });

      const hasData = p.files.some((f) => f.relPath === "data.json");
      const label = `${p.manifest.name || p.id} v${p.manifest.version || "?"}${hasData ? " + settings" : ""}`;
      row.createSpan({ text: label });
      if (p.manifest.isDesktopOnly) {
        row.createSpan({ text: "Desktop only", cls: "iab-badge-desktop" });
      }
    }

    btnAll.addEventListener("click", () => {
      for (const [id, item] of checkboxes) { item.cb.checked = true; this.selected.add(id); }
    });
    btnMobile.addEventListener("click", () => {
      for (const [id, item] of checkboxes) {
        const keep = !item.isDesktopOnly;
        item.cb.checked = keep;
        if (keep) this.selected.add(id); else this.selected.delete(id);
      }
    });
    btnNone.addEventListener("click", () => {
      for (const [id, item] of checkboxes) { item.cb.checked = false; this.selected.delete(id); }
    });

    const actions = contentEl.createDiv({ cls: "iab-actions" });
    const btnInstall = actions.createEl("button", { text: "Install selected", cls: "mod-cta" });
    btnInstall.addEventListener("click", async () => {
      const chosen = this.bundlePlugins.filter((p) => this.selected.has(p.id));
      if (chosen.length === 0 && !this.restoreConfigFiles) {
        new Notice("Select at least one item or enable config restore.");
        return;
      }
      btnInstall.disabled = true;
      btnInstall.setText("Installing...");
      try {
        const result = await this.plugin.installBundle(
          chosen,
          this.restoreConfigFiles ? this.configFiles : [],
          this.overwriteSettings,
          this.autoEnable
        );
        new Notice(
          `Installed ${result.installed} items (${result.enabled} enabled, ${result.configRestored} config files restored). Restart Obsidian if needed.`,
          8000
        );
        this.close();
      } catch (err) {
        console.error("Bundle install failed:", err);
        new Notice(`Install failed: ${err.message}`);
        btnInstall.disabled = false;
        btnInstall.setText("Install selected");
      }
    });
  }
}

// --- Settings Tab ---

class InstallerBackupSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("Backup").setHeading();

    new Setting(containerEl)
      .setName("Backup folder")
      .setDesc("Vault folder where timestamped backup ZIP files are stored.")
      .addText((t) =>
        t.setValue(this.plugin.settings.backupFolder).onChange(async (v) => {
          this.plugin.settings.backupFolder = v.trim() || "vault-plugin-backups";
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Maximum backups to keep")
      .setDesc("Older backup ZIP files in the backup folder are moved to trash automatically (0 keeps all).")
      .addText((t) =>
        t.setValue(String(this.plugin.settings.maxBackupsToKeep)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (!Number.isNaN(n) && n >= 0) {
            this.plugin.settings.maxBackupsToKeep = n;
            await this.plugin.saveSettings();
          }
        })
      );

    new Setting(containerEl)
      .setName("Include core vault settings in backup")
      .setDesc("Include app.json, appearance.json, hotkeys.json, and enabled lists.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.includeCoreConfigInBackup).onChange(async (v) => {
          this.plugin.settings.includeCoreConfigInBackup = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Include themes and CSS snippets in backup")
      .setDesc("Include your installed themes and custom CSS snippets.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.includeThemesAndSnippetsInBackup).onChange(async (v) => {
          this.plugin.settings.includeThemesAndSnippetsInBackup = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Create backup now")
      .setDesc("Save a timestamped backup ZIP of all installed extensions and settings.")
      .addButton((b) =>
        b.setButtonText("Save to vault").setCta().onClick(() => this.plugin.createFullBackup("vault"))
      )
      .addButton((b) =>
        b.setButtonText("Download ZIP").onClick(() => this.plugin.createFullBackup("download"))
      );

    new Setting(containerEl)
      .setName("Restore from latest backup")
      .setDesc("Open the newest backup ZIP in your backup folder and choose what to restore.")
      .addButton((b) =>
        b.setButtonText("Restore latest").onClick(() => this.plugin.restoreLatestBackup())
      );

    new Setting(containerEl).setName("Transfer and install").setHeading();

    new Setting(containerEl)
      .setName("Default transfer ZIP path")
      .setDesc("Vault path used for quick export and import across devices.")
      .addText((t) =>
        t.setValue(this.plugin.settings.vaultZipPath).onChange(async (v) => {
          this.plugin.settings.vaultZipPath = v.trim() || "plugin-bundle.zip";
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Export selective ZIP")
      .setDesc("Choose specific extensions and data.json settings to bundle.")
      .addButton((b) =>
        b.setButtonText("Export ZIP").onClick(() => this.plugin.openExportModal())
      );

    new Setting(containerEl)
      .setName("Install from ZIP")
      .setDesc("Install from your vault ZIP or pick any .zip file on this device.")
      .addButton((b) =>
        b.setButtonText("Import from vault").onClick(() => this.plugin.importFromVaultZip())
      )
      .addButton((b) =>
        b.setButtonText("Pick ZIP file").onClick(() => this.plugin.importFromDevicePicker())
      );
  }
}

// --- Main Plugin ---

class InstallerAndBackup extends Plugin {
  async onload() {
    this.settings = Object.assign({}, INSTALLER_BACKUP_DEFAULTS, await this.loadData());
    this.addSettingTab(new InstallerBackupSettingTab(this.app, this));

    this.addCommand({
      id: "create-vault-backup",
      name: "Create full backup ZIP in vault",
      callback: () => this.createFullBackup("vault")
    });

    this.addCommand({
      id: "download-backup",
      name: "Download full backup ZIP",
      callback: () => this.createFullBackup("download")
    });

    this.addCommand({
      id: "restore-latest-backup",
      name: "Restore from latest vault backup",
      callback: () => this.restoreLatestBackup()
    });

    this.addCommand({
      id: "export-selective-zip",
      name: "Export selected items to ZIP",
      callback: () => this.openExportModal()
    });

    this.addCommand({
      id: "import-vault-zip",
      name: "Install from vault ZIP",
      callback: () => this.importFromVaultZip()
    });

    this.addCommand({
      id: "import-device-zip",
      name: "Install from device ZIP file",
      callback: () => this.importFromDevicePicker()
    });
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async listInstalledPlugins() {
    const adapter = this.app.vault.adapter;
    const pluginsRoot = normalizePath(`${this.app.vault.configDir}/plugins`);
    if (!(await adapter.exists(pluginsRoot))) return [];

    const { folders } = await adapter.list(pluginsRoot);
    const list = [];
    for (const folder of folders) {
      const id = folder.split("/").pop();
      if (PROTECTED_IDS.has(id)) continue;
      const manifestPath = normalizePath(`${folder}/manifest.json`);
      if (!(await adapter.exists(manifestPath))) continue;
      try {
        const manifest = JSON.parse(await adapter.read(manifestPath));
        list.push({ id, folder, manifest });
      } catch (_) {}
    }
    return list.sort((a, b) => a.id.localeCompare(b.id));
  }

  async openExportModal() {
    const installed = await this.listInstalledPlugins();
    if (installed.length === 0) {
      new Notice("No exportable items found.");
      return;
    }
    new ExportBundleModal(this.app, this, installed).open();
  }

  async packBundle(pluginIds, options) {
    const adapter = this.app.vault.adapter;
    const configDir = this.app.vault.configDir;
    const pluginsRoot = normalizePath(`${configDir}/plugins`);
    const entries = [];

    for (const id of pluginIds) {
      if (PROTECTED_IDS.has(id)) continue;
      const pluginDir = normalizePath(`${pluginsRoot}/${id}`);
      if (!(await adapter.exists(pluginDir))) continue;
      const files = await collectFilesRecursive(adapter, pluginDir);
      for (const fullPath of files) {
        const rel = fullPath.slice(pluginDir.length + 1);
        if (!options.includeSettings && rel === "data.json") continue;
        const ab = await adapter.readBinary(fullPath);
        entries.push({ name: `plugins/${id}/${rel}`, data: new Uint8Array(ab) });
      }
    }

    if (options.includeCoreConfig) {
      for (const cfg of CORE_CONFIG_FILES) {
        const cfgPath = normalizePath(`${configDir}/${cfg}`);
        if (await adapter.exists(cfgPath)) {
          const ab = await adapter.readBinary(cfgPath);
          entries.push({ name: `config/${cfg}`, data: new Uint8Array(ab) });
        }
      }
    }

    if (options.includeThemesAndSnippets) {
      for (const sub of ["snippets", "themes"]) {
        const subDir = normalizePath(`${configDir}/${sub}`);
        if (!(await adapter.exists(subDir))) continue;
        const files = await collectFilesRecursive(adapter, subDir);
        for (const fullPath of files) {
          const rel = fullPath.slice(subDir.length + 1);
          const ab = await adapter.readBinary(fullPath);
          entries.push({ name: `config/${sub}/${rel}`, data: new Uint8Array(ab) });
        }
      }
    }

    return await buildZip(entries);
  }

  async createFullBackup(mode) {
    try {
      const installed = await this.listInstalledPlugins();
      const ids = installed.map((p) => p.id);
      new Notice(`Creating backup (${ids.length} items)...`);

      const zipBytes = await this.packBundle(ids, {
        includeSettings: true,
        includeCoreConfig: this.settings.includeCoreConfigInBackup,
        includeThemesAndSnippets: this.settings.includeThemesAndSnippetsInBackup
      });

      const filename = `backup-${makeTimestamp()}.zip`;
      const sizeMB = (zipBytes.length / (1024 * 1024)).toFixed(2);

      if (mode === "vault") {
        const folder = normalizePath(this.settings.backupFolder || "vault-plugin-backups");
        await ensureDir(this.app.vault.adapter, folder);
        const outPath = normalizePath(`${folder}/${filename}`);
        await this.app.vault.adapter.writeBinary(
          outPath,
          zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength)
        );
        await this.pruneOldBackups(folder);
        new Notice(`Backup saved to ${outPath} (${sizeMB} MB).`);
      } else {
        triggerBrowserDownload(zipBytes, filename);
        new Notice(`Backup downloaded: ${filename} (${sizeMB} MB).`);
      }
    } catch (err) {
      console.error("Backup failed:", err);
      new Notice(`Backup failed: ${err.message}`);
    }
  }

  async pruneOldBackups(folder) {
    const keep = this.settings.maxBackupsToKeep;
    if (!keep || keep <= 0) return;

    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(folder))) return;
    const { files } = await adapter.list(folder);
    const backups = files
      .filter((f) => /\/backup-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.zip$/.test(f) || /^backup-.*\.zip$/.test(f))
      .sort()
      .reverse();

    const toRemove = backups.slice(keep);
    for (const oldPath of toRemove) {
      const abstractFile = this.app.vault.getAbstractFileByPath(oldPath);
      if (abstractFile) {
        await this.app.fileManager.trashFile(abstractFile);
      }
    }
  }

  async restoreLatestBackup() {
    const folder = normalizePath(this.settings.backupFolder || "vault-plugin-backups");
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(folder))) {
      new Notice(`Backup folder not found: ${folder}`);
      return;
    }
    const { files } = await adapter.list(folder);
    const backups = files.filter((f) => f.toLowerCase().endsWith(".zip")).sort().reverse();
    if (backups.length === 0) {
      new Notice(`No backup ZIP files found in ${folder}`);
      return;
    }
    const latest = backups[0];
    try {
      const ab = await adapter.readBinary(latest);
      await this.openImportFromBuffer(ab, latest);
    } catch (err) {
      console.error("Restore failed:", err);
      new Notice(`Could not read backup: ${err.message}`);
    }
  }

  async importFromVaultZip() {
    const zipPath = normalizePath(this.settings.vaultZipPath);
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(zipPath))) {
      new Notice(`ZIP not found in vault: ${zipPath}`);
      return;
    }
    try {
      const ab = await adapter.readBinary(zipPath);
      await this.openImportFromBuffer(ab, zipPath);
    } catch (err) {
      console.error("Failed to read vault ZIP:", err);
      new Notice(`Could not read ZIP: ${err.message}`);
    }
  }

  importFromDevicePicker() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,application/zip";
    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      try {
        const ab = await file.arrayBuffer();
        await this.openImportFromBuffer(ab, file.name);
      } catch (err) {
        console.error("Failed to read device ZIP:", err);
        new Notice(`Could not read ZIP: ${err.message}`);
      }
    });
    input.click();
  }

  async openImportFromBuffer(arrayBuffer, label) {
    const entries = await readZip(arrayBuffer);
    const parsed = parseBundleEntries(entries);
    if (parsed.plugins.length === 0 && parsed.configFiles.length === 0) {
      new Notice("No valid manifests or backup config files found inside this ZIP.");
      return;
    }
    new ImportBundleModal(this.app, this, parsed, label).open();
  }

  async installBundle(chosenPlugins, configFiles, overwriteSettings, autoEnable) {
    const adapter = this.app.vault.adapter;
    const configDir = this.app.vault.configDir;
    const pluginsRoot = normalizePath(`${configDir}/plugins`);
    const pm = this.app.plugins;
    let installed = 0;
    let enabled = 0;
    let configRestored = 0;

    for (const p of chosenPlugins) {
      if (PROTECTED_IDS.has(p.id)) continue;

      if (pm && pm.enabledPlugins && pm.enabledPlugins.has(p.id)) {
        try { await pm.disablePlugin(p.id); } catch (_) {}
      }

      const targetBase = normalizePath(`${pluginsRoot}/${p.id}`);
      await ensureDir(adapter, targetBase);

      for (const file of p.files) {
        if (!overwriteSettings && file.relPath === "data.json") {
          const existing = normalizePath(`${targetBase}/data.json`);
          if (await adapter.exists(existing)) continue;
        }
        const outPath = normalizePath(`${targetBase}/${file.relPath}`);
        const parent = outPath.slice(0, outPath.lastIndexOf("/"));
        if (parent) await ensureDir(adapter, parent);
        await adapter.writeBinary(
          outPath,
          file.data.buffer.slice(file.data.byteOffset, file.data.byteOffset + file.data.byteLength)
        );
      }
      installed++;
    }

    for (const cfg of configFiles) {
      const outPath = normalizePath(`${configDir}/${cfg.relPath}`);
      const parent = outPath.slice(0, outPath.lastIndexOf("/"));
      if (parent) await ensureDir(adapter, parent);
      await adapter.writeBinary(
        outPath,
        cfg.data.buffer.slice(cfg.data.byteOffset, cfg.data.byteOffset + cfg.data.byteLength)
      );
      configRestored++;
    }

    if (pm && typeof pm.loadManifests === "function") {
      await pm.loadManifests();
    }

    if (autoEnable && pm && typeof pm.enablePluginAndSave === "function") {
      for (const p of chosenPlugins) {
        try {
          await pm.enablePluginAndSave(p.id);
          enabled++;
        } catch (err) {
          console.warn(`Could not auto-enable ${p.id}:`, err);
        }
      }
    }

    return { installed, enabled, configRestored };
  }
}

module.exports = InstallerAndBackup;
