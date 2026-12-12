# Windows PowerShell 5.1+. Invoke from the project root, in the agent's own sandbox.
# One call, one file. This helper never launches a shell or changes permissions.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Mailbox,
    [Parameter(Mandatory)][ValidateSet('brief','task','review')][string]$Kind,
    [string]$Task,
    [Parameter(Mandatory)][string]$Text,
    [switch]$Replace
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($PWD.Provider.Name -ne 'FileSystem' -or $Mailbox -cnotmatch '\A[0-9a-f]{8}\z') {
    throw 'Use an existing project directory and its eight-character mailbox ID.'
}
if ($Kind -eq 'brief') {
    if ($Task) { throw 'A brief has no task filename.' }
} elseif ($Task -cnotmatch '\A[0-9]{2,}-(codex|claude|gemini)-[a-z0-9][a-z0-9-]{0,39}\.md\z') {
    throw 'Expected a numbered task filename such as 01-claude-check.md.'
}
if ($Kind -ne 'brief' -and [decimal]($Task.Split('-')[0]) -gt 9007199254740991) {
    throw 'Task number exceeds the exact integer range.'
}
if ($Replace -and $Kind -eq 'task') { throw 'Tasks are immutable. Use a new number.' }
$Text = $Text.TrimStart([char]0xfeff)
if ([string]::IsNullOrWhiteSpace($Text) -or $Text.Contains([char]0)) { throw 'Empty or invalid content.' }
$utf8 = [System.Text.UTF8Encoding]::new($false, $true)
$bytes = $utf8.GetBytes($Text)
$limit = if ($Kind -eq 'task') { 1MB } else { 16KB }
if ($bytes.Length -gt $limit) { throw 'Content exceeds the ATHENA file limit.' }
function Assert-AthenaField([object]$Record, [string]$Field) {
    $value = $Record.PSObject.Properties[$Field]
    if (!$value -or $value.Name -cne $Field -or $value.Value -isnot [string] -or
        $value.Value.Trim().Length -lt 2 -or $value.Value.Length -gt 1000 -or $value.Value -match '[\x00-\x1f]') {
        throw "Expected a non-empty text field named $Field."
    }
}

if ($Kind -eq 'task') {
    # Never infer the end of a prompt from a reply marker. The caller supplies
    # the complete text in one argument. The engine validates the full protocol.
    if ($Text.Trim() -notmatch '\Astop:\s*true\z') {
        $parts = $Text -split '(?m)^---[ \t]*\r?\n', 2
        if ($parts.Length -ne 2 -or [string]::IsNullOrWhiteSpace($parts[1]) -or
            $parts[0] -notmatch '(?m)^model:[ \t]*\S' -or
            $parts[0] -notmatch '(?m)^effort:[ \t]*\S' -or $parts[0] -match '(?m)^\s*stop:') {
            throw 'Provide a complete task header, --- and prompt, or stop: true alone.'
        }
    }
} else {
    $json = $Text.Trim()
    if (!$json.StartsWith('{') -or !$json.EndsWith('}')) { throw 'Expected a complete JSON object.' }
    try { $data = ConvertFrom-Json -InputObject $json -ErrorAction Stop }
    catch { throw 'Incomplete or invalid JSON.' }
    if ($Kind -eq 'brief') {
        foreach ($field in 'objective','limits','acceptance','integrator') { Assert-AthenaField $data $field }
        if ($data.integrator -cne 'coordinator') { throw 'The integrator must be coordinator.' }
    } else {
        foreach ($field in 'attempt','sha256','verdict','decision') { Assert-AthenaField $data $field }
        if ($data.attempt -cnotmatch '\A[0-9a-f]{24}\z' -or $data.sha256 -cnotmatch '\A[0-9a-f]{64}\z' -or
            $data.verdict -cnotin @('accept','reject','conflict')) { throw 'Invalid review identity or verdict.' }
        if ($data.verdict -ne 'conflict') { Assert-AthenaField $data 'verification' }
        if ($data.PSObject.Properties['discriminatingTest']) { Assert-AthenaField $data 'discriminatingTest' }
    }
}

# Check existing directories, reject reparse points, and accept no user paths.
function Assert-AthenaEntry([string]$Entry, [bool]$Directory) {
    $a = [System.IO.File]::GetAttributes($Entry)
    if (($a -band [System.IO.FileAttributes]::ReparsePoint) -or
        [bool]($a -band [System.IO.FileAttributes]::Directory) -ne $Directory) {
        throw 'Expected a regular ATHENA entry, without links.'
    }
}
$root = $PWD.ProviderPath
for ($ancestor = [IO.DirectoryInfo]::new($root); $null -ne $ancestor; $ancestor = $ancestor.Parent) {
    Assert-AthenaEntry $ancestor.FullName $true
}
foreach ($component in @('.athena','orchestrator',$Mailbox)) {
    $root = [System.IO.Path]::Combine($root,$component)
    Assert-AthenaEntry $root $true
}
Assert-AthenaEntry ([System.IO.Path]::Combine($root,'state.json')) $false
$folder = $root
$name = 'brief.json'
if ($Kind -ne 'brief') {
    $folder = [System.IO.Path]::Combine($root,($Kind.ToLowerInvariant() + 's'))
    Assert-AthenaEntry $folder $true
    $name = if ($Kind -eq 'review') { $Task + '.json' } else { $Task }
}
$target = [System.IO.Path]::Combine($folder,$name)
$temp = [System.IO.Path]::Combine($folder,('.publish-' + [Guid]::NewGuid().ToString('N') + '.tmp'))
$owned = $false
if ($Replace) { Assert-AthenaEntry $target $false }
try {
    $stream = [System.IO.File]::Open($temp,[System.IO.FileMode]::CreateNew,[System.IO.FileAccess]::Write,[System.IO.FileShare]::None)
    $owned = $true
    try {
        $stream.Write($bytes,0,$bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
    if ($Replace) {
        Assert-AthenaEntry $target $false
        [System.IO.File]::Replace($temp,$target,[System.Management.Automation.Language.NullString]::Value)
    } else {
        # The destination must be absent, even if a concurrent publisher won the race.
        [System.IO.File]::Move($temp,$target)
    }
    $owned = $false
    Write-Output ("Published {0} in {1} ({2} bytes)" -f $name,$Mailbox,$bytes.Length)
} catch [System.UnauthorizedAccessException] {
    throw 'Access denied. Check the project and mailbox permissions with the user.'
} finally {
    if ($owned) { [System.IO.File]::Delete($temp) }
}
