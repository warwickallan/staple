# Update or comment on a Staple card as Marley: card.ps1 STA-n [-Status x] [-Comment "text"] [-Priority x]
# Paperclip only accepts this from a run of Marley's own, so wake once, then write. Never prints the key.
# Keep "todo" cards unassigned: an assigned one starts itself when Marley is woken.
param([Parameter(Mandatory)][ValidatePattern('^STA-\d+$')][string]$Card, [string]$Status, [string]$Comment, [string]$Priority)
$ErrorActionPreference='Stop'; $b='http://127.0.0.1:3100/api'; $ct='application/json; charset=utf-8'
$h=@{Authorization="Bearer $((Get-Content C:\Paperclip\Agents\Marley\claim-response.json -Raw | ConvertFrom-Json).token)"}
function Send($m,$u,$x){ Invoke-RestMethod -Method $m $u -Headers $h -ContentType $ct -Body ([Text.Encoding]::UTF8.GetBytes(($x|ConvertTo-Json))) }
$me=Invoke-RestMethod "$b/agents/me" -Headers $h
$run=Send Post "$b/agents/$($me.id)/wakeup" @{source='on_demand';triggerDetail='manual';reason="update $Card"}
if(-not $run.id){ throw "Paperclip did not start a run: $($run.status)" }
$h['X-Paperclip-Run-Id']=$run.id
if($Comment){ $null=Send Post "$b/issues/$Card/comments" @{body=$Comment} }
$p=@{}; if($Status){$p.status=$Status}; if($Priority){$p.priority=$Priority}
if($p.Count){ $null=Send Patch "$b/issues/$Card" $p }
$i=Invoke-RestMethod "$b/issues/$Card" -Headers $h; "$($i.identifier) $($i.status) $($i.priority)"
