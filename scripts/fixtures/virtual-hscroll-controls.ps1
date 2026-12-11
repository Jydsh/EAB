param(
  [ValidateSet('listbox', 'treeview', 'listview', 'richedit')]
  [string]$Kind = 'listbox',
  [string]$Report = ''
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class EabFixtureProbe {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct SCROLLINFO {
    public uint cbSize; public uint fMask; public int nMin; public int nMax; public uint nPage;
    public int nPos; public int nTrackPos;
  }
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool GetScrollInfo(IntPtr hWnd, int nBar, ref SCROLLINFO lpsi);
  [DllImport("user32.dll")] public static extern bool GetScrollRange(IntPtr hWnd, int nBar, out int min, out int max);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
  public static string Describe(IntPtr hWnd) {
    long style = GetWindowLong(hWnd, -16) & 0xffffffffL;
    var si = new SCROLLINFO(); si.cbSize = (uint)Marshal.SizeOf(typeof(SCROLLINFO)); si.fMask = 0x17;
    bool info = GetScrollInfo(hWnd, 0, ref si);
    int min = 0, max = 0; bool range = GetScrollRange(hWnd, 0, out min, out max);
    RECT wr, cr; GetWindowRect(hWnd, out wr); GetClientRect(hWnd, out cr);
    return string.Format("style=0x{0:x} info={1} min={2} max={3} page={4} pos={5} range={6} rmin={7} rmax={8} window={9},{10},{11},{12} client={13},{14}",
      style, info, si.nMin, si.nMax, si.nPage, si.nPos, range, min, max,
      wr.Left, wr.Top, wr.Right, wr.Bottom, cr.Right, cr.Bottom);
  }
}
'@ -ErrorAction Stop

[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.Text = "EAB HScroll $Kind"
$form.ClientSize = New-Object System.Drawing.Size(780, 360)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedSingle'
$form.MaximizeBox = $false

$control = $null
if ($Kind -eq 'listbox') {
  $control = New-Object System.Windows.Forms.ListBox
  $control.HorizontalScrollbar = $true
  $control.HorizontalExtent = 4200
  for ($i = 1; $i -le 40; $i++) {
    [void]$control.Items.Add(("row {0:000} " -f $i) + ('x' * 320))
  }
}
elseif ($Kind -eq 'treeview') {
  $control = New-Object System.Windows.Forms.TreeView
  $control.Scrollable = $true
  $control.ShowLines = $true
  $root = $control.Nodes.Add('root')
  for ($i = 1; $i -le 30; $i++) {
    [void]$root.Nodes.Add(("node {0:000} " -f $i) + ('y' * 280))
  }
}
elseif ($Kind -eq 'richedit') {
  $control = New-Object System.Windows.Forms.RichTextBox
  $control.WordWrap = $false
  $control.ScrollBars = 'Both'
  $text = (("line 001 " + ('x' * 4200)) + "`r`n")
  $control.Text = $text + $text
}
else {
  $control = New-Object System.Windows.Forms.ListView
  $control.View = 'Details'
  $control.Scrollable = $true
  $control.FullRowSelect = $true
  for ($c = 1; $c -le 10; $c++) {
    [void]$control.Columns.Add("col$c", 180)
  }
  for ($i = 1; $i -le 30; $i++) {
    $item = New-Object System.Windows.Forms.ListViewItem(("item {0:000}" -f $i))
    for ($c = 1; $c -le 9; $c++) { [void]$item.SubItems.Add(('z' * 160)) }
    [void]$control.Items.Add($item)
  }
}

$control.Left = 10
$control.Top = 10
$control.Width = 760
$control.Height = 320
$form.Controls.Add($control)

$probeTimer = New-Object System.Windows.Forms.Timer
$probeTimer.Interval = 400
$probeTimer.Add_Tick({
  if (-not $Report) { return }
  try {
    $desc = [EabFixtureProbe]::Describe($control.Handle)
    Set-Content -LiteralPath $Report -Value $desc -Encoding UTF8
  } catch { }
})

$form.Add_Shown({
  $control.Focus()
  if ($Report) {
    $probeTimer.Start()
    try { Set-Content -LiteralPath $Report -Value ([EabFixtureProbe]::Describe($control.Handle)) -Encoding UTF8 } catch { }
  }
})
[void]$form.ShowDialog()
