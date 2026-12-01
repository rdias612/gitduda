<#
.SYNOPSIS
    Executa o Gitduda localmente sem gerar pacote/instalador.

.DESCRIPTION
    Por padrao, instala dependencias (se node_modules nao existir) e inicia o app
    em modo de desenvolvimento via `npm run tauri:dev` com um perfil Cargo
    compacto, sem simbolos de depuracao Rust e sem compilacao incremental.

.PARAMETER Release
    Compila o binario de release sem gerar instalador (`--no-bundle`) e o executa.

.PARAMETER Install
    Forca a execucao de `npm install` mesmo que `node_modules` ja exista.

.PARAMETER Check
    Executa `npm run typecheck` e `npm run lint` antes de iniciar o app.

.PARAMETER FullDebug
    Usa as configuracoes normais do perfil de desenvolvimento do Cargo.
#>
param(
    [switch]$Release,
    [switch]$Install,
    [switch]$Check,
    [switch]$FullDebug
)

function Refresh-SessionPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $combined = @($machinePath, $userPath) | Where-Object { $_ }
    $currentParts = $env:PATH -split ';' | Where-Object { $_ }
    $merged = ($combined -join ';') -split ';' | Where-Object { $_ }
    $all = ($currentParts + $merged) | Select-Object -Unique
    $env:PATH = $all -join ';'
}

function Install-WithWinget {
    param(
        [string]$PackageId,
        [string]$DisplayName,
        [string]$Override,
        [switch]$RequireAdmin
    )

    if (-not (Get-Command "winget" -ErrorAction SilentlyContinue)) {
        Write-Host "[ERRO] '$DisplayName' nao encontrado e 'winget' nao esta disponivel para instalacao automatica." -ForegroundColor Red
        exit 1
    }

    Write-Host "==> '$DisplayName' nao encontrado. Instalando via winget ($PackageId)..." -ForegroundColor Yellow

    $args = @(
        "install", "--id", $PackageId, "-e", "--source", "winget",
        "--accept-package-agreements", "--accept-source-agreements"
    )
    if ($Override) {
        $args += @("--override", $Override)
    }

    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if ($RequireAdmin -and -not $isAdmin) {
        Write-Host "==> Solicitando permissao de administrador (UAC) para instalar $DisplayName..." -ForegroundColor Yellow
        $quotedArgs = ($args | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }) -join ' '
        $proc = Start-Process -FilePath "winget" -ArgumentList $quotedArgs -Verb RunAs -Wait -PassThru
        if ($proc.ExitCode -ne 0) {
            Write-Host "[ERRO] Falha ao instalar $DisplayName via winget (codigo $($proc.ExitCode))." -ForegroundColor Red
            exit $proc.ExitCode
        }
    }
    else {
        & winget @args
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[ERRO] Falha ao instalar $DisplayName via winget (codigo $LASTEXITCODE)." -ForegroundColor Red
            exit $LASTEXITCODE
        }
    }

    Refresh-SessionPath
}

function Find-FirstExisting {
    param([string[]]$Patterns)
    foreach ($pattern in $Patterns) {
        $match = Get-Item $pattern -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($match) {
            return $match
        }
    }
    return $null
}

function Ensure-Command {
    param(
        [string]$Name,
        [string]$WingetId,
        [string]$DisplayName,
        [string]$ExtraBinDir
    )

    if (Get-Command $Name -ErrorAction SilentlyContinue) {
        return
    }

    if ($ExtraBinDir -and (Test-Path (Join-Path $ExtraBinDir "$Name.exe"))) {
        $env:PATH = "$ExtraBinDir;$env:PATH"
        return
    }

    Install-WithWinget -PackageId $WingetId -DisplayName $DisplayName

    if ($ExtraBinDir -and (Test-Path (Join-Path $ExtraBinDir "$Name.exe")) -and ($env:PATH -notlike "*$ExtraBinDir*")) {
        $env:PATH = "$ExtraBinDir;$env:PATH"
    }

    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        Write-Host "[ERRO] '$Name' nao encontrado no PATH mesmo apos instalar $DisplayName. Reabra o terminal e tente novamente." -ForegroundColor Red
        exit 1
    }
}

function Test-MsvcInstalled {
    if (Get-Command "link.exe" -ErrorAction SilentlyContinue) {
        return $true
    }

    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path $vswhere) {
        $vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
        if ($vsPath) {
            return $true
        }
    }

    $linkMatch = Find-FirstExisting @(
        "C:\Program Files\Microsoft Visual Studio\*\*\VC\Tools\MSVC\*\bin\Hostx64\x64\link.exe",
        "C:\Program Files (x86)\Microsoft Visual Studio\*\*\VC\Tools\MSVC\*\bin\Hostx64\x64\link.exe"
    )
    return [bool]$linkMatch
}

function Ensure-MsvcBuildTools {
    if (Test-MsvcInstalled) {
        return
    }

    Install-WithWinget `
        -PackageId "Microsoft.VisualStudio.2022.BuildTools" `
        -DisplayName "Visual Studio Build Tools 2022 (C++)" `
        -Override "--passive --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended" `
        -RequireAdmin

    if (-not (Test-MsvcInstalled)) {
        Write-Host "[ERRO] Toolchain MSVC (link.exe) nao encontrado apos a instalacao do Visual Studio Build Tools." -ForegroundColor Red
        exit 1
    }
}

