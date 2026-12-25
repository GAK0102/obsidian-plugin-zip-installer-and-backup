\# Installer and Backup



Back up installed community extensions, `data.json` settings, core vault settings, themes, and CSS snippets into a single `.zip` archive, and bulk-install or restore them across Windows, macOS, Linux, iOS, and Android.



\## Features



\- \*\*One-click full backups:\*\* Save timestamped `.zip` snapshots into a vault backup folder (with automatic retention pruning) or download them directly to your device.

\- \*\*Selective export and install:\*\* Choose which extensions and `data.json` files to package and install on another device.

\- \*\*Mobile-safe filtering:\*\* Automatically marks `isDesktopOnly` items and leaves them unchecked by default on mobile devices.

\- \*\*Optional config restore:\*\* Restore `app.json`, `appearance.json`, `hotkeys.json`, themes, and CSS snippets from backup archives.

\- \*\*Sync-safe defaults:\*\* Protects itself and sync extensions from accidental overwrite during bulk installs.

\- \*\*Offline and zero-dependency:\*\* Uses standard Web Streams compression with no external libraries or network requests.



\## Usage



\### Create a backup

1\. Open \*\*Settings → Installer and Backup\*\*.

2\. Click \*\*Save to vault\*\* (creates a timestamped archive in your backup folder) or \*\*Download ZIP\*\*.

3\. To restore later, click \*\*Restore latest\*\* or \*\*Pick ZIP file\*\*, review the checklist, and click \*\*Install selected\*\*.



\### Transfer across devices

1\. On your primary device, click \*\*Export ZIP\*\*, pick the items you want to transfer, and choose \*\*Save ZIP to vault\*\* or \*\*Download ZIP file\*\*.

2\. On your second device, open \*\*Settings → Installer and Backup\*\*, click \*\*Import from vault\*\* or \*\*Pick ZIP file\*\*, confirm the checklist, and click \*\*Install selected\*\*.

3\. Restart Obsidian if any newly enabled interface elements need a fresh reload.



\## Security notice



Only install or restore `.zip` archives that you created yourself or completely trust. Installed community code executes inside Obsidian, and `data.json` backups may include API keys or tokens stored by your extensions.



