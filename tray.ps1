#Requires -Version 5.1
param(
  [ValidateSet("installed", "portable", "source", "docker")][string]$Layout,
  [string]$ExplicitRoot,
  [switch]$PortableInstance
)
if ($Layout) { $env:ASTRA_MODE = $Layout }
if ($ExplicitRoot) { $env:ASTRA_BRIDGE_ROOT = $ExplicitRoot }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Port = 3939
$UiUrl = "http://127.0.0.1:$Port/ui"
$McpUrl = "http://127.0.0.1:$Port/mcp"

function Get-OrCreateToken([string]$fileName) {
  $file = Join-Path $DataRoot $fileName
  if (-not (Test-Path -LiteralPath $file)) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $t = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
    Set-Content -LiteralPath $file -Value $t -Encoding ASCII -NoNewline
  }
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  & "$env:SystemRoot\System32\icacls.exe" $file /inheritance:r /grant:r "*${sid}:F" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "无法保护 $fileName。请检查数据目录权限。" }
  return (Get-Content -LiteralPath $file -Raw).Trim()
}

function Read-BridgeSecrets {
  return @{
    Token        = Get-OrCreateToken "token.txt"
    JoinToken    = Get-OrCreateToken "join-token.txt"
    AdminKey     = Get-OrCreateToken "admin-key.txt"
    McpPathToken = Get-OrCreateToken "mcp-path.txt"
  }
}

function Show-PortableConflict {
  [System.Windows.Forms.MessageBox]::Show("当前便携实例未启动。请检查本机端口 $Port 是否已被其他服务占用。已有服务保持运行。", "Astra Gemini") | Out-Null
}

function Invoke-TrayAction([scriptblock]$Action, [switch]$Fatal) {
  if ($script:trayBusy -or $script:exiting) { return }
  $script:trayBusy = $true
  try {
    $itemOpen.Enabled = $false
    $itemToggle.Enabled = $false
    $itemExit.Enabled = $false
    & $Action
    return $true
  } catch {
    if ($Fatal) { Begin-TrayExit }
    Show-BridgeError $_.Exception.Message
    return $false
  } finally {
    $itemOpen.Enabled = !$script:exiting
    $itemToggle.Enabled = !$script:exiting
    $itemExit.Enabled = !$script:exiting
    $script:trayBusy = $false
  }
}

function Open-BridgeConsole {
  Invoke-TrayAction {
    if (!$script:service) { throw "服务已停止，请先从托盘启动服务。" }
    $currentAdminKey = Get-OrCreateToken "admin-key.txt"
    Wait-BridgeReady $script:service.Process $Port $script:service.LaunchId 2000
    try { Start-Process "$UiUrl#k=$currentAdminKey" }
    catch { Show-BridgeError "无法打开控制台。请设置默认浏览器后双击托盘图标重试。" }
  }
}

function Show-BridgeError([string]$message) {
  [System.Windows.Forms.MessageBox]::Show($message, "Astra Gemini") | Out-Null
}

$eventName = 'Local\AstraGeminiTrayOpen'
if ($PortableInstance) {
  $directory = if ($env:ASTRA_BRIDGE_ROOT) { $env:ASTRA_BRIDGE_ROOT }
    elseif ($env:KIMI_BRIDGE_ROOT) { $env:KIMI_BRIDGE_ROOT }
    elseif ($env:ASTRA_MODE -eq 'installed') { Join-Path $env:LOCALAPPDATA 'AstraGemini' }
    else { Join-Path $Root 'data' }
  $key = [IO.Path]::GetFullPath($directory).TrimEnd('\').ToUpperInvariant()
  $hash = [Security.Cryptography.SHA256]::Create()
  try { $eventName += '-' + [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($key))) }
  finally { $hash.Dispose() }
}
$createdNew = $false
$openRequest = [System.Threading.EventWaitHandle]::new(
  $false, [System.Threading.EventResetMode]::AutoReset, $eventName, [ref]$createdNew
)
if (-not $createdNew) {
  [void]$openRequest.Set()
  $openRequest.Dispose()
  exit 0
}

