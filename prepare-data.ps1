#Requires -Version 5.1
$ErrorActionPreference = "Stop"
if (-not (Get-Variable NodeExe -ValueOnly -ErrorAction SilentlyContinue)) {
  . (Join-Path $PSScriptRoot 'packaging/windows/runtime.ps1')
  $NodeExe = Initialize-AstraRuntime $PSScriptRoot
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $NodeExe
$psi.Arguments = '"' + (Join-Path $PSScriptRoot 'src/data-root.mjs') + '"'
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.StandardErrorEncoding = [Text.Encoding]::UTF8
$psi.StandardOutputEncoding = [Text.Encoding]::UTF8
$proc = [Diagnostics.Process]::Start($psi)
try {
  $errorText = $proc.StandardError.ReadToEndAsync()
  $path = $proc.StandardOutput.ReadToEnd().TrimEnd([char[]]"`r`n")
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0 -or -not [IO.Path]::IsPathRooted($path)) {
    throw "无法准备 Astra Gemini 数据目录。请先停服并检查目录权限。$($errorText.Result)"
  }
  $path
} finally {
  $proc.Dispose()
}
