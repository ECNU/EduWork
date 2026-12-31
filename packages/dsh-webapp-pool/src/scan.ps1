param(
  [int]$OwnPid = 0,
  [string]$OwnExecutable = ''
)

$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Test-LoopbackListener([string]$address) {
  $ip = $null
  if (-not [System.Net.IPAddress]::TryParse($address, [ref]$ip)) {
    return $false
  }
  if ($ip.IsIPv4MappedToIPv6) {
    $ip = $ip.MapToIPv4()
  }
  if ([System.Net.IPAddress]::IsLoopback($ip)) {
    return $true
  }
  if ($ip.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
    return $ip.Equals([System.Net.IPAddress]::Any)
  }
  if ($ip.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetworkV6) {
    return $ip.Equals([System.Net.IPAddress]::IPv6Any)
  }
  return $false
}

$windowsRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
$netstatPath = Join-Path $windowsRoot 'System32\netstat.exe'
if (-not (Test-Path -LiteralPath $netstatPath)) {
  throw 'netstat.exe not found'
}
$netstatLines = @(& $netstatPath -ano -p tcp)
if ($LASTEXITCODE -ne 0) {
  throw "netstat failed with exit code $LASTEXITCODE"
}

$connections = New-Object 'System.Collections.Generic.List[object]'
foreach ($line in $netstatLines) {
  $tokens = @($line.Trim() -split '\s+')
  if ($tokens.Count -lt 5 -or $tokens[0] -ne 'TCP') {
    continue
  }
  # A listening TCP socket has port 0 as its foreign port. This avoids
  # depending on the localized state column of netstat.
  if (-not ([string]$tokens[2]).EndsWith(':0')) {
    continue
  }
  $local = [string]$tokens[1]
  $address = ''
  $localPort = 0
  if ($local -match '^\[(.*)\]:(\d+)$') {
    $address = $matches[1]
    $localPort = [int]$matches[2]
  } elseif ($local -match '^(.+):(\d+)$') {
    $address = $matches[1]
    $localPort = [int]$matches[2]
  } else {
    continue
  }
  if ($localPort -le 0 -or -not (Test-LoopbackListener $address)) {
    continue
  }
  if ($tokens[-1] -notmatch '^\d+$') {
    continue
  }
  $connections.Add([pscustomobject]@{
    LocalAddress = $address
    LocalPort = $localPort
    OwningProcess = [int]$tokens[-1]
  })
}

$processById = @{}
foreach ($process in (Get-CimInstance Win32_Process -ErrorAction Stop)) {
  $processById[[int]$process.ProcessId] = $process
}

$groups = [ordered]@{}
foreach ($connection in $connections) {
  $ownerPid = [int]$connection.OwningProcess
  $port = [int]$connection.LocalPort
  if ($ownerPid -le 4 -or $port -le 0) {
    continue
  }
  if ($OwnPid -gt 0 -and $ownerPid -eq $OwnPid) {
    continue
  }
  $process = $processById[$ownerPid]
  if ($null -eq $process) {
    continue
  }
  if ([int]$process.SessionId -eq 0) {
    continue
  }
  $executable = [string]$process.ExecutablePath
  if ($OwnExecutable -and $executable -and $executable -ieq $OwnExecutable) {
    continue
  }
  $commandLine = [string]$process.CommandLine
  if ($commandLine -match '--remote-debugging-port(?:=|\s)' -or $commandLine -match '--type=(?:renderer|gpu-process|utility|zygote|broker|ppapi)\b') {
    continue
  }
  if (-not $executable) {
    continue
  }
  $key = '{0}:{1}' -f $ownerPid, $port
  if (-not $groups.Contains($key)) {
    $groups[$key] = [pscustomobject]@{
      pid = $ownerPid
      port = $port
      addresses = New-Object 'System.Collections.Generic.List[string]'
    }
  }
  if (-not $groups[$key].addresses.Contains([string]$connection.LocalAddress)) {
    $groups[$key].addresses.Add([string]$connection.LocalAddress)
  }
}

