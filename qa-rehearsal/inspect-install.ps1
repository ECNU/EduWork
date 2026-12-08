$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {throw 'Hosted test runner required'}
$qa = Join-Path $env:RUNNER_TEMP 'transition-qa'
$localProduct = Join-Path $env:LOCALAPPDATA 'EduWork'
$installed = Join-Path $env:LOCALAPPDATA 'Programs/EduWork/eduwork'
$roots = @($qa, $localProduct, $installed)
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;
public class RehearsalWindows {
  private delegate bool CB(IntPtr w, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(CB cb, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, CB cb, IntPtr p);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w,out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr w,uint msg,IntPtr size,StringBuilder result,uint flags,uint timeout,out IntPtr returned);
  static string Text(IntPtr w) { var s=new StringBuilder(260); IntPtr r; SendMessageTimeout(w,13,(IntPtr)260,s,2,180,out r);return s.ToString(); }
  public static string[] For(uint pid) {
    var rows=new List<string>();
    EnumWindows((w,p)=>{uint owner;GetWindowThreadProcessId(w,out owner);
      if(owner==pid && IsWindowVisible(w)) {
        rows.Add("WINDOW "+Text(w)); EnumChildWindows(w,(c,x)=>{if(rows.Count<50 && IsWindowVisible(c)){var text=Text(c);if(text.Length>0)rows.Add(text);}return rows.Count<50;},IntPtr.Zero);
      }
      return true;
    },IntPtr.Zero);return rows.ToArray();
  }
}
'@
$rows = foreach ($pr in Get-CimInstance Win32_Process) {
  if (!$pr.ExecutablePath) { continue }
  if (!($roots | Where-Object {$pr.ExecutablePath.StartsWith($_+'\',[StringComparison]::OrdinalIgnoreCase)})) {continue}
  [pscustomobject]@{name=$pr.Name;pid=$pr.ProcessId;parent=$pr.ParentProcessId;exe=$pr.ExecutablePath;visibleWindowLabels=@([RehearsalWindows]::For($pr.ProcessId))}
}
$manifest = Get-Content "$qa/windows-upgrade-full/EduWork/RELEASE-MANIFEST.json" -Raw | ConvertFrom-Json
$deep = foreach ($f in $manifest.files | Where-Object { $_.path -match 'verymath/' } | Sort-Object { $_.path.Length } -Descending | Select-Object -First 5) {
  $p = Join-Path $installed $f.path
  [pscustomobject]@{relative=$f.path;length=$p.Length;present=[IO.File]::Exists($p)}
}
[pscustomobject]@{utc=[DateTime]::UtcNow;processes=@($rows);installedIdentity=(Test-Path "$installed/resources/app/eduwork.desktop.json");hasIntent=(Test-Path "$localProduct/eduwork.portable-migration.json");hasReceipt=(Test-Path "$localProduct/eduwork/.eduwork-migration.json");longPaths=(Get-ItemProperty 'HKLM:/SYSTEM/CurrentControlSet/Control/FileSystem').LongPathsEnabled;sampleFiles=@($deep)} | ConvertTo-Json -Depth 5
