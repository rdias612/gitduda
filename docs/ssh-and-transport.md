# SSH & Transport Policy Guide

Gitduda integrates with your existing OpenSSH setup (`~/.ssh/config` and `ssh-agent`) while enforcing fail-closed network guardrails and deterministic SSH/HTTPS transport selection per profile and repository.

## OpenSSH Configuration & Caching

Gitduda parses `~/.ssh/config` in Rust (`src-tauri/src/services/ssh_config.rs`) without spawning an `ssh` subprocess for inspection.

### Supported Directives & Semantics

| Directive / Feature | Behavior |
| :--- | :--- |
| `Host` | Supports multiple whitespace-separated patterns, wildcards (`*`, `?`), and negated patterns (`!pattern`) |
| Evaluation order | OpenSSH *first-match-wins* for scalar options (`HostName`, `User`, `Port`, `IdentitiesOnly`, `ProxyJump`); `IdentityFile` and `CertificateFile` accumulate in declaration order |
| `ProxyJump` | `"none"` stops subsequent matches from inheriting a jump host |
| `Include` | Resolved recursively up to `MAX_INCLUDE_DEPTH = 8` (glob patterns supported; cycle-safe) |
| `Match` | Cleanly skipped so directives inside `Match` blocks do not leak into preceding `Host` blocks |
| Cache | Stored in memory (`SSH_CONFIG_CACHE`, up to `MAX_CACHED_HOMES = 64` home directories), validated by file fingerprints and watched directories, and cleared via `invalidate_ssh_config_cache` |

