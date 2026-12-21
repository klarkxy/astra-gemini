#Requires -Version 5.1
$ErrorActionPreference = "Stop"

Write-Host "=== Astra Gemini (星空双子座) v0.1.0 一键初始化 ===" -ForegroundColor Cyan

$root = $PSScriptRoot
Set-Location -LiteralPath $root
. (Join-Path $root 'packaging/windows/runtime.ps1')
$NodeExe = Initialize-AstraRuntime $root
if (-not (Test-AstraGit)) {
  Write-Warning '使用补丁或 Git SDK 前，请安装 Git for Windows 并重启托盘。本地读取仍可使用。'
}
$DataRoot = & (Join-Path $root "prepare-data.ps1")

$projectsFile = Join-Path $DataRoot "projects.json"
if (-not (Test-Path -LiteralPath $projectsFile)) {
  $exampleFile = Join-Path $root 'projects.example.json'
  if (Test-Path -LiteralPath $exampleFile -PathType Leaf) { Copy-Item -LiteralPath $exampleFile $projectsFile }
  else { [IO.File]::WriteAllText($projectsFile, '{}') }
  Write-Host "已生成 projects.json（启动后可直接在网页控制台里可视化编辑）" -ForegroundColor Yellow
}

$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($name in @("token.txt", "join-token.txt", "admin-key.txt", "mcp-path.txt")) {
  $tokenFile = Join-Path $DataRoot $name
  if (-not (Test-Path -LiteralPath $tokenFile)) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $token = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
    Set-Content -LiteralPath $tokenFile -Value $token -Encoding ASCII -NoNewline
    Write-Host "已生成随机 Token 并保存到 $name" -ForegroundColor Green
  }
  & "$env:SystemRoot\System32\icacls.exe" $tokenFile /inheritance:r /grant:r "*${currentSid}:F" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "无法设置 $name 的访问权限，请检查数据目录权限后重试。" }
}

try {
  $desktop = [Environment]::GetFolderPath("Desktop")
  $lnkPath = Join-Path $desktop "Astra Gemini.lnk"
  $wsh = New-Object -ComObject WScript.Shell
  $target = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  if (-not (Test-Path -LiteralPath $lnkPath)) {
    $shortcut = $wsh.CreateShortcut($lnkPath)
    $shortcut.TargetPath = $target
    $shortcut.Save()
  }
  # Use the Unicode shell interface for paths outside the current ANSI code page.
  $folder = (New-Object -ComObject Shell.Application).NameSpace($desktop)
  $sc = $folder.ParseName("Astra Gemini.lnk").GetLink
  $sc.Path = $target
  $arguments = '-NoP -NonI -EP Bypass -W Hidden -File "' + (Join-Path $root 'tray.ps1') + '"'
  $arguments += ' -Layout "' + $env:ASTRA_MODE + '"'
  if ($env:ASTRA_BRIDGE_ROOT -or $env:KIMI_BRIDGE_ROOT) {
    $arguments += ' -ExplicitRoot "' + ($DataRoot -replace '(\\+)$', '$1$1') + '"'
  }
  $sc.WorkingDirectory = $root
  $sc.Description = "启动 Astra Gemini (星空双子座) 托盘与本地控制台"
  $sc.Arguments = $arguments
  $sc.Save($lnkPath)
  $saved = $folder.ParseName("Astra Gemini.lnk").GetLink
  if ($saved.WorkingDirectory -ne $root -or $saved.Arguments -ne $arguments) {
    throw "快捷方式未保留安装路径或启动参数"
  }
  Write-Host "已在桌面创建快捷方式：Astra Gemini" -ForegroundColor Green
} catch {
  throw "创建桌面快捷方式失败。$($_.Exception.Message)"
}

Write-Host ""
Write-Host "安装完成！直接双击桌面「Astra Gemini」即可启动。" -ForegroundColor Green
