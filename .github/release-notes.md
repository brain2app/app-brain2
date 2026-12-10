## Download

| Platform | File |
| --- | --- |
| macOS, Apple silicon (M1 and later) | `BRAIN2-{{VERSION}}-mac-arm64.zip` |
| macOS, Intel | `BRAIN2-{{VERSION}}-mac-x64.zip` |
| Windows 10 / 11 | `BRAIN2-{{VERSION}}-win-x64.exe` |
| Linux (x86-64) | `BRAIN2-{{VERSION}}-linux-x86_64.AppImage` |

Everything is bundled: no Python or other tools to install. `SHA256SUMS.txt` lists the checksums.

## First launch

- **macOS:** unzip and drag **BRAIN2** to Applications. The app is not notarized yet, so the first
  time macOS blocks it: open *System Settings → Privacy & Security* and click **Open Anyway**
  (or run `xattr -dr com.apple.quarantine /Applications/BRAIN2.app` in Terminal).
- **Windows:** run the installer. If SmartScreen appears, click *More info → Run anyway*.
- **Linux:** `chmod +x BRAIN2-*.AppImage`, then run it.

Your data stays in your own folders (`~/Brain2` by default); updating BRAIN2 never touches it.