> [!NOTE]
> `IdentityFile` and `CertificateFile` expand `~` prefixes (`~`, `~/`, `~\`) against the user's home directory, while relative paths without `~` are kept literal (`PathBuf::from`). Relative `Include` patterns are resolved under `~/.ssh/`.

---

## SSH Agent Detection & Hardened `GIT_SSH_COMMAND`

### Agent Detection (`is_ssh_agent_available`)

Gitduda detects active SSH agents without spawning subprocesses or blocking on network I/O:

- **Unix (Linux / macOS)**: checks that `SSH_AUTH_SOCK` is non-empty and points to an existing filesystem path.
- **Windows**: accepts a non-empty `SSH_AUTH_SOCK` (Git Bash, Pageant, or WSL relay) **or** probes the native Windows OpenSSH Authentication Agent named pipe (`\\.\pipe\openssh-ssh-agent`, treating `ERROR_PIPE_BUSY` [`231`] and `PermissionDenied` as an active pipe).

### Passphrase Header Inspection (`is_ssh_key_encrypted`)

To inspect whether a private key is passphrase-protected without reading or retaining the key body, `is_ssh_key_encrypted` reads at most **256 bytes** and zeroes all temporary buffers before returning. It detects:

- Encrypted PEM headers (`ENCRYPTED`)
- OpenSSH `openssh-key-v1\0` headers where `ciphername != "none"` or `kdfname != "none"`

### Non-Interactive Execution (`configure_ssh_non_interactive_with_key`)

All Git CLI remote invocations redirect `stdin` to null and never override an existing `GIT_SSH_COMMAND` environment variable or `core.sshCommand` Git config entry.

- **No explicit key selected**: sets `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`.
- **Explicit key selected** (from repository override or profile): validates the path through `build_safe_ssh_command` and emits:

```text
ssh -i '<normalized_key_path>' -o IdentitiesOnly=yes -o BatchMode=yes
```

`build_safe_ssh_command` fails closed on unsafe inputs:

| Platform / Check | Rejected Input |
| :--- | :--- |
| Path form | Empty, non-UTF-8, relative paths, or non-regular files |
| Windows paths | UNC shares (`\\...`, `//...`) and non-drive `\\?\` verbatim paths (drive-letter `\\?\C:\...` is normalized with `/` separators) |
| Characters | Control characters and shell metacharacters (`` ` $ ; & | < > " ' ( ) { } * ? [ ] ! ``, plus `\` on non-Windows) |
| Unix permissions | Any group/world permission bits (`mode & 0o077 != 0`, requiring `chmod 600` or stricter) |

---

## Transport Policies, Precedence & URL Conversion

Gitduda supports three `RemoteTransportPolicy` modes for remote Git operations (`fetch`, `pull`, `push`, `clone`, ref sync, and background autofetch):

| Policy Value | UI Label | Behavior |
| :--- | :--- | :--- |
| `auto` (`Auto`) | **Auto (SSH → Profile HTTPS)** | Prefers SSH when credentials exist; falls back to Profile HTTPS only on explicit public-key rejection (`PublicKeyDenied`) when a token and canonical HTTPS URL exist |
| `sshOnly` (`SshOnly`) | **SSH Only (Fail-Closed)** | Never uses HTTPS; `ensure_https_allowed_for_repo` blocks `https://` remotes across fetch, pull, push, clone, ref sync, and autofetch |
| `httpsProfile` (`HttpsProfile`) | **Force Profile HTTPS** | Maps SSH remotes to their canonical `https://` URL and authenticates directly with the profile's integration token (fails if no token or canonical URL is available) |

### Policy & Key Precedence

`resolve_effective_transport` in `UnifiedProfilesConfig` resolves the effective `(RemoteTransportPolicy, Option<ssh_key_path>)` in strict order:

1. **Repository Override** (`RepoTransportOverride` in `unified_profiles.json`, without modifying `.git/config`)
2. **Effective Unified Profile** (explicitly assigned to the repository → matching remote URL pattern → default profile, reading `defaultTransportMode` and `sshKeyPath`)
3. **Global Default** (`Auto`)

> [!NOTE]
> Setting a repository's policy to **Auto (SSH → Profile HTTPS)** stores `policy: Some(Auto)` explicitly so a single repository can opt back into `Auto` even when its assigned profile enforces `SSH Only` or `Force HTTPS Profile`.

### Credential Resolution & `TransportPlan`

```mermaid
flowchart TD
    Policy{"Effective Policy"} -->|"SshOnly"| PlanSshOnly["TransportPlan::SshOnly"]
    Policy -->|"HttpsProfile"| TokenCheck{"Has token + canonical HTTPS URL?"}
    TokenCheck -->|"Yes"| PlanHttps["TransportPlan::HttpsProfileDirect"]
    TokenCheck -->|"No"| ErrHttps["Fail-closed error"]
    Policy -->|"Auto"| CredOrder["Check SSH credentials in priority order"]
    CredOrder -->|"GIT_SSH_COMMAND / core.sshCommand / Override Key / Profile Key / ssh_config / Agent / Default Key"| HasHttps{"Has token + canonical HTTPS URL?"}
    HasHttps -->|"Yes"| PlanFallback["TransportPlan::SshFirstWithHttpsFallback"]
    HasHttps -->|"No"| PlanSshOnly
    CredOrder -->|"None found"| HasHttpsMissing["Has token + canonical HTTPS URL?"]
    HasHttpsMissing -->|"Yes"| PlanHttps
    HasHttpsMissing -->|"No"| PlanSshOnly
```

In `Auto` mode, SSH credential discovery checks sources in this order:

1. `GIT_SSH_COMMAND` environment variable (`UserEnvGitSshCommand`)
2. Local or global Git `core.sshCommand` (`UserCoreSshCommand`)
3. Repository override `sshKeyPath` (`RepoOverrideSshKey`)
4. Profile `sshKeyPath` (`ProfileSshKey`)
5. Matching `~/.ssh/config` `IdentityFile` or `CertificateFile` existing on disk (`SshConfigIdentityFile`)
6. Active SSH agent (`SshAgentAvailable`, skipped if `IdentitiesOnly yes` is active on the matched host)
7. Default keys `~/.ssh/id_ed25519`, `id_rsa`, `id_ecdsa` (`DefaultSshKeyFound`, skipped if `IdentitiesOnly yes` is active)

Read-only inspection (`inspect_remote_transport`) maps these outcomes to `EffectiveCredentialSource` (`manual-core-ssh-command`, `repo-override-key`, `profile-ssh-key`, `ssh-config`, `ssh-agent`, `default-key`, `https-profile-token`, or `none`).

### Canonical HTTPS Normalization & SSH Conversion

When mapping between SSH and HTTPS (`resolve_canonical_https_url` and `build_suggested_ssh_url`), Gitduda preserves repository paths and normalizes known alternate SSH endpoints:

| Alternate SSH Host | Canonical HTTPS Host |
| :--- | :--- |
| `ssh.github.com` | `https://github.com/<owner>/<repo>` |
| `altssh.gitlab.com` | `https://gitlab.com/<owner>/<repo>` |
| `altssh.bitbucket.org` | `https://bitbucket.org/<owner>/<repo>` |
| `ssh.dev.azure.com` (`v3/<org>/<project>/<repo>`) | `https://dev.azure.com/<org>/<project>/_git/<repo>` |

- **`build_suggested_ssh_url`**: converts `https://` URLs to `git@<host>:<path>.git` (or `git@ssh.dev.azure.com:v3/<org>/<project>/<repo>` for `dev.azure.com`), optionally substituting the active profile's `sshHostAlias`.
- **Safe `pushUrl` preservation**: clicking **→ HTTPS** or **→ SSH** in the **Remotes** dialog updates only the fetch URL (`setRemoteUrl(..., push = false)`), keeping any separate `pushUrl` intact and warning you in the conversion preview before applying.

### SSH Key Deletion Guard

Before deleting a key pair, `get_ssh_key_usage` returns `SshKeyUsage { profiles, repositories }`. Calling `delete_ssh_key(keyName, force?)` refuses deletion when the key is still referenced unless `force = true` is explicitly passed after confirmation.

### GitHub Public Key Status & Registration

**SSH Key Management** (Git menu) also checks each connected GitHub account's registered SSH keys against the local ones, so you can see and fix drift without leaving the dialog:

- Per-account status of `GET /user/keys` (`list_github_ssh_keys`): `checking`, `ok`, `permission-pending`, `disconnected`, or `error`. Local public keys are fingerprint-matched against the account's registered keys (`matchKeyInGitHub`).
- When a local key matches a key already on the account, the **Add to ssh-agent** and **Add to GitHub** buttons are hidden for it.
- **Add to GitHub** registers the `.pub` content on the selected account (`create_github_ssh_key`, `POST /user/keys` with a title). The request needs the `write:public_key` OAuth permission — see [OAuth App Setup Guide](oauth-setup.md#sign-in-permissions-scopes).
- `401`/`403` responses are mapped to a per-account **permission pending** state (the token lacks `write:public_key`), never a global error banner, with a **Retry** action and an inline `write:public_key` reauthorization path. A `404` from `/user/keys` is treated the same way, since GitHub returns it when the token lacks the scope.
- Rejected public key material (private keys, malformed or empty bodies) is validated before any request is sent.

---

## Fail-Closed Anti-MITM & Post-Expansion Allowlist

### Strict SSH Failure Classification (`classify_ssh_failure`)

When an SSH attempt fails under `SshFirstWithHttpsFallback`, `classify_ssh_failure` evaluates `stderr` in strict precedence order so security or local-key issues cannot be masked by generic trailing lines:

| Priority | `SshFailureClass` | `allows_https_fallback()` | Typical Cause |
| :--- | :--- | :--- | :--- |
| **1** | `HostKeyVerificationFailed` | `false` | Changed host key, `known_hosts` mismatch, possible MITM/DNS spoofing |
| **2** | `BadKeyPermissions` | `false` | Unprotected private key file permissions on disk |
| **3** | `PassphraseRequired` | `false` | Encrypted key prompting in `BatchMode` or `ssh-agent` refused operation |
| **4** | `NetworkOrDns` | `false` | Hostname lookup failure, connection refused, timeout, or `kex_exchange_identification` |
| **5** | `PublicKeyDenied` | **`true`** | Remote rejected key (`Permission denied (publickey)` / `no such identity`) |
| **6** | `Other` | `false` | Any unclassified error |

> [!IMPORTANT]
> Only `PublicKeyDenied` may fall back to Profile HTTPS in `Auto` mode. Host-key mismatches (`HostKeyVerificationFailed`) always abort immediately with no fallback and no bypass action.

### Post-Expansion `Remote Allowlist` (`check_remote_with_ssh_expansion`)

When **Remote Allowlist** is non-empty in **Settings → Security**, Gitduda validates SSH targets **after** expanding `~/.ssh/config` via `check_remote_with_ssh_expansion` and `guard_ssh_target`:

1. Validates the literal remote host (or `Host` alias).
2. Expands any matching `HostName` directive and checks the resolved hostname against `remote_allowlist`.
3. Recursively expands `ProxyJump` chains (comma-separated hops and nested `ProxyJump` directives on jump aliases) up to `MAX_JUMP_HOPS = 8`, tracking visited hosts to terminate cycles and failing closed on empty or unparseable hops.

This post-expansion check is enforced consistently across Git remote operations, **Test Connection** (`test_ssh_connection`), and Git LFS remote endpoints (`check_lfs_endpoint` for `LfsEndpointKind::Remote` in `src-tauri/src/commands/lfs.rs`).

---

## UI Surfaces, Local Transport History & Error Actions

### IPC Commands & In-Memory Transport History

| Surface / IPC | Purpose |
| :--- | :--- |
| `get_ssh_key_usage`, `delete_ssh_key` | Inspect profile/repository references and guard key removal |
| `inspect_remote_transport` | Read-only local inspection returning `RemoteTransportResolution` |
| `get_repo_transport_override`, `set_repo_transport_override` | Read or save per-repository `RepoTransportOverride` |
| `remote-transport-used` event | Local Tauri event (`RemoteTransportUsedEvent`: `repoPath`, `remoteName`, `operation`, `effectiveTransport`, `fallbackOccurred`, `fallbackReason`, `decisionReason`, `timestampMs`) |

`src/services/transport-history.service.ts` keeps up to `MAX_EVENTS_PER_REPO = 10` `remote-transport-used` events strictly in memory per session (zero disk writes, zero outbound network, and zero tokens, passwords, private keys, or raw `stderr`). Valid `fallbackReason` codes are `"publickey_denied"`, `"no_ssh_credentials"`, and `"explicit_https_profile_policy"`.

### Where to Configure & Inspect Transport in the UI

All auth management lives in the **Git** menu (**Configuration**, **System Git Accounts**, **SSH Key Management**, **Repository Authentication**, **Profiles & Accounts**), reachable even with no repository open:

- **SSH Key Management**: generate keys, copy public keys, run **Add to ssh-agent**, register keys on **GitHub** (per-account status, one-click **Add to GitHub**, permission handling — see [GitHub Public Key Status & Registration](#github-public-key-status--registration)), test hosts with **Test Connection**, and delete keys with a usage-impact confirmation listing affected profiles and repositories.
- **Profiles & Accounts** (**SSH Transport (optional)**): set **Default Transport Policy** (`Auto (default)`, `SSH Only`, `Force HTTPS Profile`) and **Default SSH Key**.
- **Remotes**: view per-remote credential/blocking badges, convert fetch URLs with **→ HTTPS** / **→ SSH**, and set **Repository Transport Policy** (**Policy**, **SSH Key (~/.ssh)**, **Save Transport**).
- **Repository Health** (**Remote Transport & Effective Auth**): read-only summary of the primary remote, effective policy, credential source, resolved SSH host alias, blocking errors, the latest session `remote-transport-used` event, and a **Manage Remotes** shortcut.
- **Repository Cards**: display an `SSH` or `HTTPS` transport chip for the primary remote.

### Actionable Error Suggestions & Repo-Pinned Deep Links

`src/services/error-suggestion.service.ts` and `src/app-shell.ts` (`resolvePinnedRepo`) map SSH and network-gate errors to targeted recovery actions pinned to the repository that failed:

| Error Class | Action Button | Dispatched Event / Behavior |
| :--- | :--- | :--- |
| Host key / MITM mismatch | *(none — fail-closed)* | Prompts manual verification of `~/.ssh/known_hosts` |
| Passphrase required in `BatchMode` | **Load Key in Agent** | Dispatches `add-ssh-key-to-agent` (loads extracted `keyPath` or opens **SSH Key Management**) |
| Rejected `publickey` / missing identity | **Open SSH Keys** | Dispatches `open-ssh-dialog` |
| Unresolved host or SSH alias | **Open Remotes** | Dispatches `open-remote-dialog` on the pinned repository |
| Offline mode / allowlist refusal | **Open Security Settings** | Dispatches `open-settings` with `{ section: 'security' }` |
