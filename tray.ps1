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
  try {
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    icacls $file /inheritance:r /grant:r "*${sid}:F" | Out-Null
  } catch {}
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

function Open-BridgeConsole {
  if ($PortableInstance -and (!$script:nodeProc -or $script:nodeProc.HasExited)) {
    Show-PortableConflict
    return
  }
  $currentAdminKey = Get-OrCreateToken "admin-key.txt"
  Start-Process "$UiUrl#k=$currentAdminKey"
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
  if ($PortableInstance) {
    $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
    try { $probe.ExclusiveAddressUse = $true; $probe.Start() }
    catch { Show-PortableConflict; exit 1 }
    finally { $probe.Stop() }
  }
  $env:HOST = "127.0.0.1"
  $env:PORT = "$Port"
  $DataRoot = & (Join-Path $Root "prepare-data.ps1")
} catch {
  [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, "Astra Gemini") | Out-Null
  exit 1
}

$projectsFile = Join-Path $DataRoot "projects.json"
if (-not (Test-Path -LiteralPath $projectsFile)) {
  $exampleFile = Join-Path $Root "projects.example.json"
  if (Test-Path -LiteralPath $exampleFile) { Copy-Item -LiteralPath $exampleFile $projectsFile }
  else { [IO.File]::WriteAllText($projectsFile, "{}") }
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

$script:nodeProc = $null
$script:iconRunning = New-StatusIcon $true
$script:iconStopped = New-StatusIcon $false

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Text = "Astra Gemini"
$notify.Visible = $true

function Start-Bridge {
  if ($script:nodeProc -and -not $script:nodeProc.HasExited) { return }
  $secrets = Read-BridgeSecrets
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = "node"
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
  if ($PortableInstance) { $psi.RedirectStandardOutput = $true }
  $script:nodeProc = [System.Diagnostics.Process]::Start($psi)
  if ($PortableInstance) {
    # Only our child can write to this pipe. A competing listener cannot satisfy readiness.
    $ready = $script:nodeProc.StandardOutput.ReadLineAsync()
    if (!$ready.Wait(15000) -or $ready.Result -notlike "*GUI: $UiUrl" -or $script:nodeProc.HasExited) {
      Stop-Bridge
      Show-PortableConflict
      return
    }
    $script:drain = $script:nodeProc.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
  }
  Update-TrayUi
}

function Stop-Bridge {
  if ($script:nodeProc -and -not $script:nodeProc.HasExited) {
    try { $script:nodeProc.Kill() } catch {}
    try { $script:nodeProc.WaitForExit(3000) } catch {}
  }
  $script:nodeProc = $null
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
  $running = ($script:nodeProc -and -not $script:nodeProc.HasExited)
  $notify.Icon = if ($running) { $script:iconRunning } else { $script:iconStopped }
  $notify.Text = if ($running) { "Astra Gemini (运行中 :$Port)" } else { "Astra Gemini (已停止)" }
  $itemToggle.Text = if ($running) { "停止服务" } else { "启动服务" }
}

$itemOpen.Add_Click({ Open-BridgeConsole })
$itemToggle.Add_Click({
  if ($script:nodeProc -and -not $script:nodeProc.HasExited) { Stop-Bridge } else { Start-Bridge }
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
$itemExit.Add_Click({
  Stop-Bridge
  $notify.Visible = $false
  $notify.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$notify.ContextMenuStrip = $menu
$notify.Add_DoubleClick({ Open-BridgeConsole })

Start-Bridge
if ($PortableInstance) {
  if (!$script:nodeProc) { exit 1 }
} else { Start-Sleep -Milliseconds 600 }
$notify.ShowBalloonTip(2500, "Astra Gemini 已启动", "双击托盘图标可随时打开星空双子座控制台。", [System.Windows.Forms.ToolTipIcon]::Info)
Open-BridgeConsole

try {
  $openTimer.Start()
  [System.Windows.Forms.Application]::Run()
} finally {
  Stop-Bridge
  $notify.Visible = $false
  $notify.Dispose()
  $openTimer.Dispose()
  $openRequest.Dispose()
}
