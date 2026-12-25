const { Plugin, PluginSettingTab, Setting, Notice, Modal, Platform, normalizePath } = require("obsidian");

const PROTECTED_IDS = new Set(["obsidian-livesync", "plugin-zip-bundle"]);
const SKIP_NAMES = new Set([".git", "node_modules", ".DS_Store", "Thumbs.db"]);

const DEFAULT_SETTINGS = {
  vaultZipPath: "plugin-bundle.zip",
  includeSettings: true,
  autoEnable: true,
  overwriteSettings: true
};

// --- Minimal Pure-JS ZIP Engine (Stored + Deflate-Raw via Web Streams) ---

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
        // Fallback to stored (uncompressed)
      }
    }

    const lh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(6, 0x0800, true); // UTF-8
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

  const totalSize = offset + cdSize + 22;
  const out = new Uint8Array(totalSize);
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

// --- Vault Adapter Helpers ---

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

function groupZipByPlugin(entries) {
  const td = new TextDecoder("utf-8");
  const plugins = new Map();

  for (const entry of entries) {
    let p = entry.name.replace(/^\.\//, "");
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

  // Only keep folders that contain a valid manifest.json
  for (const [id, info] of plugins.entries()) {
    if (!info.manifest) plugins.delete(id);
  }
  return Array.from(plugins.values()).sort((a, b) => a.id.localeCompare(b.id));
}

// --- Export Modal ---

class ExportPluginsModal extends Modal {
  constructor(app, plugin, installedPlugins) {
    super(app);
    this.plugin = plugin;
    this.installedPlugins = installedPlugins;
    this.selected = new Set(installedPlugins.map((p) => p.id));
    this.includeSettings = plugin.settings.includeSettings;
    this.zipPath = plugin.settings.vaultZipPath;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Export Plugins to ZIP" });

    new Setting(contentEl)
      .setName("Include plugin settings (data.json)")
      .setDesc("Packs each plugin's configuration alongside its code.")
      .addToggle((t) => t.setValue(this.includeSettings).onChange((v) => { this.includeSettings = v; }));

    new Setting(contentEl)
      .setName("Vault ZIP output path")
      .setDesc("Relative path inside your vault (synced to other devices via LiveSync).")
      .addText((t) => t.setValue(this.zipPath).onChange((v) => { this.zipPath = v.trim() || "plugin-bundle.zip"; }));

    const quickRow = contentEl.createDiv({ attr: { style: "display:flex; gap:8px; margin:8px 0 12px;" } });
    const btnAll = quickRow.createEl("button", { text: "Select All" });
    const btnMobile = quickRow.createEl("button", { text: "Mobile-Safe Only" });
    const btnNone = quickRow.createEl("button", { text: "Select None" });

    const listEl = contentEl.createDiv({
      attr: { style: "max-height:300px; overflow-y:auto; border:1px solid var(--background-modifier-border); border-radius:6px; padding:8px; margin-bottom:14px;" }
    });

    const checkboxes = new Map();
    for (const p of this.installedPlugins) {
      const row = listEl.createDiv({ attr: { style: "display:flex; align-items:center; gap:8px; padding:4px 0;" } });
      const cb = row.createEl("input", { type: "checkbox" });
      cb.checked = this.selected.has(p.id);
      cb.addEventListener("change", () => {
        if (cb.checked) this.selected.add(p.id);
        else this.selected.delete(p.id);
      });
      checkboxes.set(p.id, { cb, isDesktopOnly: !!p.manifest.isDesktopOnly });

      const label = `${p.manifest.name || p.id} (${p.id})`;
      row.createSpan({ text: label });
      if (p.manifest.isDesktopOnly) {
        row.createSpan({
          text: "Desktop Only",
          attr: { style: "font-size:11px; padding:1px 6px; border-radius:4px; background:var(--background-modifier-error); color:var(--text-on-accent);" }
        });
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

    const actions = contentEl.createDiv({ attr: { style: "display:flex; gap:8px; justify-content:flex-end; flex-wrap:wrap;" } });
    const btnDownload = actions.createEl("button", { text: "Download ZIP File" });
    const btnVault = actions.createEl("button", { text: "Save ZIP to Vault", cls: "mod-cta" });

    btnVault.addEventListener("click", async () => {
      await this.runExport("vault");
    });
    btnDownload.addEventListener("click", async () => {
      await this.runExport("download");
    });
  }

  async runExport(mode) {
    if (this.selected.size === 0) {
      new Notice("Select at least one plugin to export.");
      return;
    }
    try {
      new Notice(`Packing ${this.selected.size} plugins...`);
      const zipBytes = await this.plugin.packPlugins(Array.from(this.selected), this.includeSettings);
      const sizeMB = (zipBytes.length / (1024 * 1024)).toFixed(2);

      if (mode === "vault") {
        const outPath = normalizePath(this.zipPath);
        const parent = outPath.includes("/") ? outPath.slice(0, outPath.lastIndexOf("/")) : "";
        if (parent) await ensureDir(this.app.vault.adapter, parent);
        await this.app.vault.adapter.writeBinary(
          outPath,
          zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength)
        );
        new Notice(`Saved ${outPath} (${sizeMB} MB, ${this.selected.size} plugins).`);
      } else {
        const blob = new Blob([zipBytes], { type: "application/zip" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = this.zipPath.split("/").pop() || "plugin-bundle.zip";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        new Notice(`Downloaded ZIP (${sizeMB} MB, ${this.selected.size} plugins).`);
      }
      this.close();
    } catch (err) {
      console.error("Plugin ZIP export failed:", err);
      new Notice(`Export failed: ${err.message}`);
    }
  }
}

// --- Import Modal ---

class ImportPluginsModal extends Modal {
  constructor(app, plugin, bundlePlugins, sourceLabel) {
    super(app);
    this.plugin = plugin;
    this.bundlePlugins = bundlePlugins;
    this.sourceLabel = sourceLabel;
    this.overwriteSettings = plugin.settings.overwriteSettings;
    this.autoEnable = plugin.settings.autoEnable;
    this.selected = new Set(
      bundlePlugins
        .filter((p) => !(Platform.isMobile && p.manifest.isDesktopOnly))
        .map((p) => p.id)
    );
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Install Plugins from ZIP" });
    contentEl.createEl("p", { text: `Source: ${this.sourceLabel} (${this.bundlePlugins.length} plugins found)` });

    new Setting(contentEl)
      .setName("Overwrite existing settings (data.json)")
      .addToggle((t) => t.setValue(this.overwriteSettings).onChange((v) => { this.overwriteSettings = v; }));

    new Setting(contentEl)
      .setName("Auto-enable installed plugins")
      .addToggle((t) => t.setValue(this.autoEnable).onChange((v) => { this.autoEnable = v; }));

    const quickRow = contentEl.createDiv({ attr: { style: "display:flex; gap:8px; margin:8px 0 12px;" } });
    const btnAll = quickRow.createEl("button", { text: "Select All" });
    const btnMobile = quickRow.createEl("button", { text: "Mobile-Safe Only" });
    const btnNone = quickRow.createEl("button", { text: "Select None" });

    const listEl = contentEl.createDiv({
      attr: { style: "max-height:300px; overflow-y:auto; border:1px solid var(--background-modifier-border); border-radius:6px; padding:8px; margin-bottom:14px;" }
    });

    const checkboxes = new Map();
    for (const p of this.bundlePlugins) {
      const row = listEl.createDiv({ attr: { style: "display:flex; align-items:center; gap:8px; padding:4px 0;" } });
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
        row.createSpan({
          text: "Desktop Only",
          attr: { style: "font-size:11px; padding:1px 6px; border-radius:4px; background:var(--background-modifier-error); color:var(--text-on-accent);" }
        });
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

    const actions = contentEl.createDiv({ attr: { style: "display:flex; justify-content:flex-end;" } });
    const btnInstall = actions.createEl("button", { text: "Install Selected Plugins", cls: "mod-cta" });
    btnInstall.addEventListener("click", async () => {
      const chosen = this.bundlePlugins.filter((p) => this.selected.has(p.id));
      if (chosen.length === 0) {
        new Notice("Select at least one plugin to install.");
        return;
      }
      btnInstall.disabled = true;
      btnInstall.setText("Installing...");
      try {
        const result = await this.plugin.installBundle(chosen, this.overwriteSettings, this.autoEnable);
        new Notice(
          `Installed ${result.installed} plugins (${result.enabled} enabled, ${result.failed.length} failed). Restart Obsidian if any UI looks stale.`,
          8000
        );
        if (result.failed.length > 0) {
          console.warn("Plugin ZIP Installer - enable warnings:", result.failed);
        }
        this.close();
      } catch (err) {
        console.error("Plugin ZIP install failed:", err);
        new Notice(`Install failed: ${err.message}`);
        btnInstall.disabled = false;
        btnInstall.setText("Install Selected Plugins");
      }
    });
  }
}

// --- Settings Tab ---

class PluginZipSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Plugin ZIP Installer" });

    new Setting(containerEl)
      .setName("Default vault ZIP path")
      .setDesc("Path inside your vault used for quick Export and Import.")
      .addText((t) =>
        t.setValue(this.plugin.settings.vaultZipPath).onChange(async (v) => {
          this.plugin.settings.vaultZipPath = v.trim() || "plugin-bundle.zip";
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Export plugins to ZIP")
      .setDesc("Pick which installed plugins and data.json settings to bundle.")
      .addButton((b) =>
        b.setButtonText("Export ZIP").setCta().onClick(() => this.plugin.openExportModal())
      );

    new Setting(containerEl)
      .setName("Install from Vault ZIP")
      .setDesc(`Reads "${this.plugin.settings.vaultZipPath}" directly from your synced vault.`)
      .addButton((b) =>
        b.setButtonText("Import from Vault").onClick(() => this.plugin.importFromVaultZip())
      );

    new Setting(containerEl)
      .setName("Install from Device ZIP")
      .setDesc("Pick any .zip from Windows Explorer, macOS Finder, or iOS Files (never touches CouchDB).")
      .addButton((b) =>
        b.setButtonText("Pick ZIP File").onClick(() => this.plugin.importFromDevicePicker())
      );
  }
}

// --- Main Plugin Class ---

class PluginZipInstaller extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.addSettingTab(new PluginZipSettingTab(this.app, this));

    this.addCommand({
      id: "export-plugins-zip",
      name: "Export selected plugins to ZIP",
      callback: () => this.openExportModal()
    });

    this.addCommand({
      id: "import-plugins-vault-zip",
      name: "Install plugins from Vault ZIP",
      callback: () => this.importFromVaultZip()
    });

    this.addCommand({
      id: "import-plugins-device-zip",
      name: "Install plugins from Device ZIP file",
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
      new Notice("No exportable plugins found.");
      return;
    }
    new ExportPluginsModal(this.app, this, installed).open();
  }

  async packPlugins(pluginIds, includeSettings) {
    const adapter = this.app.vault.adapter;
    const pluginsRoot = normalizePath(`${this.app.vault.configDir}/plugins`);
    const entries = [];

    for (const id of pluginIds) {
      if (PROTECTED_IDS.has(id)) continue;
      const pluginDir = normalizePath(`${pluginsRoot}/${id}`);
      const files = await collectFilesRecursive(adapter, pluginDir);
      for (const fullPath of files) {
        const rel = fullPath.slice(pluginDir.length + 1);
        if (!includeSettings && rel === "data.json") continue;
        const ab = await adapter.readBinary(fullPath);
        entries.push({ name: `${id}/${rel}`, data: new Uint8Array(ab) });
      }
    }
    return await buildZip(entries);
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
    const bundlePlugins = groupZipByPlugin(entries);
    if (bundlePlugins.length === 0) {
      new Notice("No valid Obsidian plugins (with manifest.json) found inside this ZIP.");
      return;
    }
    new ImportPluginsModal(this.app, this, bundlePlugins, label).open();
  }

  async installBundle(chosenPlugins, overwriteSettings, autoEnable) {
    const adapter = this.app.vault.adapter;
    const pluginsRoot = normalizePath(`${this.app.vault.configDir}/plugins`);
    const pm = this.app.plugins;
    let installed = 0;
    let enabled = 0;
    const failed = [];

    for (const p of chosenPlugins) {
      if (PROTECTED_IDS.has(p.id)) continue;

      // Disable before overwriting if already active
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

    if (pm && typeof pm.loadManifests === "function") {
      await pm.loadManifests();
    }

    if (autoEnable && pm && typeof pm.enablePluginAndSave === "function") {
      for (const p of chosenPlugins) {
        try {
          await pm.enablePluginAndSave(p.id);
          enabled++;
        } catch (err) {
          failed.push(`${p.id}: ${err.message}`);
        }
      }
    }

    return { installed, enabled, failed };
  }
}

module.exports = PluginZipInstaller;
