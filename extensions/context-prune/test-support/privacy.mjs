import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

export async function assertPrivatePath(path, directory = false) {
  if (process.platform !== "win32") {
    assert.equal((await stat(path)).mode & 0o777, directory ? 0o700 : 0o600);
    return;
  }
  const literal = `'${path.replaceAll("'", "''")}'`;
  const { stdout } = await execFile("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [System.IO.${directory ? "Directory" : "File"}]::GetAccessControl(${literal})
$rules = @($acl.Access | ForEach-Object {
  [pscustomobject]@{
    sid = $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
    rights = $_.FileSystemRights.ToString()
    access = $_.AccessControlType.ToString()
    inheritance = $_.InheritanceFlags.ToString()
    inherited = $_.IsInherited
  }
})
[pscustomobject]@{ sid = $sid.Value; protected = $acl.AreAccessRulesProtected; rules = $rules } | ConvertTo-Json -Compress -Depth 4
`], { windowsHide: true });
  const acl = JSON.parse(stdout);
  assert.equal(acl.protected, true);
  assert.equal(acl.rules.length, 1);
  assert.equal(acl.rules[0].sid, acl.sid);
  assert.equal(acl.rules[0].access, "Allow");
  assert.equal(acl.rules[0].inherited, false);
  assert.match(acl.rules[0].rights, /FullControl/);
  if (directory) {
    assert.match(acl.rules[0].inheritance, /ContainerInherit/);
    assert.match(acl.rules[0].inheritance, /ObjectInherit/);
  } else {
    assert.equal(acl.rules[0].inheritance, "None");
  }
}
