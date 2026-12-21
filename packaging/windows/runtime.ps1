#Requires -Version 5.1
function Initialize-AstraRuntime([string]$Root) {
  $bin = Join-Path $Root 'runtime'
  if (-not $env:ASTRA_MODE) {
    $env:ASTRA_MODE = if (Test-Path -LiteralPath $bin -PathType Container) { 'portable' } else { 'source' }
  }
  $env:ASTRA_MODE = $env:ASTRA_MODE.ToLowerInvariant()
  if ($env:ASTRA_MODE -ceq 'source') {
    $exe = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    $repair = '请安装 Node.js 26 LTS 并重新打开启动器。'
    $env:ASTRA_CLOUDFLARED = $null
  } elseif ($env:ASTRA_MODE -cin 'portable','installed') {
    $exe = Join-Path $bin 'node.exe'
    $repair = '请重新解压完整发行包或修复安装。'
    $env:ASTRA_CLOUDFLARED = Join-Path $bin 'cloudflared.exe'
  } else {
    throw 'Windows 启动器的 ASTRA_MODE 请选择 source、portable 或 installed。'
  }
  if (-not $exe -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "找不到 node.exe。$repair"
  }
  $exe = (Get-Item -LiteralPath $exe).FullName
  $env:Path = "$(Split-Path -Parent $exe);$env:SystemRoot\System32;$env:Path"
  $check = "if (parseInt(process.versions.node) < 25 || !process.allowedNodeEnvironmentFlags.has('--allow-net') || process.permission.has('net')) { console.error(process.version + ' permission check failed'); process.exit(1) } console.log(process.version)"
  $psi = [Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $exe
  $psi.Arguments = '--permission --allow-fs-read=. -e "' + $check + '"'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables.Remove('NODE_OPTIONS')
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
  $proc = [Diagnostics.Process]::Start($psi)
  try {
    $stderr = $proc.StandardError.ReadToEndAsync()
    $version = $proc.StandardOutput.ReadToEnd().Trim()
    $proc.WaitForExit()
    if ($proc.ExitCode -ne 0 -or $version -notmatch '^v\d+\.') {
      throw "需要 Node.js >= 25 且支持 --permission、--allow-fs-read 和 --allow-net 网络隔离。$repair (exit $($proc.ExitCode)) $($stderr.Result.Trim())"
    }
  } finally { $proc.Dispose() }
  return $exe
}

function Test-AstraGit {
  $git = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $git) { return $false }
  $psi = [Diagnostics.ProcessStartInfo]::new($git.Source, '--version')
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = $null
  try {
    $proc = [Diagnostics.Process]::Start($psi)
    [void]$proc.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
    [void]$proc.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    return $proc.WaitForExit(1000) -and $proc.ExitCode -eq 0
  } catch {
    return $false
  } finally {
    if ($proc) {
      try {
        if (!$proc.HasExited) {
          $proc.Kill()
          [void]$proc.WaitForExit(500)
        }
      } catch [InvalidOperationException] {
        # Git exited between the liveness check and Kill().
      } finally { $proc.Dispose() }
    }
  }
}
