/**
 * Windows Job Object 包装器。
 *
 * 目的：给插件工具 worker 加一层 OS 级限额——整个子进程树的内存上限、父进程退出时
 * 连子树一起回收。它不替代文件/网络沙箱，只补“单个 worker 能把主机内存吃光”
 * 和“父进程被 kill 后插件还活着”这两个洞。
 *
 * PowerShell 只做三件事：建 Job、把 node 子进程塞进去、原样转发 stdin/stdout/stderr。
 * 真正的插件代码仍然跑在 node worker 里，不在 PowerShell 里解释。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const WRAPPER = String.raw`$ErrorActionPreference = 'Stop'
$src = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

public static class EabJob {
  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr handle);

  public static bool SetLimits(IntPtr job, ulong memoryBytes, ulong cpuSeconds, uint processLimit) {
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    // PROCESS_MEMORY | JOB_MEMORY | JOB_TIME | ACTIVE_PROCESS | KILL_ON_JOB_CLOSE
    info.BasicLimitInformation.LimitFlags = 0x100 | 0x200 | 0x4 | 0x8 | 0x2000;
    info.BasicLimitInformation.PerJobUserTimeLimit = (long)(cpuSeconds * 10000000UL);
    info.BasicLimitInformation.ActiveProcessLimit = processLimit;
    info.ProcessMemoryLimit = (UIntPtr)memoryBytes;
    info.JobMemoryLimit = (UIntPtr)memoryBytes;
    uint size = (uint)Marshal.SizeOf(info);
    return SetInformationJobObject(job, 9, ref info, size);
  }

  public static Task PumpAsync(Stream input, Stream output) {
    return Task.Run(() => {
      try {
        var buffer = new byte[8192];
        int read;
        while ((read = input.Read(buffer, 0, buffer.Length)) > 0) {
          output.Write(buffer, 0, read);
          output.Flush();
        }
      } finally { try { output.Close(); } catch {} }
    });
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$memoryMb = [int]($env:EAB_JOB_MEMORY_MB -as [int])
if ($memoryMb -le 0) { $memoryMb = 768 }
$cpuSeconds = [int]($env:EAB_JOB_CPU_SECONDS -as [int])
if ($cpuSeconds -le 0) { $cpuSeconds = 300 }
$processLimit = [int]($env:EAB_JOB_PROCESS_LIMIT -as [int])
if ($processLimit -le 0) { $processLimit = 16 }
$exe = $env:EAB_JOB_CHILD_EXE
if (-not $exe) { throw 'EAB_JOB_CHILD_EXE missing' }
$childArgs = @($env:EAB_JOB_CHILD_ARGS -split ([char]31))

$job = [EabJob]::CreateJobObject([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { throw 'CreateJobObject failed' }
if (-not [EabJob]::SetLimits($job, [uint64]$memoryMb * 1MB, [uint64]$cpuSeconds, [uint32]$processLimit)) {
  throw 'SetInformationJobObject failed'
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $exe
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
$psi.Arguments = (($childArgs | ForEach-Object { '"' + ([string]$_).Replace('"', '\"') + '"' }) -join ' ')

$p = New-Object System.Diagnostics.Process
$p.StartInfo = $psi
[void]$p.Start()
if (-not [EabJob]::AssignProcessToJobObject($job, $p.Handle)) {
  throw 'AssignProcessToJobObject failed'
}

$stdout = [Console]::OpenStandardOutput()
$stderr = [Console]::OpenStandardError()
$stdinTask = [EabJob]::PumpAsync([Console]::OpenStandardInput(), $p.StandardInput.BaseStream)
$stdoutTask = $p.StandardOutput.BaseStream.CopyToAsync($stdout)
$stderrTask = $p.StandardError.BaseStream.CopyToAsync($stderr)
$p.WaitForExit()
$stdoutTask.Wait()
$stderrTask.Wait()
$code = $p.ExitCode
$p.Dispose()
[void][EabJob]::CloseHandle($job)
exit $code
`

let cachedPath: string | null = null

export function windowsJobWrapperPath(): string {
  if (cachedPath) return cachedPath
  const digest = createHash('sha256').update(WRAPPER).digest('hex').slice(0, 12)
  const dir = join(tmpdir(), 'eab-plugin-sandbox')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `windows-job-${digest}.ps1`)
  if (!existsSync(path)) writeFileSync(path, WRAPPER, 'utf8')
  cachedPath = path
  return path
}

export function windowsPowerShellPath(): string | null {
  const root = process.env.SystemRoot || 'C:\\Windows'
  const candidates = [
    join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    'powershell.exe',
  ]
  for (const candidate of candidates) {
    if (candidate === 'powershell.exe' || existsSync(candidate)) return candidate
  }
  return null
}