if ($groups.Count -eq 0) {
  [Console]::Out.Write('[]')
  exit 0
}

$cwdAvailable = $true
try {
  $source = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class WebAppProcessInfo
{
    const uint PROCESS_QUERY_INFORMATION = 0x0400;
    const uint PROCESS_VM_READ = 0x0010;
    const int ProcessBasicInformation = 0;
    const int ProcessWow64Information = 26;

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_BASIC_INFORMATION
    {
        public int ExitStatus;
        public IntPtr PebBaseAddress;
        public IntPtr AffinityMask;
        public int BasePriority;
        public IntPtr UniqueProcessId;
        public IntPtr InheritedFromUniqueProcessId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadProcessMemory(IntPtr process, IntPtr baseAddress, byte[] buffer, int size, out IntPtr bytesRead);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsWow64Process(IntPtr process, out bool wow64Process);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process, int infoClass, out PROCESS_BASIC_INFORMATION info, int infoLength, out int returnLength);

    [DllImport("ntdll.dll", EntryPoint = "NtQueryInformationProcess")]
    private static extern int NtQueryInformationPointer(IntPtr process, int infoClass, out IntPtr info, int infoLength, out int returnLength);

    public static bool TryGetCurrentDirectory(int processId, out string directory)
    {
        directory = null;
        if (processId <= 0) return false;
        IntPtr handle = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, processId);
        if (handle == IntPtr.Zero) return false;
        try
        {
            if (IntPtr.Size == 8)
            {
                bool wow64 = false;
                if (IsWow64Process(handle, out wow64) && wow64)
                    return TryGetWow64(handle, out directory);
            }
            bool is64 = IntPtr.Size == 8;
            PROCESS_BASIC_INFORMATION info;
            int returnLength;
            int status = NtQueryInformationProcess(handle, ProcessBasicInformation, out info, Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out returnLength);
            if (status != 0 || info.PebBaseAddress == IntPtr.Zero) return false;
            IntPtr parameters = ReadPointer(handle, IntPtr.Add(info.PebBaseAddress, is64 ? 0x20 : 0x10), is64);
            if (parameters == IntPtr.Zero) return false;
            IntPtr currentDirectory = IntPtr.Add(parameters, is64 ? 0x38 : 0x24);
            ushort length = ReadUInt16(handle, currentDirectory);
            if (length == 0 || length > 32766) return false;
            IntPtr buffer = ReadPointer(handle, IntPtr.Add(currentDirectory, is64 ? 8 : 4), is64);
            if (buffer == IntPtr.Zero) return false;
            byte[] bytes = ReadBytes(handle, buffer, length);
            if (bytes == null) return false;
            directory = Encoding.Unicode.GetString(bytes).TrimEnd('\0');
            return directory.Length > 0;
        }
        finally
        {
            CloseHandle(handle);
        }
    }

    private static bool TryGetWow64(IntPtr handle, out string directory)
    {
        directory = null;
        IntPtr peb32;
        int returnLength;
        int status = NtQueryInformationPointer(handle, ProcessWow64Information, out peb32, IntPtr.Size, out returnLength);
        if (status != 0 || peb32 == IntPtr.Zero) return false;
        IntPtr parameters = ReadPointer32(handle, IntPtr.Add(peb32, 0x10));
        if (parameters == IntPtr.Zero) return false;
        IntPtr currentDirectory = IntPtr.Add(parameters, 0x24);
        ushort length = ReadUInt16(handle, currentDirectory);
        if (length == 0 || length > 32766) return false;
        IntPtr buffer = ReadPointer32(handle, IntPtr.Add(currentDirectory, 4));
        if (buffer == IntPtr.Zero) return false;
        byte[] bytes = ReadBytes(handle, buffer, length);
        if (bytes == null) return false;
        directory = Encoding.Unicode.GetString(bytes).TrimEnd('\0');
        return directory.Length > 0;
    }

    private static byte[] ReadBytes(IntPtr handle, IntPtr address, int length)
    {
        byte[] buffer = new byte[length];
        IntPtr bytesRead;
        if (!ReadProcessMemory(handle, address, buffer, length, out bytesRead)) return null;
        if (bytesRead.ToInt64() != length) return null;
        return buffer;
    }

    private static IntPtr ReadPointer(IntPtr handle, IntPtr address, bool is64)
    {
        byte[] bytes = ReadBytes(handle, address, is64 ? 8 : 4);
        if (bytes == null) return IntPtr.Zero;
        return is64 ? new IntPtr(BitConverter.ToInt64(bytes, 0)) : new IntPtr(BitConverter.ToInt32(bytes, 0));
    }

    private static IntPtr ReadPointer32(IntPtr handle, IntPtr address)
    {
        byte[] bytes = ReadBytes(handle, address, 4);
        if (bytes == null) return IntPtr.Zero;
        return new IntPtr(BitConverter.ToInt32(bytes, 0));
    }

    private static ushort ReadUInt16(IntPtr handle, IntPtr address)
    {
        byte[] bytes = ReadBytes(handle, address, 2);
        if (bytes == null) return 0;
        return BitConverter.ToUInt16(bytes, 0);
    }
}
'@
  Add-Type -TypeDefinition $source -Language CSharp
}
catch {
  $cwdAvailable = $false
}

