# Loopy Herdr timeline. Leave Codex unchanged outside Herdr.
if ($env:HC_TERMINAL_ID -and $env:HC_TERMINAL_SOCKET -and
    (Get-Command codex -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name) -eq 'codex.exe') {
    function global:codex {
        if ($MyInvocation.ExpectingInput) {
            $input | codex.exe @args
        } elseif (($args.Count -eq 0 -or $args[0] -in 'resume', 'fork') -and
            $args -notcontains '--no-alt-screen') {
            codex.exe --no-alt-screen @args
        } else {
            codex.exe @args
        }
    }
}