try {
  . (Join-Path $Root 'packaging/windows/service.ps1')
  . (Join-Path $Root 'packaging/windows/runtime.ps1')
  $NodeExe = Initialize-AstraRuntime $Root
  try { Assert-BridgePort $Port } catch {
    if (!$PortableInstance) { throw }
    Show-PortableConflict
    exit 1
  }
  $hasGit = Test-AstraGit
  $env:HOST = "127.0.0.1"
  $env:PORT = "$Port"
  $DataRoot = & (Join-Path $Root "prepare-data.ps1")
  $projectsFile = Join-Path $DataRoot "projects.json"
  if (-not (Test-Path -LiteralPath $projectsFile)) {
    $exampleFile = Join-Path $Root "projects.example.json"
    if (Test-Path -LiteralPath $exampleFile) { Copy-Item -LiteralPath $exampleFile $projectsFile }
    else { [IO.File]::WriteAllText($projectsFile, "{}") }
  }
} catch {
  Show-BridgeError $_.Exception.Message
  $openRequest.Dispose()
  exit 1
}

$openTimer = New-Object System.Windows.Forms.Timer
$openTimer.Interval = 250
$openTimer.Add_Tick({
  if ($openRequest.WaitOne(0)) { Open-BridgeConsole }
})

function New-StatusIcon([bool]$running) {
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $bgColor = if ($running) { [System.Drawing.Color]::FromArgb(79, 70, 229) } else { [System.Drawing.Color]::FromArgb(100, 116, 139) }
  $dotColor = if ($running) { [System.Drawing.Color]::FromArgb(34, 197, 94) } else { [System.Drawing.Color]::FromArgb(239, 68, 68) }
  $g.FillEllipse((New-Object System.Drawing.SolidBrush $bgColor), 2, 2, 28, 28)
  $font = New-Object System.Drawing.Font("Segoe UI", 14, [System.Drawing.FontStyle]::Bold)
  $g.DrawString("A", $font, [System.Drawing.Brushes]::White, 7, 4)
  $g.FillEllipse((New-Object System.Drawing.SolidBrush $dotColor), 20, 20, 10, 10)
  $g.DrawEllipse([System.Drawing.Pens]::White, 20, 20, 10, 10)
  $g.Dispose()
  return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}

$script:service = $null
$script:iconRunning = New-StatusIcon $true
$script:iconStopped = New-StatusIcon $false

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Text = "Astra Gemini"
$notify.Visible = $true

function Start-Bridge {
  if ($script:exiting) { return }
  if ($script:service) { Stop-Bridge $script:service }
  Assert-BridgePort $Port
  $secrets = Read-BridgeSecrets
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $NodeExe
  $psi.Arguments = "src/server.mjs"
  $psi.WorkingDirectory = $Root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables.Remove("ASTRA_MIGRATE_FROM")
  $psi.EnvironmentVariables["ASTRA_BRIDGE_ROOT"] = $DataRoot
  $psi.EnvironmentVariables["HOST"] = "127.0.0.1"
  $psi.EnvironmentVariables["PORT"] = "$Port"
  $psi.EnvironmentVariables["AUTH_MODE"] = "bearer"
  $psi.EnvironmentVariables["ASTRA_TOKEN"] = $secrets.Token
  $psi.EnvironmentVariables["ASTRA_JOIN_TOKEN"] = $secrets.JoinToken
  $psi.EnvironmentVariables["ASTRA_ADMIN_KEY"] = $secrets.AdminKey
  $psi.EnvironmentVariables["ASTRA_MCP_PATH_TOKEN"] = $secrets.McpPathToken
  $script:service = Start-BridgeProcess $psi $Port
  Update-TrayUi
}

