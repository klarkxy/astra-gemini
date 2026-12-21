#Requires -Version 5.1
function Assert-BridgePort([int]$Port) {
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
  try {
    $listener.ExclusiveAddressUse = $true
    $listener.Start()
  } catch {
    throw "本机端口 $Port 已被占用或无法绑定。请退出其他 Astra 实例或释放端口后重试。"
  } finally { $listener.Stop() }
}

function Assert-BridgeAlive($Process, [int]$Port) {
  if ($Process.HasExited) {
    throw "服务提前退出（代码 $($Process.ExitCode)）。请检查端口 $Port、数据目录权限和配置后重试。"
  }
}

function Wait-BridgeReady($Process, [int]$Port, [string]$LaunchId, [int]$TimeoutMs = 15000) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($clock.ElapsedMilliseconds -lt $TimeoutMs) {
    Assert-BridgeAlive $Process $Port
    $request = [Net.HttpWebRequest]::Create("http://127.0.0.1:$Port/health")
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.KeepAlive = $false
    $request.Method = 'HEAD'
    $request.Headers['X-Astra-Ready'] = '1'
    $request.Timeout = [Math]::Max(1, [Math]::Min(500, [int]($TimeoutMs - $clock.ElapsedMilliseconds)))
    $response = $null
    try {
      $response = $request.GetResponse()
      if ($response.StatusCode -ne 200 -or !$LaunchId -or $response.Headers['X-Astra-Instance'] -cne $LaunchId) {
        throw "端口 $Port 的服务身份不符。请关闭占用端口的程序后重试。"
      }
      Assert-BridgeAlive $Process $Port
      return
    } catch [Net.WebException] {
      if ($_.Exception.Response) {
        $_.Exception.Response.Close()
        throw "端口 $Port 未返回可用控制台。请检查端口占用并修复安装文件。"
      }
    } finally { if ($response) { $response.Close() } }
    Start-Sleep -Milliseconds 100
  }
  throw "等待服务就绪超时。请检查端口 $Port、数据目录权限和安全软件后重试。"
}

if (-not ('AstraJob' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class AstraJob {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    public static SafeFileHandle Attach(IntPtr process) {
        var job = CreateJobObject(IntPtr.Zero, null);
        if (!job.IsInvalid && AssignProcessToJobObject(job, process)) return job;
        var error = new Win32Exception();
        job.Dispose();
        throw error;
    }
    public static void Stop(SafeFileHandle job) {
        if (!TerminateJobObject(job, 1)) throw new Win32Exception();
        job.Dispose();
    }
}
'@
}

function Start-BridgeProcess([Diagnostics.ProcessStartInfo]$StartInfo, [int]$Port, [int]$TimeoutMs = 15000) {
  $id = [Guid]::NewGuid().ToString('N')
  $StartInfo.EnvironmentVariables['ASTRA_LAUNCH_ID'] = $id
  $proc = [Diagnostics.Process]::Start($StartInfo)
  try {
    $job = [AstraJob]::Attach($proc.Handle)
  } catch {
    if (!$proc.HasExited) { $proc.Kill(); $proc.WaitForExit() }
    $proc.Dispose()
    throw "无法管理服务进程。请检查系统进程权限后重试。"
  }
  $service = @{ Process = $proc; Job = $job; LaunchId = $id }
  try {
    Wait-BridgeReady $proc $Port $id $TimeoutMs
    return $service
  } catch {
    Stop-BridgeProcess $service
    throw
  }
}

function Stop-BridgeProcess($Service) {
  [AstraJob]::Stop($Service.Job)
  $Service.Process.WaitForExit()
  $Service.Process.Dispose()
}