$cwdByPid = @{}
if ($cwdAvailable) {
  foreach ($ownerPid in @($groups.Values | ForEach-Object { $_.pid } | Sort-Object -Unique)) {
    $directory = ''
    try {
      $ignored = [WebAppProcessInfo]::TryGetCurrentDirectory([int]$ownerPid, [ref]$directory)
    }
    catch {
      $directory = ''
    }
    $cwdByPid[[int]$ownerPid] = [string]$directory
  }
}

function Test-FromDshSession([int]$processId) {
  $visited = @{}
  $process = $processById[[int]$processId]
  if ($null -eq $process) { return $false }
  # Start at the parent. A listener that happens to be part of DSH itself is
  # not evidence that a session launched it.
  $currentPid = [int]$process.ParentProcessId
  $depth = 0
  while ($currentPid -gt 0 -and $depth -lt 24 -and -not $visited.ContainsKey($currentPid)) {
    $visited[$currentPid] = $true
    $ancestor = $processById[$currentPid]
    if ($null -eq $ancestor) { break }
    $line = [string]$ancestor.CommandLine
    if ($line -match 'dsh-(?:subprocess-local|desktop-host|jobs-local|terminal-bash)') {
      return $true
    }
    $currentPid = [int]$ancestor.ParentProcessId
    $depth += 1
  }
  return $false
}

$fromSessionByPid = @{}
foreach ($ownerPid in @($groups.Values | ForEach-Object { $_.pid } | Sort-Object -Unique)) {
  $fromSessionByPid[[int]$ownerPid] = [bool](Test-FromDshSession ([int]$ownerPid))
}

$records = New-Object 'System.Collections.Generic.List[object]'
foreach ($group in $groups.Values) {
  $process = $processById[$group.pid]
  if ($null -eq $process) {
    continue
  }
  $records.Add([pscustomobject]@{
    pid = $group.pid
    port = $group.port
    addresses = @($group.addresses)
    processName = [string]$process.Name
    executablePath = [string]$process.ExecutablePath
    commandLine = [string]$process.CommandLine
    cwd = [string]$cwdByPid[$group.pid]
    parentPid = [int]$process.ParentProcessId
    fromSession = [bool]$fromSessionByPid[[int]$group.pid]
  })
}

$ordered = @($records | Sort-Object port, pid)
$json = ConvertTo-Json -InputObject $ordered -Depth 4 -Compress
[Console]::Out.Write($json)