function Stop-Bridge($Expected) {
  if (!$Expected -or ![object]::ReferenceEquals($Expected, $script:service)) { return }
  Stop-BridgeProcess $Expected
  $script:service = $null
  Update-TrayUi
}

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$itemOpen = $menu.Items.Add("打开 Astra Gemini 控制台")
$itemToggle = $menu.Items.Add("停止服务")
$menu.Items.Add("-") | Out-Null
$itemCopyUrl = $menu.Items.Add("复制本机 MCP 地址")
$itemCopyToken = $menu.Items.Add("复制客户端 Token")
$itemCopyJoin = $menu.Items.Add("复制入网 Token")
$itemOpenDir = $menu.Items.Add("打开数据目录")
$menu.Items.Add("-") | Out-Null
$itemExit = $menu.Items.Add("退出 Astra Gemini")

function Update-TrayUi {
  $running = ($script:service -and -not $script:service.Process.HasExited)
  $notify.Icon = if ($running) { $script:iconRunning } else { $script:iconStopped }
  $notify.Text = if ($running) { "Astra Gemini (运行中 :$Port)" } else { "Astra Gemini (已停止)" }
  $itemToggle.Text = if ($running) { "停止服务" } else { "启动服务" }
}

$itemOpen.Add_Click({ Open-BridgeConsole })
$itemToggle.Add_Click({
  Invoke-TrayAction {
    if ($script:service -and -not $script:service.Process.HasExited) { Stop-Bridge $script:service } else { Start-Bridge }
  }
})
$itemCopyUrl.Add_Click({
  [System.Windows.Forms.Clipboard]::SetText($McpUrl)
  $notify.ShowBalloonTip(2000, "Astra Gemini", "已复制本机 MCP 地址", [System.Windows.Forms.ToolTipIcon]::Info)
})
$itemCopyToken.Add_Click({
  [System.Windows.Forms.Clipboard]::SetText((Get-OrCreateToken "token.txt"))
  $notify.ShowBalloonTip(2000, "Astra Gemini", "已复制客户端 Token（/mcp Bearer 凭据）", [System.Windows.Forms.ToolTipIcon]::Info)
})
$itemCopyJoin.Add_Click({
  [System.Windows.Forms.Clipboard]::SetText((Get-OrCreateToken "join-token.txt"))
  $notify.ShowBalloonTip(2000, "Astra Gemini", "已复制入网 Token（子节点 wss://<公网地址>/ws/tree 使用）", [System.Windows.Forms.ToolTipIcon]::Info)
})
$itemOpenDir.Add_Click({ Start-Process explorer.exe ('"' + $DataRoot + '"') })
function Begin-TrayExit {
  if ($script:exiting) { return }
  $script:exiting = $true
  $script:exitService = $script:service
  $openTimer.Stop()
  $itemOpen.Enabled = $false
  $itemToggle.Enabled = $false
  $itemExit.Enabled = $false
}

$itemExit.Add_Click({
  if ($script:trayBusy -or $script:exiting) { return }
  Begin-TrayExit
  [System.Windows.Forms.Application]::Exit()
})

$notify.ContextMenuStrip = $menu
$notify.Add_DoubleClick({ Open-BridgeConsole })

try {
  if (!(Invoke-TrayAction { Start-Bridge } -Fatal)) { exit 1 }
  if (!(Open-BridgeConsole)) { exit 1 }
  if ($hasGit) {
    $notify.ShowBalloonTip(2500, "Astra Gemini 已启动", "双击托盘图标可打开控制台。", [System.Windows.Forms.ToolTipIcon]::Info)
  } else {
    $notify.ShowBalloonTip(6000, "Astra Gemini 已启动，Git 不可用", "使用补丁或 Git SDK 前，请安装 Git for Windows 并重启托盘。", [System.Windows.Forms.ToolTipIcon]::Warning)
  }
  $openTimer.Start()
  [System.Windows.Forms.Application]::Run()
} catch {
  Begin-TrayExit
  Show-BridgeError $_.Exception.Message
  exit 1
} finally {
  Begin-TrayExit
  Stop-Bridge $script:exitService
  $notify.Visible = $false
  $notify.Dispose()
  $openTimer.Dispose()
  $openRequest.Dispose()
}
