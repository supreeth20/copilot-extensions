import { execFile as execFileCallback } from "node:child_process";
import { chmod, lstat } from "node:fs/promises";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

export async function securePrivatePath(path, directory = false) {
  await securePrivatePaths([{ path, directory }]);
}

export async function securePrivatePaths(paths) {
  for (const { path, directory = false } of paths) {
    const info = await lstat(path);
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) {
      throw new Error("Private storage must not be redirected");
    }
    if (process.platform !== "win32") await chmod(path, directory ? 0o700 : 0o600);
  }
  if (process.platform !== "win32" || !paths.length) return;
  await execFile("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
function Secure-Path($path, $directory) {
$acl = if ($directory) { [System.IO.Directory]::GetAccessControl($path) } else { [System.IO.File]::GetAccessControl($path) }
$acl.SetAccessRuleProtection($true, $false)
foreach ($accessRule in @($acl.Access)) { [void]$acl.RemoveAccessRuleSpecific($accessRule) }
$inheritance = if ($directory) {
  [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
} else { [System.Security.AccessControl.InheritanceFlags]::None }
$rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
  $sid, [System.Security.AccessControl.FileSystemRights]::FullControl,
  $inheritance,
  [System.Security.AccessControl.PropagationFlags]::None,
  [System.Security.AccessControl.AccessControlType]::Allow)
[void]$acl.AddAccessRule($rule)
if ($directory) { [System.IO.Directory]::SetAccessControl($path, $acl) } else { [System.IO.File]::SetAccessControl($path, $acl) }
$acl = if ($directory) { [System.IO.Directory]::GetAccessControl($path) } else { [System.IO.File]::GetAccessControl($path) }
$rules = @($acl.Access)
if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1) { throw 'Private storage ACL verification failed' }
$actualSid = $rules[0].IdentityReference.Translate([System.Security.Principal.SecurityIdentifier])
if (!$actualSid.Equals($sid) -or $rules[0].IsInherited -or
    $rules[0].AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
    ($rules[0].FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or
    $rules[0].InheritanceFlags -ne $rule.InheritanceFlags) {
  throw 'Private storage ACL verification failed'
}
}
${paths.map(({ path, directory }) => `Secure-Path '${path.replaceAll("'", "''")}' ${directory ? "$true" : "$false"}`).join("\n")}
`], { windowsHide: true });
}
