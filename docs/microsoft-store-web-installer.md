# Microsoft Store Web Installer for Gitduda

## Goal

Provide Windows installation via the **Microsoft Store Web Installer** on the **Gitduda** website and repository. Gitduda is published for free in **MSIX** format, allowing the Microsoft Store to sign the package after certification without requiring an EV code-signing certificate for that channel and avoiding Microsoft Defender SmartScreen warnings in the Store flow. See [Windows code signing options](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options) and [Microsoft Store Web Installer](https://learn.microsoft.com/en-us/windows/apps/distribute-through-store/how-to-use-store-web-installer-for-distribution).

## MSIX Packaging Architecture

- **`msix-store` Cargo feature (`src-tauri/Cargo.toml`)**: Disables `tauri_plugin_updater` in `Builder` (`src-tauri/src/lib.rs`) and replaces periodic and manual update checks in `src-tauri/src/services/update_service.rs` with Store-compliant responses (`Updates are managed by Microsoft Store.`). MSI, NSIS, macOS, and Linux builds do not enable this feature and keep the built-in auto-updater.
- **Manifest (`packaging/msix/AppxManifest.xml.template`)**: Declares the `runFullTrust` capability, the `gitduda://` deep-link protocol, the three required logo assets (`Square44x44Logo.png`, `Square150x150Logo.png`, `StoreLogo.png`), and the `Microsoft.VCLibs.140.00.UWPDesktop` runtime dependency (`MinVersion="14.0.30704.0"`).
- **Build script (`scripts/build-msix.ps1`)**: Builds `gitduda.exe` with `--features msix-store`, stages `dist-msix/`, renders `AppxManifest.xml` with a four-part version (`X.Y.Z.0`), and packages `Gitduda_<version>_x64.msix` via `MakeAppx.exe`.

> [!NOTE]
> The `Microsoft.VCLibs.140.00.UWPDesktop` dependency is resolved and installed automatically by the Microsoft Store for end users. When testing the `.msix` locally via sideloading (`Add-AppxPackage`), ensure that `Microsoft.VCLibs.140.00.UWPDesktop` (x64) or the Visual C++ Redistributable is installed on the test machine.

## Step-by-Step Partner Center Submission Guide

### 1. Set up the account and reserve the app name in Partner Center

1. Sign in to [Microsoft Partner Center](https://partner.microsoft.com/dashboard) with an individual or company developer account.
2. Create a new app and reserve the name **Gitduda** on the Microsoft Store.
3. Under **Product management → Product Identity**, copy the three official values:
   - `Package/Identity/Name` → `MSIX_IDENTITY_NAME`
   - `Package/Identity/Publisher` → `MSIX_PUBLISHER`
   - `Package/Properties/PublisherDisplayName` → `MSIX_PUBLISHER_DISPLAY_NAME`

### 2. Configure automated builds in GitHub Actions (optional for releases)

Under **Settings → Secrets and variables → Actions → Variables** in the `rdias612/gitduda` repository, add:

- `MSIX_IDENTITY_NAME`
- `MSIX_PUBLISHER`
- `MSIX_PUBLISHER_DISPLAY_NAME`

With all three variables defined, a manual run of **Build & Release** (`.github/workflows/build.yml`) with `release` checked generates `Gitduda_<version>_x64.msix` in the Windows build job and uploads it to the draft release assets.

### 3. Local build and sideload testing

To build and self-sign a local test package (not for Store upload):

```powershell
./scripts/build-msix.ps1 -TestSign
```

The script prints the `Export-Certificate` and `Import-Certificate` commands to trust the temporary self-signed certificate in `Cert:\LocalMachine\TrustedPeople`. Run them in an elevated PowerShell session, then install the package:

```powershell
Add-AppxPackage .\Gitduda_<version>_x64.msix
```

To build an unsigned `.msix` for direct upload to Partner Center, set `MSIX_IDENTITY_NAME`, `MSIX_PUBLISHER`, and `MSIX_PUBLISHER_DISPLAY_NAME` in your environment and run:

```powershell
./scripts/build-msix.ps1
```

### 4. Submission and certification

1. In Partner Center, start a new submission for **Gitduda**.
2. Complete **Pricing and availability** as a free app, **Age ratings**, **Properties** (category *Developer tools*), and **Store listings** (description, screenshots, and icon).
3. In **Packages**, upload `Gitduda_<version>_x64.msix` (the Store signs the package after certification).
4. In **Notes for certification**, explain that Gitduda is a desktop Git client that uses `runFullTrust` to invoke local Git/SSH binaries and access user-selected repositories.
5. Submit for certification and wait for approval.

### 5. Retrieve the Product ID and embed the Direct badge

1. After certification, copy the **Store ID / Product ID** (`9N...` format) from **Product Identity** in Partner Center.
2. Open the [Microsoft Store Badge Generator](https://apps.microsoft.com/badge), enter the Product ID, and select **Direct** launch mode (downloads and runs the Microsoft Store Web Installer directly from the browser).
3. Add the generated badge snippet to the download sections in `README.md` and `site/index.html`.

### 6. Clean Windows validation checklist

On a clean Windows 10/11 VM (without a development environment):

- [ ] Confirm system prerequisites (Microsoft Edge WebView2 Runtime and automatic Store resolution of `Microsoft.VCLibs.140.00.UWPDesktop`).
- [ ] Download the installer from the official Microsoft Store badge (**Direct** mode) and run it **without SmartScreen warnings**.
- [ ] Launch **Gitduda**, test the `gitduda://` deep link, open a local Git repository, and verify basic operations (`status`, `commit`, terminal).
- [ ] Confirm in Settings that manual update checks report that updates are managed by the Microsoft Store (`Updates are managed by Microsoft Store.`).
- [ ] When publishing a subsequent version in Partner Center, verify automatic Store updates preserve local settings and repositories.
