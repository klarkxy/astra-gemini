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
  $check = "if (parseInt(process.versions.node) < 25 || !process.allowedNodeEnvironmentFlags.has('--allow-net') || process.permission.has('net')) process.exit(1); console.log(process.version)"
  try {
    $version = & $exe --permission --allow-fs-read=. -e $check 2>$null
    if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v\d+\.') { throw 'Node' }
  } catch {
    throw "需要 Node.js >= 25 且支持 --permission、--allow-fs-read 和 --allow-net 网络隔离。$repair"
  }
  return $exe
}

function Test-AstraGit {
  $git = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $git) { return $false }
  try {
    & $git.Source --version 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  }
}
