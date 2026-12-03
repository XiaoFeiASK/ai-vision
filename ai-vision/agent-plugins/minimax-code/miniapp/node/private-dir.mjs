import { execFile } from 'node:child_process';
import { join, win32 } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

// Windows PowerShell is included in supported Windows installations. The program
// is constant; directory and file names travel as data and never as shell code.
const protect = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:AIVISION_MINIMAX_PRIVATE_DIR
$directory = [IO.DirectoryInfo]::new($path)
if ([IO.DriveInfo]::new($directory.Root.FullName).DriveFormat -ne 'NTFS') { throw 'NTFS required' }
for ($parent = $directory; $null -ne $parent; $parent = $parent.Parent) {
  if (-not $parent.Exists -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe directory' }
}
$sidType = [Security.Principal.SecurityIdentifier]
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
$allow = [Security.AccessControl.AccessControlType]::Allow
$full = [Security.AccessControl.FileSystemRights]::FullControl
function PrivateDirectoryAcl($acl) {
  $rules = @($acl.GetAccessRules($true, $true, $sidType))
  return ($acl.AreAccessRulesProtected -and $acl.GetOwner($sidType).Value -eq $sid.Value -and
          $rules.Count -eq 1 -and $rules[0].IdentityReference.Value -eq $sid.Value -and
          $rules[0].AccessControlType -eq $allow -and $rules[0].FileSystemRights -eq $full -and
          $rules[0].InheritanceFlags -eq $inherit -and $rules[0].PropagationFlags -eq 'None')
}
if (-not (PrivateDirectoryAcl ($directory.GetAccessControl()))) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true, $false)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, $full, $inherit, 'None', $allow)
  $acl.AddAccessRule($rule)
  $directory.SetAccessControl($acl)
  if (-not (PrivateDirectoryAcl ($directory.GetAccessControl()))) { throw 'Directory DACL verification failed' }
}
foreach ($name in ([string]$env:AIVISION_MINIMAX_PRIVATE_FILES).Split(',', [StringSplitOptions]::RemoveEmptyEntries)) {
  $file = [IO.FileInfo]::new([IO.Path]::Combine($directory.FullName, $name))
  if (-not $file.Exists) { continue }
  if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe credential file' }
  $acl = $file.GetAccessControl()
  $owner = $acl.GetOwner($sidType).Value
  $rules = @($acl.GetAccessRules($true, $true, $sidType))
  if (($owner -ne $sid.Value -and $owner -ne 'S-1-5-32-544') -or $rules.Count -eq 0) { throw 'Unsafe credential owner or DACL' }
  foreach ($rule in $rules) {
    if ($rule.IdentityReference.Value -ne $sid.Value -or $rule.AccessControlType -ne $allow) { throw 'Unsafe credential DACL' }
  }
}
`;

export async function protectWindowsDir(path, credentialFiles = []) {
  if (process.platform !== 'win32') return;
  if (!win32.isAbsolute(path) || !/^[a-z]:\\/i.test(path) ||
      !credentialFiles.every(name => ['ingest.json', 'pending-binding.json'].includes(name))) {
    throw new Error('Invalid MiniMax binding directory or credential filename.');
  }
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !win32.isAbsolute(systemRoot)) throw new Error('Windows system directory unavailable.');
  try {
    await execute(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', protect],
      { env: { ...process.env, AIVISION_MINIMAX_PRIVATE_DIR: path, AIVISION_MINIMAX_PRIVATE_FILES: credentialFiles.join(',') },
        windowsHide: true, timeout: 15000 });
  } catch {
    throw new Error('Ant AI Vision requires a private NTFS directory owned by the current Windows user.');
  }
}
