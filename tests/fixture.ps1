Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = 'DSH WinUI Fixture'
$form.Width = 460
$form.Height = 260
$form.StartPosition = 'CenterScreen'

$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = 'fixtureInput'
$tb.Location = New-Object System.Drawing.Point(20, 24)
$tb.Width = 380
$tb.Height = 28
$form.Controls.Add($tb)

$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'fixtureButton'
$btn.Text = '提交测试'
$btn.Location = New-Object System.Drawing.Point(20, 70)
$btn.Width = 140
$btn.Height = 34
$form.Controls.Add($btn)

$lbl = New-Object System.Windows.Forms.Label
$lbl.Name = 'fixtureLabel'
$lbl.Text = 'idle'
$lbl.Location = New-Object System.Drawing.Point(20, 120)
$lbl.Width = 380
$lbl.Height = 28
$form.Controls.Add($lbl)

$btn.Add_Click({
    $lbl.Text = 'clicked'
    $script:clickCount = $script:clickCount + 1
})

$tb.Add_KeyUp({
    param($sender, $e)
    if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Escape) { $lbl.Text = 'escape-seen' }
})

[void]$form.ShowDialog()