function Ensure-CMake {
    if (Get-Command "cmake" -ErrorAction SilentlyContinue) {
        return
    }

    $candidates = @(
        "C:\Program Files\CMake\bin\cmake.exe",
        "C:\Program Files (x86)\CMake\bin\cmake.exe",
        "C:\Program Files\Microsoft Visual Studio\*\*\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe",
        "C:\Program Files (x86)\Microsoft Visual Studio\*\*\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe"
    )

    $match = Find-FirstExisting $candidates
    if (-not $match) {
        Install-WithWinget -PackageId "Kitware.CMake" -DisplayName "CMake"
        $match = Find-FirstExisting $candidates
    }

    if (Get-Command "cmake" -ErrorAction SilentlyContinue) {
        return
    }

    if ($match) {
        $cmakeDir = Split-Path -Parent $match.FullName
        $env:PATH = "$cmakeDir;$env:PATH"
        Write-Host "==> CMake encontrado e adicionado ao PATH: $cmakeDir" -ForegroundColor DarkGray
        return
    }

    Write-Host "[ERRO] 'cmake' nao encontrado no PATH mesmo apos tentar instalar." -ForegroundColor Red
    exit 1
}

function Ensure-Nasm {
    if (Get-Command "nasm" -ErrorAction SilentlyContinue) {
        return
    }

    $candidates = @(
        "$env:LOCALAPPDATA\bin\NASM\nasm.exe",
        "C:\Program Files\NASM\nasm.exe",
        "C:\Program Files (x86)\NASM\nasm.exe"
    )

    $match = Find-FirstExisting $candidates
    if (-not $match) {
        Install-WithWinget -PackageId "NASM.NASM" -DisplayName "NASM"
        $match = Find-FirstExisting $candidates
    }

    if (Get-Command "nasm" -ErrorAction SilentlyContinue) {
        return
    }

    if ($match) {
        $nasmDir = Split-Path -Parent $match.FullName
        $env:PATH = "$nasmDir;$env:PATH"
        Write-Host "==> NASM encontrado e adicionado ao PATH: $nasmDir" -ForegroundColor DarkGray
        return
    }

    Write-Host "[ERRO] 'nasm' nao encontrado no PATH mesmo apos tentar instalar." -ForegroundColor Red
    exit 1
}

function Assert-PortFree {
    param([int]$Port)
    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listener) {
        $proc = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
        $procName = if ($proc) { "$($proc.ProcessName) (PID $($listener.OwningProcess))" } else { "PID $($listener.OwningProcess)" }
        Write-Host "[ERRO] A porta $Port ja esta em uso por $procName. Encerre o processo antes de iniciar o modo dev." -ForegroundColor Red
        exit 1
    }
}

function Invoke-Step {
    param([string]$Label, [scriptblock]$Command)
    Write-Host "==> $Label" -ForegroundColor Cyan
    $global:LASTEXITCODE = 0
    & $Command
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERRO] Falha em: $Label (codigo $LASTEXITCODE)" -ForegroundColor Red
        exit $LASTEXITCODE
    }
}

Push-Location $PSScriptRoot
try {
    Ensure-Command -Name "node" -WingetId "OpenJS.NodeJS.LTS" -DisplayName "Node.js"
    Ensure-Command -Name "npm" -WingetId "OpenJS.NodeJS.LTS" -DisplayName "Node.js/npm"
    Ensure-Command -Name "cargo" -WingetId "Rustlang.Rustup" -DisplayName "Rust (rustup)" -ExtraBinDir "$env:USERPROFILE\.cargo\bin"
    Ensure-Command -Name "git" -WingetId "Git.Git" -DisplayName "Git"
    Ensure-MsvcBuildTools
    Ensure-CMake
    Ensure-Nasm

    if ($Install -or -not (Test-Path (Join-Path $PSScriptRoot "node_modules"))) {
        Invoke-Step "Instalando dependencias Node (npm install)..." { npm install }
    }

    if ($Check) {
        Invoke-Step "Verificando tipos (npm run typecheck)..." { npm run typecheck }
        Invoke-Step "Verificando lint (npm run lint)..." { npm run lint }
    }

    if ($Release) {
        Invoke-Step "Compilando release sem pacote (tauri build --no-bundle)..." {
            npm run tauri '--' build --no-bundle
        }

        $exePath = Join-Path $PSScriptRoot "src-tauri\target\release\gitduda.exe"
        if (-not (Test-Path $exePath)) {
            Write-Host "[ERRO] Executavel nao encontrado em: $exePath" -ForegroundColor Red
            exit 1
        }

        Write-Host "==> Iniciando $exePath" -ForegroundColor Green
        Start-Process -FilePath $exePath
        exit 0
    }
    else {
        Assert-PortFree -Port 1420

        $previousDevDebug = $env:CARGO_PROFILE_DEV_DEBUG
        $previousDevIncremental = $env:CARGO_PROFILE_DEV_INCREMENTAL
        try {
            if (-not $FullDebug) {
                $env:CARGO_PROFILE_DEV_DEBUG = "0"
                $env:CARGO_PROFILE_DEV_INCREMENTAL = "false"
                Write-Host "==> Perfil dev compacto do Cargo ativo." -ForegroundColor DarkGray
            }

            Invoke-Step "Iniciando Gitduda em modo dev (npm run tauri:dev)..." {
                npm run tauri:dev
            }
        }
        finally {
            $env:CARGO_PROFILE_DEV_DEBUG = $previousDevDebug
            $env:CARGO_PROFILE_DEV_INCREMENTAL = $previousDevIncremental
        }
    }
}
finally {
    Pop-Location
}
