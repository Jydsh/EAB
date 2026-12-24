param([switch]$AsHost)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# ── D359 常驻宿主 ───────────────────────────────────────────────────
# 以前每条动作现起一次 pwsh，光「启动 + Add-Type 现场编译 C# + 装 UIA」就 3.7s。
# -AsHost 时同一个进程反复接动作（stdin/stdout 一行一 JSON，协议和虚拟桌面宿主一致），
# Reply 改成抛内部信号把回包交给主循环，不再 exit；一次性 CLI 模式保持原样，排障和回归还要它。
class EabHostReply : System.Exception {
  [string]$Json
  EabHostReply([string]$json) { $this.Json = $json }
}

$script:HostMode = [bool]$AsHost
$script:EabReady = $false

function Reply($payload) {
  $json = $payload | ConvertTo-Json -Depth 8 -Compress
  if ($script:HostMode) { throw [EabHostReply]::new($json) }
  $json
  exit 0
}

# 一次性初始化：现场编译的 C# 类型与 UIA 组装只做一遍。宿主里这也是最贵的一段。
function Initialize-EabComputer {
  if ($script:EabReady) { return }

  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public class EabWin {
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out System.Drawing.Point point);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  // SetForegroundWindow 在「调用方不是前台进程」时会被系统拒绝，SwitchToThisWindow 限制更松。
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  // 独立桌面里的窗口在跨桌面查询 IsWindowVisible 时可能恒为 false；
  // 判断目标是否还存在只能用 IsWindow，不能拿“可见”当“还活着”。
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  // 必须走 W 版：PostMessageA 会把 WM_CHAR 的 wParam 按 ANSI 再翻一次，中文过去全是乱码
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "PostMessageW")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  // 坐标空间必须统一：UIA 的 BoundingRectangle、截图、SetCursorPos 全是物理像素，
  // 进程不声明 DPI 感知的话 GetWindowRect/GetCursorPos 会被系统按缩放比虚拟化（125% → 0.8），
  // 于是「坐标点击」和「控件坐标」差一截，点歪。
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

  // SendInput + KEYEVENTF_UNICODE：按字符直发 WM_CHAR，不碰剪贴板、不依赖输入法。
  // 之前 type 走「写剪贴板 + ctrl+v」，会短暂占用用户的剪贴板（图片内容还会被清掉），
  // 而且遇到禁用粘贴的输入框就整段丢失。
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT { public uint type; public INPUTUNION u; }

  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  const uint INPUT_KEYBOARD = 1;
  const uint KEYEVENTF_KEYUP2 = 0x0002;
  const uint KEYEVENTF_UNICODE2 = 0x0004;

  public static void SendUnicode(string text) {
    if (string.IsNullOrEmpty(text)) return;
    int size = Marshal.SizeOf(typeof(INPUT));
    foreach (char ch in text) {
      if (ch == '\r') continue;
      ushort vk = 0;
      ushort scan = 0;
      uint extra = 0;
      if (ch == '\n') { vk = 0x0D; }
      else if (ch == '\t') { vk = 0x09; }
      else { scan = ch; extra = KEYEVENTF_UNICODE2; }
      INPUT[] pair = new INPUT[2];
      pair[0].type = INPUT_KEYBOARD;
      pair[0].u.ki.wVk = vk;
      pair[0].u.ki.wScan = scan;
      pair[0].u.ki.dwFlags = extra;
      pair[1].type = INPUT_KEYBOARD;
      pair[1].u.ki.wVk = vk;
      pair[1].u.ki.wScan = scan;
      pair[1].u.ki.dwFlags = extra | KEYEVENTF_KEYUP2;
      SendInput(2, pair, size);
      System.Threading.Thread.Sleep(2);
    }
  }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extraData);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint command);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hWnd);

  // 按进程主窗口枚举会漏掉「一个进程多个窗口」和对话框（保存框、确认框都不是主窗口）。
  // 这里直接用 EnumWindows 把所有可见且有标题的顶层窗口都收进来。
  public static IntPtr[] TopWindows() {
    System.Collections.Generic.List<IntPtr> found = new System.Collections.Generic.List<IntPtr>();
    EnumWindows(delegate(IntPtr hWnd, IntPtr extra) {
      if (!IsWindowVisible(hWnd)) return true;
      if (GetWindow(hWnd, 4) != IntPtr.Zero) return true; // GW_OWNER：跳过工具窗/属主弹窗
      StringBuilder title = new StringBuilder(256);
      if (GetWindowText(hWnd, title, 256) <= 0) return true;
      found.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }

  // ── 独立桌面（P2）：CreateDesktop 出来的隐藏桌面 ─────────────────────
  // 关键约束（实测）：跨桌面读控件树、PrintWindow 截图都直接可用，不需要 SetThreadDesktop
  // （pwsh 主线程调它必报 ERROR_BUSY）；键盘鼠标的 SendInput 只送「当前输入桌面」，
  // 所以隐藏桌面上一切输入都要走 PostMessage(WM_CHAR / WM_LBUTTON*)。
  public const uint DESKTOP_ALL2 = 0x000F01FF;
  public const uint GENERIC_ALL2 = 0x10000000;

  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateDesktopW(string name, string device, IntPtr devmode, int flags, uint access, IntPtr sa);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr OpenDesktopW(string name, int flags, bool inherit, uint access);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool CloseDesktop(IntPtr hDesk);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool EnumDesktopWindows(IntPtr hDesk, EnumWindowsProc callback, IntPtr extra);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc callback, IntPtr extra);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetClassName(IntPtr hWnd, StringBuilder name, int max);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool ScreenToClient(IntPtr hWnd, ref System.Drawing.Point point);
  [DllImport("user32.dll")]
  static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string reserved; public string desktop; public string title;
    public int x, y, xSize, ySize, xChars, yChars, fill; public int flags;
    public short show; public short reserved2; public IntPtr reservedPtr, stdIn, stdOut, stdErr;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr process, thread; public int pid, tid; }

  // 桌面名重复时 CreateDesktop 会返回「已存在」的失败，这里按「先 Open 再 Create」的语义做，
  // 并且错误信息要带上 Win32 码，方便上层判断是权限问题还是名字问题。
  public static IntPtr EnsureDesktop(string name, out string error) {
    var h = OpenDesktopW(name, 0, false, GENERIC_ALL2);
    if (h != IntPtr.Zero) { error = ""; return h; }
    h = CreateDesktopW(name, null, IntPtr.Zero, 0, GENERIC_ALL2, IntPtr.Zero);
    if (h == IntPtr.Zero) { error = "CreateDesktop err=" + Marshal.GetLastWin32Error(); return IntPtr.Zero; }
    error = "";
    return h;
  }

  public static IntPtr OpenDesktop(string name) {
    return OpenDesktopW(name, 0, false, GENERIC_ALL2);
  }

  public static void ReleaseDesktop(IntPtr h) {
    if (h != IntPtr.Zero) CloseDesktop(h);
  }

  // 某个桌面上的可见顶层窗口（和 TopWindows 同一套过滤口径）
  public static IntPtr[] DesktopTopWindows(IntPtr hDesk) {
    System.Collections.Generic.List<IntPtr> found = new System.Collections.Generic.List<IntPtr>();
    if (hDesk == IntPtr.Zero) return found.ToArray();
    EnumDesktopWindows(hDesk, delegate(IntPtr hWnd, IntPtr extra) {
      if (!IsWindowVisible(hWnd)) return true;
      if (GetWindow(hWnd, 4) != IntPtr.Zero) return true;
      StringBuilder title = new StringBuilder(256);
      if (GetWindowText(hWnd, title, 256) <= 0) return true;
      found.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }

  // 对话框（保存框、确认框、字体框）都带 GW_OWNER，上面两个枚举会跳过它们——
  // 于是「点了菜单、弹窗明明出来了」却报告没窗口。这里专门把有属主的可见弹窗捞出来，
  // 弹窗是把主窗口置灰的模态窗，是任务推进的关键一步，不能看不见。
  // 同时排掉工具窗口（WS_EX_TOOLWINDOW / WS_EX_NOACTIVATE）和输入法语言栏这类噪音。
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
  static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int index);

  public static IntPtr[] PopupWindows(IntPtr hDesk) {
    System.Collections.Generic.List<IntPtr> found = new System.Collections.Generic.List<IntPtr>();
    EnumWindowsProc callback = delegate(IntPtr hWnd, IntPtr extra) {
      if (!IsWindowVisible(hWnd)) return true;
      if (GetWindow(hWnd, 4) == IntPtr.Zero) return true;
      long ex = GetWindowLongPtr(hWnd, -20).ToInt64(); // GWL_EXSTYLE
      if ((ex & 0x00000080L) != 0) return true; // WS_EX_TOOLWINDOW
      if ((ex & 0x08000000L) != 0) return true; // WS_EX_NOACTIVATE
      StringBuilder title = new StringBuilder(256);
      if (GetWindowText(hWnd, title, 256) <= 0) return true;
      if (title.ToString().IndexOf("FloatingLangBar", StringComparison.OrdinalIgnoreCase) >= 0) return true;
      found.Add(hWnd);
      return true;
    };
    if (hDesk == IntPtr.Zero) EnumWindows(callback, IntPtr.Zero);
    else EnumDesktopWindows(hDesk, callback, IntPtr.Zero);
    return found.ToArray();
  }

  public static bool IsEnabled(IntPtr hWnd) { return IsWindowEnabled(hWnd); }

  // 在指定桌面上起进程：STARTUPINFO.lpDesktop 填桌面名，同窗口站内直接生效
  public static int LaunchOnDesktop(string desktop, string exe, string args, out string error) {
    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.desktop = desktop;
    PROCESS_INFORMATION pi;
    var cmd = new StringBuilder("\"" + exe + "\"" + (string.IsNullOrEmpty(args) ? "" : " " + args));
    if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x08000000 /*CREATE_NO_WINDOW*/, IntPtr.Zero, null, ref si, out pi)) {
      error = "CreateProcess err=" + Marshal.GetLastWin32Error();
      return 0;
    }
    error = "";
    return pi.pid;
  }

  // 隐藏桌面上的文字输入：逐字 WM_CHAR，不依赖焦点，中文也能进
  public static int PostChars(IntPtr hWnd, string text) {
    int sent = 0;
    foreach (char ch in text) {
      if (ch == '\r') continue;
      int code = ch == '\n' ? 13 : (int)ch;
      if (PostMessage(hWnd, 0x0102, new IntPtr(code), new IntPtr(1))) sent++;
    }
    return sent;
  }

  // 隐藏桌面上的鼠标：屏幕坐标 → 客户区坐标，再投递按键消息
  public static bool PostMouseClick(IntPtr hWnd, int screenX, int screenY, string button, int count) {
    if (hWnd == IntPtr.Zero) return false;
    var pt = new System.Drawing.Point(screenX, screenY);
    if (!ScreenToClient(hWnd, ref pt)) return false;
    int lParam = ((pt.Y & 0xFFFF) << 16) | (pt.X & 0xFFFF);
    uint down = 0x0201, up = 0x0202;
    if (button == "right") { down = 0x0204; up = 0x0205; }
    else if (button == "middle") { down = 0x0207; up = 0x0208; }
    int times = Math.Max(1, Math.Min(3, count));
    for (int i = 0; i < times; i++) {
      PostMessage(hWnd, down, new IntPtr(1), new IntPtr(lParam));
      System.Threading.Thread.Sleep(30);
      PostMessage(hWnd, up, IntPtr.Zero, new IntPtr(lParam));
      if (i < times - 1) System.Threading.Thread.Sleep(60);
    }
    return true;
  }

  public static IntPtr FindChildOfClass(IntPtr parent, string className) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(parent, delegate(IntPtr h, IntPtr extra) {
      var name = new StringBuilder(256);
      GetClassName(h, name, 256);
      if (string.Equals(name.ToString(), className, StringComparison.OrdinalIgnoreCase)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  public static bool CaptureWindow(IntPtr hWnd, IntPtr hdc) {
    return PrintWindow(hWnd, hdc, 2 /*PW_RENDERFULLCONTENT*/);
  }

  // ── 经典菜单栏（HMENU）─────────────────────────────────────────────
  // 记事本/经典 Win32 应用的菜单栏不是 UIA 元素（axSnapshot 里根本看不到「文件 编辑」），
  // 但 GetMenu 能拿到完整菜单树，WM_COMMAND 能直接触发命令：不点坐标、不抢焦点，
  // 前台和独立桌面上都成立。Office/新版资源管理器这类自绘菜单 GetMenu 返回 0，走别的路。
  [DllImport("user32.dll")] static extern IntPtr GetMenu(IntPtr hWnd);
  [DllImport("user32.dll")] static extern int GetMenuItemCount(IntPtr hMenu);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetMenuStringW(IntPtr hMenu, uint item, StringBuilder text, int max, uint flags);
  [DllImport("user32.dll")] static extern uint GetMenuItemID(IntPtr hMenu, int pos);
  [DllImport("user32.dll")] static extern IntPtr GetSubMenu(IntPtr hMenu, int pos);
  [DllImport("user32.dll")] static extern uint GetMenuState(IntPtr hMenu, uint item, uint flags);

  const uint MF_BYPOSITION2 = 0x00000400;
  const uint MF_GRAYED2 = 0x00000001;
  const uint MF_DISABLED2 = 0x00000002;
  const uint MF_SEPARATOR2 = 0x00000800;

  // 返回 JSON 形状的菜单树（PSConvertFromJSON 直接可读），只展开两层：菜单栏项 + 下拉项
  public static string MenuTreeJson(IntPtr hWnd) {
    var root = GetMenu(hWnd);
    if (root == IntPtr.Zero) return "[]";
    var sb = new StringBuilder();
    sb.Append("[");
    int barCount = GetMenuItemCount(root);
    for (int i = 0; i < barCount; i++) {
      var label = MenuLabel(root, i);
      var sub = GetSubMenu(root, i);
      if (i > 0) sb.Append(",");
      sb.Append("{");
      sb.Append("\"index\":").Append(i);
      sb.Append(",\"label\":").Append(JsonStr(label));
      sb.Append(",\"items\":[");
      if (sub != IntPtr.Zero) {
        int count = GetMenuItemCount(sub);
        bool first = true;
        for (int j = 0; j < count; j++) {
          uint state = GetMenuState(sub, (uint)j, MF_BYPOSITION2);
          if ((state & MF_SEPARATOR2) != 0) continue;
          var text = MenuLabel(sub, j);
          uint id = GetMenuItemID(sub, j);
          if (!first) sb.Append(",");
          first = false;
          sb.Append("{");
          sb.Append("\"index\":").Append(j);
          sb.Append(",\"text\":").Append(JsonStr(text));
          sb.Append(",\"command\":").Append(JsonStr(CleanLabel(text)));
          sb.Append(",\"shortcut\":").Append(JsonStr(ShortcutOf(text)));
          sb.Append(",\"id\":").Append(id);
          sb.Append(",\"enabled\":").Append(((state & (MF_GRAYED2 | MF_DISABLED2)) == 0) ? "true" : "false");
          sb.Append(",\"submenu\":").Append(GetSubMenu(sub, j) != IntPtr.Zero ? "true" : "false");
          sb.Append("}");
        }
      }
      sb.Append("]}");
    }
    sb.Append("]");
    return sb.ToString();
  }

  // 按「菜单/命令」路径找菜单项 id；找不到返回 0，并给出可选命令列表
  public static uint ResolveMenuCommand(IntPtr hWnd, string barName, string commandText, out string detail) {
    detail = "";
    var root = GetMenu(hWnd);
    if (root == IntPtr.Zero) { detail = "no-menu"; return 0; }
    int barCount = GetMenuItemCount(root);
    int barIndex = -1;
    var barWanted = Normalize(barName);
    for (int i = 0; i < barCount; i++) {
      var label = CleanLabel(MenuLabel(root, i));
      if (barWanted.Length == 0 || Normalize(label) == barWanted || Normalize(label).Contains(barWanted)) { barIndex = i; break; }
    }
    if (barIndex < 0) { detail = "no-bar"; return 0; }
    var sub = GetSubMenu(root, barIndex);
    if (sub == IntPtr.Zero) { detail = "no-submenu"; return 0; }
    var wanted = Normalize(commandText);
    var available = new StringBuilder();
    int count = GetMenuItemCount(sub);
    for (int j = 0; j < count; j++) {
      uint state = GetMenuState(sub, (uint)j, MF_BYPOSITION2);
      if ((state & MF_SEPARATOR2) != 0) continue;
      var text = MenuLabel(sub, j);
      var clean = CleanLabel(text);
      if (available.Length > 0) available.Append("、");
      available.Append(clean);
      if (wanted.Length > 0 && (Normalize(clean) == wanted || Normalize(clean).Contains(wanted) || wanted.Contains(Normalize(clean)))) {
        var id = GetMenuItemID(sub, j);
        if (id == 0xFFFFFFFF) { detail = "submenu:" + clean; return 0; }
        if ((state & (MF_GRAYED2 | MF_DISABLED2)) != 0) { detail = "disabled:" + clean; return 0; }
        detail = "";
        return id;
      }
    }
    detail = "no-command:" + available.ToString();
    return 0;
  }

  static string MenuLabel(IntPtr hMenu, int index) {
    var sb = new StringBuilder(256);
    int len = GetMenuStringW(hMenu, (uint)index, sb, 256, MF_BYPOSITION2);
    return len <= 0 ? "" : sb.ToString();
  }

  // '自动换行(&W)' → '自动换行'；'字体(&F)...' → '字体...'
  static string CleanLabel(string raw) {
    if (string.IsNullOrEmpty(raw)) return "";
    var sb = new StringBuilder();
    int depth = 0;
    foreach (char ch in raw) {
      if (ch == '&') continue;
      if (ch == '(') { depth++; continue; }
      if (ch == ')') { if (depth > 0) depth--; continue; }
      if (depth > 0) continue;
      if (ch == '\t') break;
      sb.Append(ch);
    }
    return sb.ToString().Trim();
  }

  // '撤消(&U)\tCtrl+Z' → 'Ctrl+Z'
  static string ShortcutOf(string raw) {
    if (string.IsNullOrEmpty(raw)) return "";
    int tab = raw.IndexOf('\t');
    return tab >= 0 ? raw.Substring(tab + 1).Trim() : "";
  }

  // 比较用：去空白、去省略号、小写
  static string Normalize(string raw) {
    if (string.IsNullOrEmpty(raw)) return "";
    var sb = new StringBuilder();
    foreach (char ch in CleanLabel(raw)) {
      if (char.IsWhiteSpace(ch) || ch == '.' || ch == '…' || ch == '。') continue;
      sb.Append(char.ToLowerInvariant(ch));
    }
    return sb.ToString();
  }

  static string JsonStr(string raw) {
    if (raw == null) return "\"\"";
    var sb = new StringBuilder("\"");
    foreach (char ch in raw) {
      if (ch == '"' || ch == '\\') sb.Append('\\').Append(ch);
      else if (ch == '\n') sb.Append("\\n");
      else if (ch == '\r') sb.Append("\\r");
      else if (ch == '\t') sb.Append("\\t");
      else sb.Append(ch);
    }
    sb.Append("\"");
    return sb.ToString();
  }
}
'@ -ReferencedAssemblies System.Drawing

  # 尽早声明 DPI 感知：之后窗口矩形 / 光标 / 鼠标坐标都是物理像素，和 UIA、截图同一坐标空间。
  try { [void][EabWin]::SetProcessDPIAware() } catch { }

  # UIA 装配也从动作体里提上来，宿主内只装一次（这是原来第二个固定开销）。
  $script:UiaOk = $false
  try {
    Add-Type -AssemblyName WindowsBase
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $script:AE = [System.Windows.Automation.AutomationElement]
    $script:TScope = [System.Windows.Automation.TreeScope]
    $script:UiaOk = $true
  } catch {
    $script:UiaOk = $false
  }
  $script:AxCacheDir = Join-Path $env:LOCALAPPDATA 'EAB\ax-cache'

  $script:EabReady = $true
}

# 单次动作：一次请求一个作用域；动作函数留在里面（重定义成本微秒级，换来的是一份源码不用拆两处）。
function Invoke-EabComputerRequest($request) {
  $action = [string]$request.action

  # ── 独立桌面（P2）：desktop=isolated 时，窗口枚举 / 输入 / 截图全部落到隐藏桌面 ──
  # 实测约束：跨桌面读 UIA、PrintWindow 都直接可用（不需要 SetThreadDesktop，pwsh 主线程调它必报 170）；
  # SendInput 只会送到「当前输入桌面」，所以隐藏桌面上的输入一律走 PostMessage。
  $script:Isolated = ([string]$request.desktop).Trim().ToLowerInvariant() -eq 'isolated'
  $script:VdName = ([string]$request.desktopName).Trim()
  if (-not $script:VdName) { $script:VdName = 'EAB-Agent-VD' }
  $script:VdHandle = [IntPtr]::Zero
  $script:VdError = ''

  function Get-VdHandle([bool]$create) {
    if ($script:VdHandle -ne [IntPtr]::Zero) { return $script:VdHandle }
    $err = ''
    if ($create) { $handle = [EabWin]::EnsureDesktop($script:VdName, [ref]$err) }
    else { $handle = [EabWin]::OpenDesktop($script:VdName) }
    if ($handle -eq [IntPtr]::Zero) {
      if ($err) { $script:VdError = "独立桌面「$($script:VdName)」打不开：$err" }
      else { $script:VdError = "独立桌面「$($script:VdName)」还没创建，先 action=virtualCreate" }
      return [IntPtr]::Zero
    }
    $script:VdHandle = $handle
    return $handle
  }

  function New-WindowItems($handles) {
    $items = @()
    $index = 0
    foreach ($raw in @($handles)) {
      $ptr = [IntPtr]$raw
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($ptr, $title, 512)
      $processId = [uint32]0
      [void][EabWin]::GetWindowThreadProcessId($ptr, [ref]$processId)
      $processName = ''
      try { $processName = (Get-Process -Id $processId -ErrorAction SilentlyContinue).ProcessName } catch { $processName = '' }
      $rect = [EabWin+RECT]::new()
      [void][EabWin]::GetWindowRect($ptr, [ref]$rect)
      $items += [pscustomobject]@{
        windowId = $ptr.ToInt64()
        pid = [int]$processId
        process = $processName
        title = $title.ToString()
        x = $rect.Left
        y = $rect.Top
        width = [Math]::Max(0, $rect.Right - $rect.Left)
        height = [Math]::Max(0, $rect.Bottom - $rect.Top)
        # 隐藏桌面上没有「前台窗口」概念，把第一个窗口当默认目标，别让模型以为窗口没激活就是不在了
        active = ($index -eq 0)
        desktop = 'isolated'
      }
      $index++
    }
    return @($items)
  }

  function Get-VdWindows {
    $handle = Get-VdHandle $false
    if ($handle -eq [IntPtr]::Zero) { return @() }
    return @(New-WindowItems ([EabWin]::DesktopTopWindows($handle)))
  }

  # 独立桌面里起完进程要等「窗口真的出现」再回话：第一次在新建的桌面上拉起应用，
  # 窗口晚到 4-6 秒是常态。固定 sleep 猜时间会让模型拿到 windowCount=0，
  # 误判成没起来、再补一次 virtualLaunch，白掉一轮还多开一个进程。
  function Wait-VdWindow {
    param([IntPtr]$Handle, [int]$ProcessId = 0, [int]$TimeoutMs = 6000)
    if ($Handle -eq [IntPtr]::Zero) { return @() }
    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    while ($true) {
      $items = @(New-WindowItems ([EabWin]::DesktopTopWindows($Handle)))
      $hit = if ($ProcessId -gt 0) { @($items | Where-Object { $_.pid -eq $ProcessId }) } else { $items }
      if ($hit.Count -gt 0 -or (Get-Date) -ge $deadline) { return $items }
      Start-Sleep -Milliseconds 250
    }
  }

  # 模态对话框（保存/打开/确认/字体框）带属主，常规窗口枚举会跳过；
  # 它们出现时主窗口会被置灰，模型必须能看见这一步，否则会以为「点了没反应」然后重复点。
  function Get-DialogItems {
    $handle = [IntPtr]::Zero
    if ($script:Isolated) {
      $handle = Get-VdHandle $false
      if ($handle -eq [IntPtr]::Zero) { return @() }
    }
    $items = @()
    foreach ($raw in @([EabWin]::PopupWindows($handle))) {
      $ptr = [IntPtr]$raw
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($ptr, $title, 512)
      $processId = [uint32]0
      [void][EabWin]::GetWindowThreadProcessId($ptr, [ref]$processId)
      $processName = ''
      try { $processName = (Get-Process -Id $processId -ErrorAction SilentlyContinue).ProcessName } catch { $processName = '' }
      $rect = [EabWin+RECT]::new()
      [void][EabWin]::GetWindowRect($ptr, [ref]$rect)
      $items += [pscustomobject]@{
        windowId = $ptr.ToInt64()
        pid = [int]$processId
        process = $processName
        title = $title.ToString()
        x = $rect.Left
        y = $rect.Top
        width = [Math]::Max(0, $rect.Right - $rect.Left)
        height = [Math]::Max(0, $rect.Bottom - $rect.Top)
        active = $false
        dialog = $true
        desktop = $(if ($script:Isolated) { 'isolated' } else { 'current' })
      }
    }
    return @($items)
  }

  # 独立桌面里只认确定的 exe：协议地址（ms-settings: 等）依赖 shell，隐藏桌面上起不来
  function Resolve-VdExe([string]$target) {
    $value = $target.Trim().Trim('"')
    if (-not $value) { return '' }
    if (Test-Path -LiteralPath $value -PathType Leaf) { return (Resolve-Path -LiteralPath $value).Path }
    if ($value -match '^[a-zA-Z][a-zA-Z0-9+.\-]*:') { return '' }
    $candidates = @()
    if (-not $value.EndsWith('.exe')) { $candidates += "$value.exe" } else { $candidates += $value }
    foreach ($name in $candidates) {
      try {
        $found = Get-Command $name -ErrorAction Stop
        if ($found -and $found.Source) { return $found.Source }
      } catch { }
      foreach ($dir in @("$env:WINDIR\System32", "$env:WINDIR", "$env:WINDIR\System32\WindowsPowerShell\v1.0")) {
        $full = Join-Path $dir $name
        if (Test-Path -LiteralPath $full -PathType Leaf) { return $full }
      }
    }
    return ''
  }

  # 独立桌面上的文字输入：优先把 WM_CHAR 打进窗口里的编辑控件；没有编辑控件就按字符点同名按钮（计算器这类）
  function Send-VdText([IntPtr]$window, [string]$text) {
    foreach ($cls in @('Edit', 'RichEdit20W', 'RichEdit50W', 'Scintilla')) {
      $edit = [EabWin]::FindChildOfClass($window, $cls)
      if ($edit -ne [IntPtr]::Zero) {
        $sent = [EabWin]::PostChars($edit, $text)
        return [pscustomobject]@{ via = 'wmchar'; sent = $sent; target = $edit.ToInt64() }
      }
    }
    $sent = 0
    if ($script:UiaOk) {
      try {
        $root = $script:AE::FromHandle($window)
        foreach ($ch in $text.ToCharArray()) {
          $cond = New-Object System.Windows.Automation.PropertyCondition($script:AE::NameProperty, [string]$ch)
          $button = $root.FindFirst($script:TScope::Descendants, $cond)
          if ($null -eq $button) { continue }
          $holder = $null
          if (Ax-PatternObject $button ([System.Windows.Automation.InvokePattern]::Pattern) ([ref]$holder)) {
            ($holder -as [System.Windows.Automation.InvokePattern]).Invoke()
            $sent++
            Start-Sleep -Milliseconds 90
          }
        }
      } catch { }
    }
    return [pscustomobject]@{ via = 'uiaKeys'; sent = $sent; target = [int64]0 }
  }

  # 统一入口：前台桌面走真实鼠标，独立桌面走 PostMessage
  function Press-At([int]$x, [int]$y, [string]$button = 'left', [int]$count = 1, [IntPtr]$window = [IntPtr]::Zero) {
    if ($script:Isolated) {
      if ($window -eq [IntPtr]::Zero) {
        foreach ($item in Get-VdWindows) {
          if ($x -ge $item.x -and $x -lt ($item.x + $item.width) -and $y -ge $item.y -and $y -lt ($item.y + $item.height)) {
            $window = [IntPtr]$item.windowId
            break
          }
        }
      }
      if ($window -eq [IntPtr]::Zero) { return $false }
      return [EabWin]::PostMouseClick($window, $x, $y, $button, $count)
    }
    Move-Cursor $x $y
    Click-Button $button $count
    return $true
  }
  $LEFTDOWN = 0x0002
  $LEFTUP = 0x0004
  $RIGHTDOWN = 0x0008
  $RIGHTUP = 0x0010
  $MIDDLEDOWN = 0x0020
  $MIDDLEUP = 0x0040
  $WHEEL = 0x0800
  $KEYUP = 0x0002

  function Get-TopWindows {
    if ($script:Isolated) { return Get-VdWindows }
    $foreground = [EabWin]::GetForegroundWindow()
    $items = @()
    foreach ($handle in [EabWin]::TopWindows()) {
      $ptr = [IntPtr]$handle
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($ptr, $title, 512)
      if (-not $title.Length) { continue }
      $processId = [uint32]0
      [void][EabWin]::GetWindowThreadProcessId($ptr, [ref]$processId)
      $processName = ''
      try { $processName = (Get-Process -Id $processId -ErrorAction SilentlyContinue).ProcessName } catch { $processName = '' }
      $rect = [EabWin+RECT]::new()
      [void][EabWin]::GetWindowRect($ptr, [ref]$rect)
      $items += [pscustomobject]@{
        windowId = $handle.ToInt64()
        pid = [int]$processId
        process = $processName
        title = $title.ToString()
        x = $rect.Left
        y = $rect.Top
        width = [Math]::Max(0, $rect.Right - $rect.Left)
        height = [Math]::Max(0, $rect.Bottom - $rect.Top)
        active = ($ptr -eq $foreground)
      }
    }
    return @($items | Sort-Object -Property @{ Expression = 'active'; Descending = $true }, process)
  }

  function Find-Window {
    $windowId = [int64]($request.windowId)
    if ($windowId -gt 0) {
      $ptr = [IntPtr]$windowId
      # 独立桌面只认自己的窗口列表。显式句柄即使来自当前桌面且可见，也不能跨桌面使用。
      if ($script:Isolated) {
        $virtual = @(Get-VdWindows)
        if (@($virtual | Where-Object { [int64]$_.windowId -eq $windowId }).Count -gt 0) { return $ptr }
        return [IntPtr]::Zero
      }
      if ([EabWin]::IsWindowVisible($ptr)) { return $ptr }
    }
    $pidValue = [int]($request.pid)
    if ($pidValue -gt 0) {
      if ($script:Isolated) {
        $virtual = @(Get-VdWindows)
        $byPid = @($virtual | Where-Object { [int]$_.pid -eq $pidValue }) | Select-Object -First 1
        if ($byPid) { return [IntPtr]$byPid.windowId }
        return [IntPtr]::Zero
      }
      $process = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
      if ($process -and $process.MainWindowHandle -ne 0) { return [IntPtr]$process.MainWindowHandle }
    }
    $needle = ([string]$request.window).Trim().ToLowerInvariant()
    if ($needle) {
      if ($script:Isolated) {
        $virtual = @(Get-VdWindows)
        $byTitle = @($virtual | Where-Object {
          ([string]$_.title).ToLowerInvariant().Contains($needle) -or ([string]$_.process).ToLowerInvariant().Contains($needle)
        }) | Select-Object -First 1
        if ($byTitle) { return [IntPtr]$byTitle.windowId }
        return [IntPtr]::Zero
      }
      foreach ($window in Get-TopWindows) {
        if ($window.title.ToLowerInvariant().Contains($needle) -or $window.process.ToLowerInvariant().Contains($needle)) {
          return [IntPtr]$window.windowId
        }
      }
    }
    # 独立桌面没有前台窗口：只开着一个窗口时就是它，别让模型因为「没给窗口名」而卡住
    if ($script:Isolated) {
      $virtual = @(Get-VdWindows)
      if ($virtual.Count -gt 0) { return [IntPtr]$virtual[0].windowId }
    }
    return [IntPtr]::Zero
  }

  function Get-VirtualKey([string]$name) {
    $key = $name.Trim().ToLowerInvariant()
    $map = @{
      'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B; 'meta' = 0x5B;
      'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B;
      'space' = 0x20; 'backspace' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D;
      'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27;
      'home' = 0x24; 'end' = 0x23; 'pageup' = 0x21; 'pagedown' = 0x22;
      'capslock' = 0x14; 'numlock' = 0x90; 'scrolllock' = 0x91; 'printscreen' = 0x2C;
      'pause' = 0x13; 'apps' = 0x5D; 'menu' = 0x5D;
      '`' = 0xC0; '-' = 0xBD; '=' = 0xBB; '[' = 0xDB; ']' = 0xDD; '\' = 0xDC;
      ';' = 0xBA; "'" = 0xDE; ',' = 0xBC; '.' = 0xBE; '/' = 0xBF;
    }
    if ($map.ContainsKey($key)) { return [byte]$map[$key] }
    if ($key -match '^f(\d{1,2})$') {
      $n = [int]$Matches[1]
      if ($n -ge 1 -and $n -le 12) { return [byte](0x70 + $n - 1) }
    }
    if ($key.Length -eq 1) {
      $code = [int][char]([char]::ToUpperInvariant($key))
      if (($code -ge 48 -and $code -le 57) -or ($code -ge 65 -and $code -le 90)) { return [byte]$code }
    }
    throw "不支持的按键：$name"
  }

  function Send-Combo([string]$combo) {
    $parts = @($combo.Split('+') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($parts.Count -eq 0) { throw '按键为空' }
    $virtualKeys = @($parts | ForEach-Object { Get-VirtualKey $_ })
    foreach ($vk in $virtualKeys) { [EabWin]::keybd_event($vk, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 12 }
    for ($i = $virtualKeys.Count - 1; $i -ge 0; $i--) {
      [EabWin]::keybd_event($virtualKeys[$i], 0, $KEYUP, [UIntPtr]::Zero); Start-Sleep -Milliseconds 12
    }
  }

  function Move-Cursor([int]$x, [int]$y) {
    [void][EabWin]::SetCursorPos($x, $y)
    Start-Sleep -Milliseconds 30
  }

  function Click-Button([string]$button, [int]$count) {
    $down = $LEFTDOWN
    $up = $LEFTUP
    if ($button -eq 'right') { $down = $RIGHTDOWN; $up = $RIGHTUP }
    elseif ($button -eq 'middle') { $down = $MIDDLEDOWN; $up = $MIDDLEUP }
    $times = [Math]::Max(1, [Math]::Min(3, $count))
    for ($i = 0; $i -lt $times; $i++) {
      [EabWin]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 35
      [EabWin]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
      if ($i -lt $times - 1) { Start-Sleep -Milliseconds 70 }
    }
  }

  # ── D11 AX-first：UIA 快照 + 控件动作（坐标只兜底） ──────────────────
  # 元素引用 e1… 靠「窗口内子节点下标路径」持久化到 %LOCALAPPDATA%\EAB\ax-cache\win-<窗口id>.json，
  # 下次进来按路径重新定位，路径对不上再用 AutomationId / 名称在窗口里搜一次。
  # D359：UIA 装配已提到 Initialize-EabComputer，这里只留动作函数。

  function Ax-ControlName($element) {
    try { return (([string]$element.Current.ControlType.ProgrammaticName) -replace '^ControlType\.', '') } catch { return 'Unknown' }
  }

  function Ax-PatternObject($element, $patternId, [ref]$holder) {
    if (-not $script:UiaOk) { return $false }
    $obj = $null
    try {
      if (-not $element.TryGetCurrentPattern($patternId, [ref]$obj)) { return $false }
    } catch {
      return $false
    }
    $holder.Value = $obj
    return $true
  }

  function Ax-Patterns($element) {
    $names = @()
    $pairs = @(
      @{ name = 'invoke'; id = [System.Windows.Automation.InvokePattern]::Pattern },
      @{ name = 'toggle'; id = [System.Windows.Automation.TogglePattern]::Pattern },
      @{ name = 'select'; id = [System.Windows.Automation.SelectionItemPattern]::Pattern },
      @{ name = 'expandCollapse'; id = [System.Windows.Automation.ExpandCollapsePattern]::Pattern },
      @{ name = 'value'; id = [System.Windows.Automation.ValuePattern]::Pattern },
      @{ name = 'scroll'; id = [System.Windows.Automation.ScrollPattern]::Pattern }
    )
    foreach ($pair in $pairs) {
      $holder = $null
      if (Ax-PatternObject $element $pair.id ([ref]$holder)) { $names += $pair.name }
    }
    return @($names)
  }

  function Ax-State($element) {
    $parts = @()
    try {
      $holder = $null
      if (Ax-PatternObject $element ([System.Windows.Automation.TogglePattern]::Pattern) ([ref]$holder)) {
        $parts += 'toggle=' + [string]$holder.Current.ToggleState
      }
    } catch { }
    try {
      $holder = $null
      if (Ax-PatternObject $element ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        if ($holder.Current.IsSelected) { $parts += 'selected' }
      }
    } catch { }
    try {
      $holder = $null
      if (Ax-PatternObject $element ([System.Windows.Automation.ExpandCollapsePattern]::Pattern) ([ref]$holder)) {
        $parts += 'expand=' + [string]$holder.Current.ExpandCollapseState
      }
    } catch { }
    return ($parts -join ',')
  }

  # 快照：从窗口元素往下按「子节点下标」编号，带上可用的 UIA 模式，供后续动作挑选。
  # 只收屏幕内、有名字或有可用模式或有焦点的元素，避免把整个骨架刷给模型。
  function Ax-Snapshot([IntPtr]$handle, [int]$maxElements, [int]$maxDepth) {
    $root = $script:AE::FromHandle($handle)
    if ($null -eq $root) { throw '这个窗口读不到界面结构（可能没有开启辅助功能）' }
    $items = New-Object System.Collections.ArrayList
    $stack = New-Object System.Collections.Stack
    $stack.Push(@{ node = $root; path = ''; depth = 0 })
    $trueCondition = [System.Windows.Automation.Condition]::TrueCondition
    while ($stack.Count -gt 0 -and $items.Count -lt $maxElements) {
      $frame = $stack.Pop()
      $element = $frame.node
      $children = @()
      try { $children = @($element.FindAll($script:TScope::Children, $trueCondition)) } catch { $children = @() }
      if ($frame.depth -lt $maxDepth) {
        for ($i = $children.Count - 1; $i -ge 0; $i--) {
          $childPath = if ($frame.path) { "$($frame.path)/$i" } else { "$i" }
          $stack.Push(@{ node = $children[$i]; path = $childPath; depth = $frame.depth + 1 })
        }
      }
      if ($frame.depth -eq 0) { continue }
      $name = ''
      $autoId = ''
      $className = ''
      $typeName = 'Unknown'
      $offscreen = $true
      $enabled = $false
      $focusable = $false
      try {
        $current = $element.Current
        $name = [string]$current.Name
        $autoId = [string]$current.AutomationId
        $className = [string]$current.ClassName
        $offscreen = [bool]$current.IsOffscreen
        $enabled = [bool]$current.IsEnabled
        $focusable = [bool]$current.IsKeyboardFocusable
        $typeName = Ax-ControlName $element
      } catch {
        continue
      }
      if ($offscreen) { continue }
      $patterns = Ax-Patterns $element
      $informative = $name -match '\S'
      $interactive = ($patterns.Count -gt 0) -or $focusable
      $typed = $typeName -match '^(Button|CheckBox|RadioButton|ComboBox|Edit|Document|Hyperlink|ListItem|MenuItem|TabItem|TreeItem|Slider|Spinner|Text|List|Menu|Tab|ToolBar|DataGrid|DataItem|Table|Window|ToolTip|Pane)$'
      if (-not ($informative -or $interactive -or $typed)) { continue }
      $rect = $null
      try {
        $r = $element.Current.BoundingRectangle
        if (-not $r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0) {
          $rect = @{
            x = [int]$r.X
            y = [int]$r.Y
            width = [int][Math]::Max(0, $r.Width)
            height = [int][Math]::Max(0, $r.Height)
          }
        }
      } catch { $rect = $null }
      $valueText = $null
      try {
        $holder = $null
        if (Ax-PatternObject $element ([System.Windows.Automation.ValuePattern]::Pattern) ([ref]$holder)) {
          $valueText = [string]$holder.Current.Value
          if ($valueText.Length -gt 200) { $valueText = $valueText.Substring(0, 200) }
          # 密码框不回内容，只标记存在
          if ([bool]$holder.Current.IsPassword) { $valueText = '(密码)' }
        }
      } catch { $valueText = $null }
      # 有些控件（记事本/写字板的编辑区、部分自绘文档）不实现 ValuePattern，内容只在 TextPattern 里。
      # 拿不到值就用 TextPattern 读一段正文，否则模型只能看到「无名 Pane」，等于看不见界面。
      if ($null -eq $valueText -and $typeName -match '^(Document|Edit|Text)$') {
        try {
          $textHolder = $null
          if (Ax-PatternObject $element ([System.Windows.Automation.TextPattern]::Pattern) ([ref]$textHolder)) {
            $textPattern = $textHolder -as [System.Windows.Automation.TextPattern]
            if ($null -ne $textPattern) {
              $docText = [string]$textPattern.DocumentRange.GetText(400)
              if ($docText.Length -gt 0) {
                if ($docText.Length -gt 400) { $docText = $docText.Substring(0, 400) }
                $valueText = $docText
              }
            }
          }
        } catch { }
      }
      # 记事本这类 Win11 新版应用：编辑区被包成一个无 pattern 的 Pane，className=Edit，
      # 正文既不进 Name 之外的结构也不实现 TextPattern。直接对底层 HWND 发 WM_GETTEXT 取正文。
      if ($null -eq $valueText -and $className -match '(?i)^(Edit|RichEdit|RICHEDIT\d|Scintilla)') {
        try {
          $hwnd = [IntPtr]$element.Current.NativeWindowHandle
          if ($hwnd -ne [IntPtr]::Zero) {
            $buffer = [System.Text.StringBuilder]::new(4096)
            [void][EabWin]::GetWindowText($hwnd, $buffer, 4096)
            $native = [string]$buffer.ToString()
            if ($native.Length -gt 0) {
              if ($native.Length -gt 600) { $native = $native.Substring(0, 600) }
              $valueText = $native
            }
          }
        } catch { }
      }
      # 编辑区/文档区的内容常常就挂在 Name 上（Win11 记事本即如此），这类元素的 Name 放宽到 400 字，
      # 否则长文档只剩前 80 个字，模型等于读不到正文。
      $editLike = ($className -match '(?i)^(Edit|RichEdit|RICHEDIT\d|Scintilla)') -or ($typeName -match '^(Document|Edit)$')
      $nameLimit = if ($editLike) { 400 } else { 80 }
      $displayName = if ($name.Length -gt $nameLimit) { $name.Substring(0, $nameLimit) } else { $name }
      $items.Add([pscustomobject]@{
        ref = "e$($items.Count + 1)"
        path = $frame.path
        type = $typeName
        name = $displayName
        automationId = $autoId
        className = $className
        enabled = $enabled
        focusable = $focusable
        patterns = ($patterns -join ',')
        state = (Ax-State $element)
        bounds = $rect
        value = $valueText
      }) | Out-Null
    }
    return @($items)
  }

  # 语义查找用的控件类型别名：模型说「按钮 / 输入框 / 下拉框」时，不需要它记住 UIA 的英文类型名。
  function Ax-ControlTypesFor([string]$word) {
    $w = $word.Trim().ToLowerInvariant()
    switch -Regex ($w) {
      '^(按钮|按键|button|pushbutton)$' { return @('Button', 'SplitButton') }
      '^(复选框|勾选框|checkbox)$' { return @('CheckBox') }
      '^(单选框|radio|radiobutton)$' { return @('RadioButton') }
      '^(输入框|文本框|编辑框|edit|textbox|input)$' { return @('Edit', 'Document') }
      '^(下拉框|下拉菜单|组合框|combo|combobox)$' { return @('ComboBox') }
      '^(列表|列表项|list|listitem)$' { return @('List', 'ListItem') }
      '^(标签页|选项卡|tab|tabitem)$' { return @('Tab', 'TabItem') }
      '^(菜单|菜单项|menubar|menu|menuitem)$' { return @('Menu', 'MenuBar', 'MenuItem') }
      '^(链接|hyperlink|link)$' { return @('Hyperlink') }
      '^(滑块|slider)$' { return @('Slider') }
      '^(树|树节点|tree|treeitem)$' { return @('Tree', 'TreeItem') }
      '^(文本|标签|text|label)$' { return @('Text') }
      '^(窗口|window)$' { return @('Window') }
    }
    return @()
  }

  function Ax-TextHit([string]$text, [string]$needle, [bool]$exact) {
    if (-not $needle) { return $false }
    if ($exact) { return [string]::Equals($text, $needle, [System.StringComparison]::OrdinalIgnoreCase) }
    return $text.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  }

  # UIA 的 ControlType 有时只有 Pane，真正身份在 Win32 类名里（画图状态栏的「放大」就是 Pane + class Button）。
  function Ax-RoleMatch($element, $roleTypes) {
    if ($roleTypes.Count -eq 0) { return $true }
    $type = [string]$element.type
    $class = [string]$element.className
    if ($roleTypes -contains $type) { return $true }
    if ($roleTypes -contains 'Button' -and $class -match '(?i)^(Button|.*Button.*)$') { return $true }
    if ($roleTypes -contains 'CheckBox' -and $class -match '(?i)^(Button)$') { return $true }
    if ($roleTypes -contains 'Edit' -and $class -match '(?i)^(Edit|RichEdit|RICHEDIT\d|Scintilla)$') { return $true }
    if ($roleTypes -contains 'ComboBox' -and $class -match '(?i)^(ComboBox|ComboBoxEx32)$') { return $true }
    if ($roleTypes -contains 'List' -and $class -match '(?i)^(SysListView32|ListBox|DirectUIHWND)$') { return $true }
    if ($roleTypes -contains 'Text' -and $class -match '(?i)^(Static|TextBlock)$') { return $true }
    if ($roleTypes -contains 'Slider' -and $class -match '(?i)^(msctls_trackbar32)$') { return $true }
    if ($roleTypes -contains 'Tab' -and $class -match '(?i)^(SysTabControl32)$') { return $true }
    if ($roleTypes -contains 'Tree' -and $class -match '(?i)^(SysTreeView32)$') { return $true }
    return $false
  }

  function Ax-CachePath([int64]$windowId) { Join-Path $script:AxCacheDir ("win-$windowId.json") }

  function Ax-SaveCache([int64]$windowId, $elements) {
    New-Item -ItemType Directory -Force -Path $script:AxCacheDir | Out-Null
    $payload = @{
      windowId = $windowId
      capturedAt = (Get-Date).ToString('o')
      count = @($elements).Count
      elements = @($elements)
    }
    $payload | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Ax-CachePath $windowId) -Encoding UTF8
    # 快照只是「上一次看到的界面」，不清理会一直涨；只留最近 20 个窗口。
    try {
      Get-ChildItem -LiteralPath $script:AxCacheDir -Filter 'win-*.json' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -Skip 20 |
        Remove-Item -Force -ErrorAction SilentlyContinue
    } catch { }
  }

  function Ax-LoadItem([int64]$windowId, [string]$ref) {
    $path = Ax-CachePath $windowId
    if (-not (Test-Path -LiteralPath $path)) { throw '还没有这个窗口的界面快照，请先 axSnapshot' }
    $cache = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    $hit = @($cache.elements | Where-Object { $_.ref -eq $ref }) | Select-Object -First 1
    if (-not $hit) { throw "快照里没有 $ref，请重新 axSnapshot" }
    return $hit
  }

  function Ax-LatestWindowId {
    if (-not (Test-Path -LiteralPath $script:AxCacheDir)) { return [int64]0 }
    $latest = Get-ChildItem -LiteralPath $script:AxCacheDir -Filter 'win-*.json' -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $latest) { return [int64]0 }
    $number = [int64]0
    if ([int64]::TryParse(($latest.BaseName -replace '^win-', ''), [ref]$number)) { return $number }
    return [int64]0
  }

  function Ax-FromPath([IntPtr]$handle, [string]$path, [string]$autoId, [string]$name) {
    $root = $script:AE::FromHandle($handle)
    if ($null -eq $root) { throw '目标窗口读不到界面结构，请重新 axSnapshot' }
    $element = $root
    foreach ($segment in ($path -split '/')) {
      $children = @()
      try { $children = @($element.FindAll($script:TScope::Children, [System.Windows.Automation.Condition]::TrueCondition)) } catch { $children = @() }
      $index = [int]$segment
      if ($index -lt 0 -or $index -ge $children.Count) { $element = $null; break }
      $element = $children[$index]
    }
    if ($null -ne $element) {
      try {
        if ($autoId) {
          if ([string]$element.Current.AutomationId -eq $autoId) { return $element }
        } elseif ([string]$element.Current.Name -eq $name) {
          return $element
        }
      } catch { }
    }
    if ($autoId) {
      try {
        $byId = $root.FindFirst($script:TScope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($script:AE::AutomationIdProperty, $autoId)))
        if ($null -ne $byId) { return $byId }
      } catch { }
    }
    if ($name) {
      try {
        $byName = $root.FindFirst($script:TScope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($script:AE::NameProperty, $name)))
        if ($null -ne $byName) { return $byName }
      } catch { }
    }
    throw '界面上已经找不到这个控件了，请重新 axSnapshot'
  }

  function Ax-Target {
    $requestedId = [int64]$request.windowId
    # 必须先走 Find-Window：独立桌面路径会在里面 OpenDesktop/EnumDesktopWindows，
    # 让本进程拿到隐藏桌面的关联；只拿一个裸句柄直接 FromHandle 在跨桌面时会报「无法识别的错误」。
    $handle = Find-Window
    if ($handle -eq [IntPtr]::Zero) {
      if ($requestedId -le 0) {
        $cachedId = Ax-LatestWindowId
        if ($cachedId -gt 0) {
          if (-not $script:Isolated) {
            $requestedId = $cachedId
            $handle = [IntPtr]$requestedId
          } else {
            $virtual = @(Get-VdWindows)
            if (@($virtual | Where-Object { [int64]$_.windowId -eq $cachedId }).Count -gt 0) {
              $requestedId = $cachedId
              $handle = [IntPtr]$requestedId
            }
          }
        }
      }
    }
    if ($handle -eq [IntPtr]::Zero) {
      if ($requestedId -gt 0) { throw '目标窗口已经关闭，请重新 axSnapshot' }
      throw '不知道要操作哪个窗口：请先 axSnapshot，或传 windowId'
    }
    if ($requestedId -gt 0 -and $handle.ToInt64() -ne $requestedId) {
      throw '目标窗口已经关闭，请重新 axSnapshot'
    }
    $windowId = $handle.ToInt64()
    # 当前桌面的窗口可以严格判活；隐藏桌面句柄跨进程 IsWindow 不可靠，交给 Ax-FromPath。
    if (-not $script:Isolated -and -not [EabWin]::IsWindow($handle)) { throw '目标窗口已经关闭，请重新 axSnapshot' }
    $ref = ([string]$request.ref).Trim()
    if (-not $ref) { throw '需要 ref（axSnapshot 里给的元素编号，如 e3）' }
    $item = Ax-LoadItem $windowId $ref
    $element = Ax-FromPath $handle ([string]$item.path) ([string]$item.automationId) ([string]$item.name)
    return @{ windowId = $windowId; handle = $handle; item = $item; element = $element }
  }

  function Ax-Result($target, [string]$via, [hashtable]$extra) {
    $payload = @{
      ok = $true
      via = $via
      ref = $target.item.ref
      controlType = $target.item.type
      name = $target.item.name
      automationId = $target.item.automationId
      windowId = $target.windowId
    }
    if ($extra) { foreach ($key in $extra.Keys) { $payload[$key] = $extra[$key] } }
    return $payload
  }

  function Ax-RequireUia {
    if (-not $script:UiaOk) { Reply @{ ok = $false; error = '这台机器没有可用的 UI 自动化组件（UIA），请改用截图 + 坐标操作' } }
  }

  # ── 无焦点优先：按坐标找控件、按控件做事，而不是「移动鼠标 + 抢前台」 ──────
  function Ax-HitTestPoint([int]$x, [int]$y) {
    if (-not $script:UiaOk) { return $null }
    try {
      $point = New-Object System.Windows.Point($x, $y)
      return $script:AE::FromPoint($point)
    } catch {
      return $null
    }
  }

  function Restore-Foreground([IntPtr]$ptr) {
    if ($ptr -eq [IntPtr]::Zero) { return $false }
    try { if ([EabWin]::GetForegroundWindow() -eq $ptr) { return $true } } catch { }
    try {
      if ([EabWin]::SetForegroundWindow($ptr)) {
        Start-Sleep -Milliseconds 50
        if ([EabWin]::GetForegroundWindow() -eq $ptr) { return $true }
      }
    } catch { }
    # 刚被别的窗口抢过前台时，系统会锁住 SetForegroundWindow；按一下 ALT 解锁是标准做法。
    try {
      [EabWin]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 20
      [EabWin]::keybd_event(0x12, 0, $KEYUP, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 60
      [void][EabWin]::SetForegroundWindow($ptr)
      Start-Sleep -Milliseconds 60
      if ([EabWin]::GetForegroundWindow() -eq $ptr) { return $true }
      [EabWin]::SwitchToThisWindow($ptr, $true)
      Start-Sleep -Milliseconds 60
      return ([EabWin]::GetForegroundWindow() -eq $ptr)
    } catch { return $false }
  }

  function Ax-Activate($element) {
    if (-not $script:UiaOk -or $null -eq $element) { return '' }
    $before = [EabWin]::GetForegroundWindow()
    $holder = $null
    try {
      if (Ax-PatternObject $element ([System.Windows.Automation.InvokePattern]::Pattern) ([ref]$holder)) {
        ($holder -as [System.Windows.Automation.InvokePattern]).Invoke()
        $null = Restore-Foreground $before
        return 'invoke'
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.TogglePattern]::Pattern) ([ref]$holder)) {
        ($holder -as [System.Windows.Automation.TogglePattern]).Toggle()
        $null = Restore-Foreground $before
        return 'toggle'
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        ($holder -as [System.Windows.Automation.SelectionItemPattern]).Select()
        $null = Restore-Foreground $before
        return 'selectItem'
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.ExpandCollapsePattern]::Pattern) ([ref]$holder)) {
        $expand = $holder -as [System.Windows.Automation.ExpandCollapsePattern]
        if ([string]$expand.Current.ExpandCollapseState -eq 'Expanded') { $expand.Collapse() } else { $expand.Expand() }
        $null = Restore-Foreground $before
        return 'expandCollapse'
      }
    } catch {
      return ''
    }
    return ''
  }

  function Ax-SetText($element, [string]$text, [bool]$append) {
    if (-not $script:UiaOk -or $null -eq $element) { return $false }
    $holder = $null
    try {
      if (-not (Ax-PatternObject $element ([System.Windows.Automation.ValuePattern]::Pattern) ([ref]$holder))) { return $false }
      $value = $holder -as [System.Windows.Automation.ValuePattern]
      if ($value.Current.IsReadOnly) { return $false }
      $current = ''
      try { $current = [string]$value.Current.Value } catch { $current = '' }
      $next = if ($append) { $current + $text } else { $text }
      $before = [EabWin]::GetForegroundWindow()
      $value.SetValue($next)
      # WinForms 文本框的 UIA 提供程序写值时会把自己的窗口提到前台，这里立刻还原。
      Start-Sleep -Milliseconds 30
      $null = Restore-Foreground $before
      return $true
    } catch {
      return $false
    }
  }

  # 键盘类动作必须落在前台窗口；目标窗口不在前台时只能把它提上来，并如实标注 focused=true。
  function Bring-Foreground([IntPtr]$handle) {
    if ($handle -eq [IntPtr]::Zero) { return $false }
    if ($handle -eq [EabWin]::GetForegroundWindow()) { return $false }
    [void][EabWin]::ShowWindow($handle, 9)
    [void][EabWin]::SetForegroundWindow($handle)
    Start-Sleep -Milliseconds 240
    return $true
  }

  function The-ForegroundElement {
    if (-not $script:UiaOk) { return $null }
    try { return $script:AE::FocusedElement } catch { return $null }
  }

  # ── D360 可见层 v2：AI 光标与标注（形状裁剪窗口版）──
  # 窗口就活在这个宿主进程里，不另起子进程。宿主是 STA，窗口消息用 Application.DoEvents 手动泵。
  if (-not $script:OverlayInit) {
    $script:OverlayInit = $true
    $script:OverlayForm = $null
    $script:OvPointer = $null
    $script:OvAnno = $null
    $script:OvChip = $null
    $script:OvChipFont = $null
    $script:OvChipW = 0; $script:OvChipH = 0
    $script:OvChipText = ''
    $script:OvAnnoKey = ''
    $script:OverlayVX = 0; $script:OverlayVY = 0; $script:OverlayVW = 0; $script:OverlayVH = 0
    $script:PointerOn = $false
    $script:PointerX = 0; $script:PointerY = 0
    $script:PointerPulseAt = [DateTime]::MinValue
    $script:AnnoOn = $false
    $script:AnnoX = 0; $script:AnnoY = 0; $script:AnnoW = 0; $script:AnnoH = 0
    $script:AnnoLabel = ''
    $script:AnnoUntil = [DateTime]::MinValue
  }

  # ── D360 可见层 v2：AI 光标与标注（形状裁剪窗口版）──
  # v1 用整屏分层窗口 + UpdateLayeredWindow 推 2560×1440 位图：动作返回 ok，但屏上取不到像素。
  # 根因是 AC_SRC_ALPHA 要求预乘 alpha，GDI+ 直存 RGBA 会半透明/整块被磨掉；而且每帧推 3.7M 像素也不跟手。
  # v2 改成「按形状裁剪的小窗口」：光标=22×22 椭圆窗口、标注=镂空圆角矩形窗口、气泡=小圆角窗口。
  # 都是区域裁剪的实心窗口，像素不经过 alpha 运算，必然落屏；移动只改窗口位置，成帧成本几乎为零。
  function Initialize-EabOverlayNative {
    if ($script:OverlayNative) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public class EabOverlayNative {
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
}
'@
    $script:OverlayNative = $true
  }

  function Get-EabRoundPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $path.AddArc($x, $y, $r * 2, $r * 2, 180, 90)
    $path.AddArc($x + $w - $r * 2, $y, $r * 2, $r * 2, 270, 90)
    $path.AddArc($x + $w - $r * 2, $y + $h - $r * 2, $r * 2, $r * 2, 0, 90)
    $path.AddArc($x, $y + $h - $r * 2, $r * 2, $r * 2, 90, 90)
    $path.CloseFigure()
    return $path
  }

  function New-EabOverlayWindow([int]$w, [int]$h) {
    $form = New-Object System.Windows.Forms.Form
    $form.FormBorderStyle = 'None'
    $form.StartPosition = 'Manual'
    $form.ShowInTaskbar = $false
    $form.TopMost = $true
    $form.MinimizeBox = $false
    $form.MaximizeBox = $false
    $form.Text = ''
    $form.Size = [System.Drawing.Size]::new($w, $h)
    [void]$form.Handle
    # TRANSPARENT(点得穿) | TOOLWINDOW(不进 Alt-Tab) | NOACTIVATE(不抢焦点) | TOPMOST(压在别的窗口上)
    [void][EabOverlayNative]::SetWindowLong($form.Handle, -20, 0x20 -bor 0x80 -bor 0x08000000 -bor 0x8)
    return $form
  }

  function Set-EabEllipseRegion($form, [int]$w, [int]$h) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    [void]$path.AddEllipse(0, 0, $w, $h)
    $region = [System.Drawing.Region]::new($path)
    $form.Region = $region
    $region.Dispose()
    $path.Dispose()
  }

  function Set-EabRoundRegion($form, [int]$w, [int]$h, [int]$rad) {
    $path = Get-EabRoundPath 0 0 ([single]$w) ([single]$h) ([single]$rad)
    $region = [System.Drawing.Region]::new($path)
    $form.Region = $region
    $region.Dispose()
    $path.Dispose()
  }

  function Ensure-EabPointerWindow {
    if ($script:OvPointer) { return }
    $form = New-EabOverlayWindow 22 22
    $form.BackColor = [System.Drawing.Color]::FromArgb(255, 255, 255, 255)
    Set-EabEllipseRegion $form 22 22
    # 白环 + 深色实心圆：底色是字节里那套「无渐变、单主色、其余黑白灰」
    $form.Add_Paint({
      param($s, $e)
      $g = $e.Graphics
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
      $pw = $s.ClientSize.Width; $ph = $s.ClientSize.Height
      $g.Clear([System.Drawing.Color]::White)
      $core = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 17, 17, 17))
      $g.FillEllipse($core, (($pw - 12) / 2), (($ph - 12) / 2), 12, 12)
      $core.Dispose()
    })
    $script:OvPointer = $form
    $script:OverlayForm = $form
  }

  function Place-EabPointer([int]$x, [int]$y) {
    if (-not $script:OvPointer) { return }
    $script:OvPointer.Location = [System.Drawing.Point]::new(($x - 11), ($y - 11))
  }

  function Show-EabPointer {
    if (-not $script:OvPointer) { return }
    if (-not $script:OvPointer.Visible) { $script:OvPointer.Show() }
    $script:OvPointer.Invalidate()
  }

  function Dispose-EabAnnoWindows {
    if ($script:OvChipFont) {
      try { $script:OvChipFont.Dispose() } catch { }
      $script:OvChipFont = $null
    }
    if ($script:OvAnno) { try { $script:OvAnno.Dispose() } catch { }; $script:OvAnno = $null }
    if ($script:OvChip) { try { $script:OvChip.Dispose() } catch { }; $script:OvChip = $null }
    $script:OvAnnoKey = ''
  }

  function Ensure-EabAnnoWindow([int]$w, [int]$h) {
    if ($script:OvAnno) { Dispose-EabAnnoWindows }
    $form = New-EabOverlayWindow ($w + 4) ($h + 4)
    $form.BackColor = [System.Drawing.Color]::FromArgb(255, 17, 17, 17)
    # 外圈圆角矩形挖掉内圈 → 只剩 2px 的框，框内透出下面的屏幕
    $outer = Get-EabRoundPath 0 0 ([single]($w + 4)) ([single]($h + 4)) ([single]8)
    $inner = Get-EabRoundPath 2 2 ([single]$w) ([single]$h) ([single]6)
    $rOuter = [System.Drawing.Region]::new($outer)
    $rInner = [System.Drawing.Region]::new($inner)
    $rOuter.Exclude($rInner)
    $form.Region = $rOuter
    $rOuter.Dispose(); $rInner.Dispose(); $outer.Dispose(); $inner.Dispose()
    $form.Add_Paint({
      param($s, $e)
      $g = $e.Graphics
      $g.Clear([System.Drawing.Color]::FromArgb(255, 17, 17, 17))
    })
    $script:OvAnno = $form
  }

  function Ensure-EabChipWindow([string]$label, [int]$vw) {
    if ($script:OvChip) { Dispose-EabAnnoWindows }
    if (-not $label) { return }
    $font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)
    $bmp = New-Object System.Drawing.Bitmap(4, 4)
    $mg = [System.Drawing.Graphics]::FromImage($bmp)
    $measured = $mg.MeasureString($label, $font)
    $mg.Dispose(); $bmp.Dispose()
    $cw = [int][Math]::Ceiling($measured.Width) + 16
    $ch = [int][Math]::Ceiling($measured.Height) + 10
    if ($cw -lt 44) { $cw = 44 }
    if ($cw -gt ($vw - 8)) { $cw = $vw - 8 }
    $form = New-EabOverlayWindow $cw $ch
    $form.BackColor = [System.Drawing.Color]::White
    Set-EabRoundRegion $form $cw $ch 5
    $script:OvChipText = $label
    # 注意：Paint 回调是延迟执行的，闭包里不能指望函数局部变量（$text/$w/$font 出了函数就没了，
    # 回调会在重绘时抛错、被 WinForms 吞掉，最后退回默认白底 —— 气泡看起来就「没画出来」）。
    # 所以字号、文案、尺寸一律走脚本作用域的 $script: 变量，尺寸还能直接从窗口拿。
    $form.Add_Paint({
      param($s, $e)
      $g = $e.Graphics
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
      $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
      $cw2 = $s.ClientSize.Width; $ch2 = $s.ClientSize.Height
      $g.Clear([System.Drawing.Color]::White)
      $border = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 208, 210, 214), 1)
      $g.DrawRectangle($border, 1, 1, ($cw2 - 3), ($ch2 - 3))
      $border.Dispose()
      if ($script:OvChipFont -and $script:OvChipText) {
        $tb = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 17, 17, 17))
        $g.DrawString($script:OvChipText, $script:OvChipFont, $tb, [single]8, [single]5)
        $tb.Dispose()
      }
    })
    $script:OvChip = $form
    $script:OvChipFont = $font
    $script:OvChipW = $cw
    $script:OvChipH = $ch
  }

  function Ensure-EabOverlay {
    Initialize-EabOverlayNative
    $script:OverlayVX = [EabOverlayNative]::GetSystemMetrics(76)
    $script:OverlayVY = [EabOverlayNative]::GetSystemMetrics(77)
    $script:OverlayVW = [EabOverlayNative]::GetSystemMetrics(78)
    $script:OverlayVH = [EabOverlayNative]::GetSystemMetrics(79)
    if ($script:OverlayVW -le 0 -or $script:OverlayVH -le 0) { throw '读不到虚拟屏幕尺寸，画不了可见层' }
    Ensure-EabPointerWindow
  }

  function Render-EabOverlay {
    if (-not $script:OverlayNative) { Ensure-EabOverlay }
    Ensure-EabPointerWindow

    if ($script:PointerOn) {
      Place-EabPointer $script:PointerX $script:PointerY
      Show-EabPointer
    } elseif ($script:OvPointer -and $script:OvPointer.Visible) {
      $script:OvPointer.Hide()
    }

    if ($script:AnnoOn -and (Get-Date) -gt $script:AnnoUntil) { $script:AnnoOn = $false }

    if ($script:AnnoOn) {
      $key = "$($script:AnnoX),$($script:AnnoY),$($script:AnnoW),$($script:AnnoH),$($script:AnnoLabel)"
      if ($script:OvAnnoKey -ne $key) {
        $script:OvAnnoKey = $key
        Ensure-EabAnnoWindow ([int]$script:AnnoW) ([int]$script:AnnoH)
        Ensure-EabChipWindow $script:AnnoLabel ([int]$script:OverlayVW)
        $script:OvAnno.Location = [System.Drawing.Point]::new(($script:AnnoX - 2), ($script:AnnoY - 2))
        if ($script:OvChip) {
          $chipX = $script:AnnoX + 4
          if (($chipX + $script:OvChipW) -gt ($script:OverlayVX + $script:OverlayVW - 8)) {
            $chipX = $script:OverlayVX + $script:OverlayVW - $script:OvChipW - 8
          }
          $chipY = $script:AnnoY - $script:OvChipH - 6
          if ($chipY -lt ($script:OverlayVY + 4)) { $chipY = $script:AnnoY + $script:AnnoH + 6 }
          $script:OvChip.Location = [System.Drawing.Point]::new($chipX, $chipY)
        }
      }
      if (-not $script:OvAnno.Visible) { $script:OvAnno.Show() }
      if ($script:OvChip -and -not $script:OvChip.Visible) { $script:OvChip.Show() }
    } else {
      if ($script:OvAnno -and $script:OvAnno.Visible) { $script:OvAnno.Hide() }
      if ($script:OvChip -and $script:OvChip.Visible) { $script:OvChip.Hide() }
    }

    [System.Windows.Forms.Application]::DoEvents()
  }

  function Start-EabPointerPulse {
    if (-not $script:OvPointer) { return }
    $steps = 10
    for ($i = 0; $i -le $steps; $i++) {
      $p = $i / $steps
      $script:OvPointer.Opacity = 1 - 0.55 * [Math]::Sin([Math]::PI * $p)
      [System.Windows.Forms.Application]::DoEvents()
      Start-Sleep -Milliseconds 26
    }
    $script:OvPointer.Opacity = 1
    [System.Windows.Forms.Application]::DoEvents()
  }

  function Move-EabPointer([int]$toX, [int]$toY, [int]$durationMs, [bool]$pulse) {
    Ensure-EabOverlay
    $wasOn = $script:PointerOn
    $script:PointerOn = $true
    if (-not $wasOn -or $durationMs -le 0) {
      $script:PointerX = $toX; $script:PointerY = $toY
      Render-EabOverlay
    } else {
      $fromX = $script:PointerX; $fromY = $script:PointerY
      $frames = [Math]::Max(1, [int]($durationMs / 16))
      for ($i = 1; $i -le $frames; $i++) {
        # easeOutCubic：起步快、收尾软，看起来像滑过去而不是瞬移
        $p = $i / $frames
        $e = 1 - [Math]::Pow(1 - $p, 3)
        $script:PointerX = [int]($fromX + ($toX - $fromX) * $e)
        $script:PointerY = [int]($fromY + ($toY - $fromY) * $e)
        Place-EabPointer $script:PointerX $script:PointerY
        [System.Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 14
      }
      $script:PointerX = $toX; $script:PointerY = $toY
      Render-EabOverlay
    }
    if ($pulse) { Start-EabPointerPulse }
  }

  function Hide-EabOverlay {
    $script:PointerOn = $false
    $script:AnnoOn = $false
    $script:PointerPulseAt = [DateTime]::MinValue
    if ($script:OvPointer -and $script:OvPointer.Visible) { $script:OvPointer.Hide() }
    Dispose-EabAnnoWindows
    [System.Windows.Forms.Application]::DoEvents()
  }

  function Close-EabOverlay {
    $script:PointerOn = $false
    $script:AnnoOn = $false
    Dispose-EabAnnoWindows
    if ($script:OvPointer) { try { $script:OvPointer.Dispose() } catch { }; $script:OvPointer = $null }
    $script:OverlayForm = $null
  }

  switch ($action) {
    # ── 可见层：把 Agent 下一步要点哪里先画出来 ──
    'pointer' {
      # 独立桌面是隐藏桌面，用户看不见；在它上面画光标只会白花时间
      if ($script:Isolated) {
        Reply @{ ok = $true; skipped = 'isolated'; desktop = 'isolated'; note = '独立桌面是隐藏桌面，AI 光标只画在用户看得见的当前桌面' }
      }
      if ($null -eq $request.x -or $null -eq $request.y) { Reply @{ ok = $false; error = 'pointer 需要 x/y（屏幕物理像素坐标）' } }
      $toX = [int]$request.x
      $toY = [int]$request.y
      $duration = 180
      if ($null -ne $request.ms) { $duration = [int]$request.ms }
      $doPulse = ($request.pulse -eq $true)
      Move-EabPointer $toX $toY $duration $doPulse
      Reply @{
        ok = $true
        desktop = 'current'
        pointer = @{ x = $toX; y = $toY }
        note = '光标已画在当前桌面；它点得穿、也不抢焦点，可以直接在它下面继续 click'
      }
    }
    # ── 可见层：框出目标区域并带一句说明 ──
    'annotate' {
      if ($script:Isolated) {
        Reply @{ ok = $true; skipped = 'isolated'; desktop = 'isolated'; note = '独立桌面是隐藏桌面，标注只画在当前桌面' }
      }
      if ($null -eq $request.x -or $null -eq $request.y -or $null -eq $request.width -or $null -eq $request.height) {
        Reply @{ ok = $false; error = 'annotate 需要 x/y/width/height（屏幕物理像素）' }
      }
      if ([int]$request.width -le 0 -or [int]$request.height -le 0) { Reply @{ ok = $false; error = 'annotate 的 width/height 必须大于 0' } }
      Ensure-EabOverlay
      $script:AnnoOn = $true
      $script:AnnoX = [int]$request.x; $script:AnnoY = [int]$request.y
      $script:AnnoW = [int]$request.width; $script:AnnoH = [int]$request.height
      $script:AnnoLabel = [string]$request.label
      $hold = 2500
      if ($null -ne $request.holdMs) { $hold = [int]$request.holdMs }
      $script:AnnoUntil = (Get-Date).AddMilliseconds($hold)
      Render-EabOverlay
      [System.Windows.Forms.Application]::DoEvents()
      Reply @{
        ok = $true
        desktop = 'current'
        annotation = @{ x = $script:AnnoX; y = $script:AnnoY; width = $script:AnnoW; height = $script:AnnoH }
        note = '标注停在屏幕上，到下一条动作或 holdMs 到期才消失'
      }
    }
    # ── 可见层：收手 ──
    'pointerHide' {
      Hide-EabOverlay
      Reply @{ ok = $true; desktop = $(if ($script:Isolated) { 'isolated' } else { 'current' }) }
    }
    'overlayStatus' {
      Reply @{
        ok = $true
        overlayReady = [bool]($script:OverlayForm)
        pointerWin = @{ visible = [bool]($script:OvPointer -and $script:OvPointer.Visible); x = $(if ($script:OvPointer) { $script:OvPointer.Location.X } else { 0 }); y = $(if ($script:OvPointer) { $script:OvPointer.Location.Y } else { 0 }) }
        annoWin = @{ visible = [bool]($script:OvAnno -and $script:OvAnno.Visible); x = $(if ($script:OvAnno) { $script:OvAnno.Location.X } else { 0 }); y = $(if ($script:OvAnno) { $script:OvAnno.Location.Y } else { 0 }) }
        chipWin = @{ exists = [bool]$script:OvChip; visible = [bool]($script:OvChip -and $script:OvChip.Visible); x = $(if ($script:OvChip) { $script:OvChip.Location.X } else { 0 }); y = $(if ($script:OvChip) { $script:OvChip.Location.Y } else { 0 }); w = $script:OvChipW; h = $script:OvChipH; label = $script:AnnoLabel }
        screen = @{ x = $script:OverlayVX; y = $script:OverlayVY; width = $script:OverlayVW; height = $script:OverlayVH }
        pointerVisible = [bool]$script:PointerOn
        annotationVisible = [bool]$script:AnnoOn
      }
    }
    'windows' {
      $windows = @(Get-TopWindows)
      # 模态对话框（「导出为」「另存为」「确认」）是带属主的窗口，常规枚举收不到，
      # 但它是任务必须走的一步，挨着主窗口一起给出来并标 dialog=true。
      $dialogs = @(Get-DialogItems)
      foreach ($item in $dialogs) { $windows += $item }
      $blocked = @($windows | Where-Object { -not $_.dialog -and -not [EabWin]::IsEnabled([IntPtr]$_.windowId) } | ForEach-Object { $_.title })
      $payload = @{ ok = $true; windows = @($windows); count = $windows.Count; dialogCount = $dialogs.Count }
      if ($dialogs.Count -gt 0) {
        $payload.note = '有对话框开着（dialog=true）：先在上面操作或关掉它，主窗口在对话框关闭前不能点'
        $payload.dialogs = @($dialogs | ForEach-Object { $_.title })
      } elseif ($blocked.Count -gt 0) {
        $payload.note = "这些窗口是灰的（被对话框挡住但没枚举到）：$($blocked -join '、')"
      }
      Reply $payload
    }
    'status' {
      $point = [System.Drawing.Point]::new(0, 0)
      [void][EabWin]::GetCursorPos([ref]$point)
      $foreground = [EabWin]::GetForegroundWindow()
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($foreground, $title, 512)
      Reply @{ ok = $true; cursor = @{ x = $point.X; y = $point.Y }; foreground = @{ windowId = $foreground.ToInt64(); title = $title.ToString() } }
    }
    'focus' {
      $window = Find-Window
      if ($window -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '没有找到目标窗口' } }
      [void][EabWin]::ShowWindow($window, 9)
      # D374：单纯 SetForegroundWindow 在宿主（后台进程）里常被系统拒绝——返回 true 但前台没换，
      # 半句「切到 xxx」看着成功其实没切。改走 Restore-Foreground（SetForegroundWindow → ALT 解锁
      # → SwitchToThisWindow 三级），并用 GetForegroundWindow 复验后才回 ok。
      Start-Sleep -Milliseconds 40
      $took = Restore-Foreground $window
      Start-Sleep -Milliseconds 120
      $now = [EabWin]::GetForegroundWindow()
      Reply @{ ok = $true; windowId = $window.ToInt64(); foreground = ($now -eq $window); actualWindowId = $now.ToInt64() }
    }
    'window' {
      $window = Find-Window
      if ($window -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '没有找到目标窗口' } }
      $state = [string]$request.state
      if ($state -eq 'minimize') { [void][EabWin]::ShowWindow($window, 6) }
      elseif ($state -eq 'maximize') { [void][EabWin]::ShowWindow($window, 3) }
      elseif ($state -eq 'restore') { [void][EabWin]::ShowWindow($window, 9) }
      elseif ($state -eq 'close') { [void][EabWin]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
      else { Reply @{ ok = $false; error = "不支持的窗口状态：$state" } }
      Reply @{ ok = $true; windowId = $window.ToInt64(); state = $state }
    }
    'launch' {
      $target = [string]$request.target
      if (-not $target.Trim()) { Reply @{ ok = $false; error = 'launch 需要 target' } }
      $args = [string]$request.arguments
      $cwd = [string]$request.cwd
      # noWait：只要「发出去了」就行（语音半句早动作、连着做好几步时用）。
      # 默认仍等窗口出现，因为模型下一步 type/key 需要一个 windowId。
      $noWait = ($request.noWait -eq $true)
      # D372：目录（文件夹）交给资源管理器打开。直接 Start-Process 一个目录会报
      # 「无法完全运行此命令，因为系统找不到所需的全部信息」——实测 15/35ms 就这么失败。
      if (Test-Path -LiteralPath $target -PathType Container) {
        $startedDir = Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + ($target -replace '"', '') + '"') -PassThru
        if ($noWait) {
          Reply @{ ok = $true; target = $target; via = 'explorer'; pid = $startedDir.Id; noWait = $true }
        }
        Start-Sleep -Milliseconds 300
        Reply @{ ok = $true; target = $target; via = 'explorer'; pid = $startedDir.Id }
      }
      # D369：快捷方式（.lnk）在 noWait 下交给 cmd 的 start 解析。
      # 为什么不用 Start-Process：
      #   1) 资源管理器那条 File Explorer.lnk 用 Start-Process 直接报「系统找不到所需的全部信息」；
      #   2) 注册表编辑器这类启动慢的 .lnk，Start-Process -PassThru 实测 1.4–3.7 秒，还会把宿主卡到超时。
      # cmd start 两个都认，实测 199–243ms。
      if ($noWait -and $target -match '\.lnk$') {
        $quoted = '"' + ($target -replace '"', '') + '"'
        $out = & cmd.exe /c "start `"`" $quoted" 2>&1
        if ($LASTEXITCODE -ne 0) {
          Reply @{ ok = $false; target = $target; error = (($out | Out-String).Trim() -replace '\s+', ' '); via = 'shell' }
        }
        Reply @{ ok = $true; target = $target; via = 'shell'; noWait = $true }
      }
      # 协议地址（ms-settings:、shell:、控制面板 cpl、http…）Start-Process 认不出来，
      # 一律报“找不到所需信息”。交给 cmd 的 start 解析，系统设置这类页面才打得开。
      if ($target -match '^[a-zA-Z][a-zA-Z0-9+.\-]*:' -and -not [System.IO.Path]::IsPathRooted($target)) {
        $quoted = '"' + ($target -replace '"', '') + '"'
        $null = & cmd.exe /c "start `"`" $quoted" 2>&1
        if ($noWait) { Reply @{ ok = $true; target = $target; via = 'shell'; noWait = $true } }
        Start-Sleep -Milliseconds 260
        Reply @{ ok = $true; target = $target; via = 'shell' }
      }
      $startArgs = @{}
      if ($args.Trim()) { $startArgs['ArgumentList'] = $args }
      if ($cwd.Trim()) { $startArgs['WorkingDirectory'] = $cwd }
      $started = Start-Process -FilePath $target -PassThru @startArgs
      if ($noWait) {
        Reply @{ ok = $true; pid = $started.Id; target = $target; windowId = $null; noWait = $true; note = 'noWait 模式下不等窗口；下一步要动手先用 windows 按标题找 windowId' }
      }
      Start-Sleep -Milliseconds 220
      # 把新窗口的 windowId 一起带回：模型下一步 type/key 不带窗口时只能打给前台，
      # 而前台常常是 EAB 自己的聊天窗口（实测把「hello eab」打进了聊天输入框）。
      $window = $null
      $deadline = (Get-Date).AddSeconds(4)
      while ((Get-Date) -lt $deadline) {
        $window = @(Get-TopWindows | Where-Object { $_.pid -eq $started.Id } | Select-Object -First 1)
        if ($window.Count -gt 0) { break }
        Start-Sleep -Milliseconds 250
      }
      if ($window.Count -gt 0) {
        $hit = $window[0]
        Reply @{ ok = $true; pid = $started.Id; target = $target; windowId = $hit.windowId; title = $hit.title; note = '下一步 type/key/axSnapshot 请带上这个 windowId，不要依赖前台' }
      }
      Reply @{ ok = $true; pid = $started.Id; target = $target; windowId = $null; note = '这个程序暂时没有可见窗口；下一步先用 windows 按标题找窗口再动手' }
    }
    'move' {
      Move-Cursor ([int]$request.x) ([int]$request.y)
      Reply @{ ok = $true; x = [int]$request.x; y = [int]$request.y }
    }
    'click' {
      $button = ([string]$request.button).Trim().ToLowerInvariant()
      if (-not $button) { $button = 'left' }
      $count = [Math]::Max(1, [Math]::Min(3, [int]$request.count))
      $noFocus = ($request.noFocus -ne $false)
      # 给了 ref 就直接走控件（等于 axClick），鼠标一动不动。
      $ref = ([string]$request.ref).Trim()
      if ($ref) {
        Ax-RequireUia
        $target = Ax-Target
        $pattern = Ax-Activate $target.element
        if ($pattern) {
          Start-Sleep -Milliseconds 80
          Reply (Ax-Result $target $pattern @{ requested = 'click'; noFocus = $true })
        }
        $rect = $target.element.Current.BoundingRectangle
        if ($rect.IsEmpty -or $rect.Width -lt 2 -or $rect.Height -lt 2) {
          Reply @{ ok = $false; error = "控件 $ref 没有可点区域，请先 axSnapshot 换一个 ref" }
        }
        $cx = [int]($rect.X + $rect.Width / 2)
        $cy = [int]($rect.Y + $rect.Height / 2)
        $null = Press-At $cx $cy $button $count ([IntPtr]$target.windowId)
        Start-Sleep -Milliseconds 120
        Reply (Ax-Result $target 'coords' @{ fallback = $true; x = $cx; y = $cy; desktop = $(if ($script:Isolated) { 'isolated' } else { 'current' }) })
      }
      $hasPoint = ($null -ne $request.x -and $null -ne $request.y)
      $x = [int]$request.x
      $y = [int]$request.y
      # 坐标点击先做 UIA 命中测试：点中一个有 Invoke/Toggle/Select 模式的控件就原地触发它，
      # 不移动鼠标、不激活窗口。自绘区域、文本区、双击、右键没有对应模式，退回真实输入。
      if ($hasPoint -and $noFocus -and $button -eq 'left' -and $count -eq 1) {
        $hit = Ax-HitTestPoint $x $y
        if ($null -ne $hit) {
          $hitType = 'Unknown'
          $hitName = ''
          try { $hitType = Ax-ControlName $hit } catch { $hitType = 'Unknown' }
          try { $hitName = [string]$hit.Current.Name } catch { $hitName = '' }
          $pattern = Ax-Activate $hit
          if ($pattern) {
            Start-Sleep -Milliseconds 80
            Reply @{ ok = $true; via = 'ax'; pattern = $pattern; x = $x; y = $y; controlType = $hitType; name = $hitName; noFocus = $true }
          }
        }
      }
      if ($hasPoint) { $null = Press-At $x $y $button $count }
      else { if (-not $script:Isolated) { Click-Button $button $count } }
      Start-Sleep -Milliseconds 60
      Reply @{ ok = $true; via = 'input'; button = $button; count = $count; x = $x; y = $y; noFocus = $false; desktop = $(if ($script:Isolated) { 'isolated' } else { 'current' }) }
    }
    'drag' {
      $fromX = [int]$request.fromX
      $fromY = [int]$request.fromY
      $toX = [int]$request.toX
      $toY = [int]$request.toY
      Move-Cursor $fromX $fromY
      [EabWin]::mouse_event($LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 80
      $steps = 20
      for ($i = 1; $i -le $steps; $i++) {
        $x = [int]($fromX + (($toX - $fromX) * $i / $steps))
        $y = [int]($fromY + (($toY - $fromY) * $i / $steps))
        [void][EabWin]::SetCursorPos($x, $y)
        Start-Sleep -Milliseconds 18
      }
      [EabWin]::mouse_event($LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
      Reply @{ ok = $true; from = @{ x = $fromX; y = $fromY }; to = @{ x = $toX; y = $toY } }
    }
    'scroll' {
      if ($null -ne $request.x -and $null -ne $request.y) { Move-Cursor ([int]$request.x) ([int]$request.y) }
      $notches = [int]$request.delta
      if ($notches -eq 0) { $notches = 3 }
      $notches = [Math]::Max(-30, [Math]::Min(30, $notches))
      [EabWin]::mouse_event($WHEEL, 0, 0, ($notches * 120), [UIntPtr]::Zero)
      Reply @{ ok = $true; delta = $notches }
    }
    'key' {
      $combo = [string]$request.key
      if (-not $combo.Trim()) { Reply @{ ok = $false; error = 'key 需要按键组合' } }
      # 独立桌面拿不到键盘焦点，只支持单键（enter/tab/esc/方向键等）的 PostMessage
      if ($script:Isolated) {
        $window = Find-Window
        if ($window -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '独立桌面里没有窗口，先 virtualLaunch 起应用' } }
        $parts = @($combo.Split('+') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        if ($parts.Count -ne 1) {
          Reply @{ ok = $false; error = "独立桌面只支持单键（enter/tab/esc/方向键），组合键请改用 axInvoke 等控件动作或虚拟桌面里的快捷键语义动作" }
        }
        $virtualKey = Get-VirtualKey $parts[0]
        $targetChild = [EabWin]::FindChildOfClass($window, 'Edit')
        if ($targetChild -eq [IntPtr]::Zero) { $targetChild = $window }
        [void][EabWin]::PostMessage($targetChild, 0x0100, [IntPtr]$virtualKey, [IntPtr]0)
        Start-Sleep -Milliseconds 40
        [void][EabWin]::PostMessage($targetChild, 0x0101, [IntPtr]$virtualKey, [IntPtr]0)
        Start-Sleep -Milliseconds 80
        Reply @{ ok = $true; via = 'postmessage'; key = $parts[0]; desktop = 'isolated'; focused = $false }
      }
      # 快捷键只能落到前台窗口；目标窗口不在前台时明确把它提上来，并在结果里说实话。
      $focused = Bring-Foreground (Find-Window)
      Send-Combo $combo
      Start-Sleep -Milliseconds 60
      Reply @{ ok = $true; via = 'input'; key = $combo; focused = $focused }
    }
    'type' {
      $text = [string]$request.text
      if (-not $text) { Reply @{ ok = $false; error = 'type 需要 text' } }
      $noFocus = ($request.noFocus -ne $false)
      $mode = ([string]$request.mode).Trim().ToLowerInvariant()
      $method = ([string]$request.inputMethod).Trim().ToLowerInvariant()
      $append = ($mode -ne 'replace')
      $needKeys = ($request.enter -eq $true)
      $ref = ([string]$request.ref).Trim()
      # ⓞ 独立桌面：没有前台焦点，一律 PostMessage 进编辑控件（无编辑控件则按字符点同名按钮）
      if ($script:Isolated) {
        $window = Find-Window
        if ($window -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '独立桌面里没有窗口，先 virtualLaunch 起应用再输入' } }
        $sent = Send-VdText $window $text
        if ($needKeys) {
          $edit = [IntPtr]$sent.target
          if ($edit -eq [IntPtr]::Zero) { $edit = $window }
          [void][EabWin]::PostMessage($edit, 0x0100, [IntPtr]13, [IntPtr]0)
          [void][EabWin]::PostMessage($edit, 0x0101, [IntPtr]13, [IntPtr]0)
          Start-Sleep -Milliseconds 60
        }
        Reply @{
          ok = ($sent.sent -gt 0)
          via = $sent.via
          chars = $text.Length
          sent = $sent.sent
          windowId = $window.ToInt64()
          desktop = 'isolated'
          focused = $false
          error = $(if ($sent.sent -le 0) { '这个窗口既没有编辑控件、也没有同名按钮，独立桌面里打不进字' } else { $null })
        }
      }
      # ① 指定了 ref 且不需要回车：直接给控件写值（ValuePattern），不抢焦点、不碰剪贴板。
      if ($ref -and $noFocus -and -not $needKeys -and $method -ne 'clipboard') {
        Ax-RequireUia
        $target = Ax-Target
        if (Ax-SetText $target.element $text $append) {
          Start-Sleep -Milliseconds 60
          Reply (Ax-Result $target 'value' @{
            chars = $text.Length
            mode = $(if ($append) { 'append' } else { 'replace' })
            noFocus = $true
          })
        }
        # 控件不支持 ValuePattern（自绘输入框、网页画布）：聚焦它再打字，焦点会被抢走，如实标注。
        try { $target.element.SetFocus() } catch { }
        Start-Sleep -Milliseconds 100
        [EabWin]::SendUnicode($text)
        Start-Sleep -Milliseconds 120
        if ($needKeys) { Send-Combo 'enter'; Start-Sleep -Milliseconds 60 }
        Reply (Ax-Result $target 'focusType' @{ chars = $text.Length; focused = $true; note = '控件不支持直接写值，已聚焦后用键盘输入' })
      }
      # ② 没有 ref：前台窗口就是输入目标，先试前台的焦点控件能不能直接写值。
      if ($noFocus -and -not $needKeys -and $method -ne 'clipboard') {
        $handle = Find-Window
        $foreground = [EabWin]::GetForegroundWindow()
        if ($handle -eq [IntPtr]::Zero -or $handle -eq $foreground) {
          $element = The-ForegroundElement
          if ($null -ne $element) {
            if (Ax-SetText $element $text $append) {
              Start-Sleep -Milliseconds 60
              $type = 'Unknown'
              $name = ''
              try { $type = Ax-ControlName $element } catch { $type = 'Unknown' }
              try { $name = [string]$element.Current.Name } catch { $name = '' }
              Reply @{ ok = $true; via = 'value'; controlType = $type; name = $name; chars = $text.Length; mode = $(if ($append) { 'append' } else { 'replace' }); noFocus = $true }
            }
          }
        }
      }
      # ③ 兜底：键盘输入。目标窗口不在前台时只能提上来，结果里标 focused=true。
      $focused = Bring-Foreground (Find-Window)
      # 键盘通道没有「替换」原语，用 ctrl+a 全选再打，让 mode=replace 和控件通道行为一致。
      if (-not $append) {
        Send-Combo 'ctrl+a'
        Start-Sleep -Milliseconds 160
      }
      if ($method -eq 'clipboard') {
        $old = ''
        $hadText = $false
        try {
          $old = [System.Windows.Forms.Clipboard]::GetText()
          $hadText = $true
        } catch {
          $hadText = $false
        }
        [System.Windows.Forms.Clipboard]::SetText($text)
        Start-Sleep -Milliseconds 80
        Send-Combo 'ctrl+v'
        Start-Sleep -Milliseconds 650
        try {
          if ($hadText -and $old) { [System.Windows.Forms.Clipboard]::SetText($old) }
          elseif ($hadText) { [System.Windows.Forms.Clipboard]::Clear() }
        } catch {
          # 剪贴板恢复失败不影响已完成的输入
        }
      } else {
        [EabWin]::SendUnicode($text)
        Start-Sleep -Milliseconds 150
      }
      if ($needKeys) {
        Send-Combo 'enter'
        Start-Sleep -Milliseconds 80
      }
      Reply @{ ok = $true; via = 'input'; chars = $text.Length; enter = $needKeys; focused = $focused; method = $(if ($method -eq 'clipboard') { 'clipboard' } else { 'unicode' }) }
    }
    'clipboardRead' {
      # 隐藏桌面和当前桌面同属一个窗口站，系统剪贴板是共用的一份（CreateDesktop 隔离不了它）。
      # 隔离的意义就是「不碰你桌面上的东西」，所以这里直接拒绝，别把用户剪贴板内容读给模型。
      if ($script:Isolated) {
        Reply @{ ok = $false; desktop = 'isolated'; blocked = 'clipboard'; error = '独立桌面与当前桌面共用系统剪贴板，隔离期间不读剪贴板。需要内容请截图或 axSnapshot。' }
      }
      $text = ''
      try { $text = [System.Windows.Forms.Clipboard]::GetText() } catch { $text = '' }
      Reply @{ ok = $true; text = $text }
    }
    'clipboardWrite' {
      if ($script:Isolated) {
        Reply @{ ok = $false; desktop = 'isolated'; blocked = 'clipboard'; error = '独立桌面与当前桌面共用系统剪贴板，隔离期间不写剪贴板（会覆盖你复制的东西）。输入文字用 type。' }
      }
      [System.Windows.Forms.Clipboard]::SetText([string]$request.text)
      Reply @{ ok = $true }
    }
    'axSnapshot' {
      Ax-RequireUia
      $handle = Find-Window
      if ($handle -eq [IntPtr]::Zero) {
        if ($script:Isolated) {
          $virtual = @(Get-VdWindows)
          if ($virtual.Count -gt 0) { $handle = [IntPtr]$virtual[0].windowId }
        } else {
          $foreground = [EabWin]::GetForegroundWindow()
          if ($foreground -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '没有找到目标窗口' } }
          $handle = $foreground
        }
        if ($handle -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = $script:VdError } }
      }
      $requestedId = [int64]$request.windowId
      if ($requestedId -gt 0 -and $handle.ToInt64() -ne $requestedId) {
        Reply @{ ok = $false; error = '目标窗口已经关闭，请重新 axSnapshot' }
      }
      $maxElements = [int]$request.maxElements
      if ($maxElements -le 0) { $maxElements = 120 }
      if ($maxElements -gt 400) { $maxElements = 400 }
      $maxDepth = [int]$request.depth
      if ($maxDepth -le 0) { $maxDepth = 12 }
      if ($maxDepth -gt 30) { $maxDepth = 30 }
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($handle, $title, 512)
      $elements = Ax-Snapshot $handle $maxElements $maxDepth
      $windowId = $handle.ToInt64()
      Ax-SaveCache $windowId $elements
      # 一个能点/能写值的控件都没有时，说明这个窗口是自绘或不完整 UIA，直接告诉模型改用键盘，
      # 免得它照着坐标盲点把界面点乱。
      $actionable = @($elements | Where-Object { $_.patterns -or $_.focusable })
      $hint = '优先用 axInvoke / axSetValue / axFocus / axSelect 按 ref 操作；ref 失效时重新 axSnapshot'
      if ($actionable.Count -eq 0 -and @($elements).Count -gt 0) {
        $hint = '这个窗口没有暴露可点/可写值的控件：正文看 name 或 value，输入用 action=type 走键盘（可带 target 指定窗口），不要用坐标盲点。'
      }
      Reply @{
        ok = $true
        windowId = $windowId
        title = $title.ToString()
        count = @($elements).Count
        actionable = $actionable.Count
        truncated = (@($elements).Count -ge $maxElements)
        maxDepth = $maxDepth
        desktop = $(if ($script:Isolated) { 'isolated' } else { 'current' })
        hint = $hint
        elements = @($elements)
      }
    }
    'axFind' {
      Ax-RequireUia
      $handle = Find-Window
      if ($handle -eq [IntPtr]::Zero) {
        if ($script:Isolated) {
          $virtual = @(Get-VdWindows)
          if ($virtual.Count -gt 0) { $handle = [IntPtr]$virtual[0].windowId }
        } else {
          $foreground = [EabWin]::GetForegroundWindow()
          if ($foreground -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '没有找到目标窗口' } }
          $handle = $foreground
        }
        if ($handle -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = $script:VdError } }
      }
      $requestedId = [int64]$request.windowId
      if ($requestedId -gt 0 -and $handle.ToInt64() -ne $requestedId) {
        Reply @{ ok = $false; error = '目标窗口已经关闭，请重新 axSnapshot' }
      }
      $queryText = ([string]$request.query).Trim()
      $originalQuery = $queryText
      $autoId = ([string]$request.automationId).Trim()
      $explicitType = ([string]$request.controlType).Trim()
      $exact = [bool]$request.exact
      $maxResults = [int]$request.maxResults
      if ($maxResults -le 0) { $maxResults = 8 }
      if ($maxResults -gt 30) { $maxResults = 30 }
      $maxElements = [int]$request.maxElements
      if ($maxElements -le 0) { $maxElements = 400 }
      if ($maxElements -gt 400) { $maxElements = 400 }
      $maxDepth = [int]$request.depth
      if ($maxDepth -le 0) { $maxDepth = 20 }
      if ($maxDepth -gt 30) { $maxDepth = 30 }
      # 角色别名：支持「确定按钮」「按钮」这类说法，也支持 controlType=Button。
      $roleTypes = @()
      if ($explicitType) {
        $roleTypes = @(Ax-ControlTypesFor $explicitType)
        if ($roleTypes.Count -eq 0) { $roleTypes = @($explicitType) }
      } else {
        foreach ($suffix in @('下拉菜单', '输入框', '文本框', '编辑框', '复选框', '单选框', '标签页', '选项卡', '列表项', '菜单项', '按钮', '菜单', '列表', '链接', '滑块', '树节点', '窗口')) {
          if ($queryText.Length -gt $suffix.Length -and $queryText.EndsWith($suffix)) {
            $roleTypes = @(Ax-ControlTypesFor $suffix)
            $queryText = $queryText.Substring(0, $queryText.Length - $suffix.Length).Trim()
            break
          }
        }
        if ($roleTypes.Count -eq 0 -and $queryText) {
          $parts = @($queryText -split '\s+')
          if ($parts.Count -gt 1) {
            $tailRole = @(Ax-ControlTypesFor $parts[$parts.Count - 1])
            if ($tailRole.Count -gt 0) {
              $roleTypes = $tailRole
              $queryText = ($parts[0..($parts.Count - 2)] -join ' ').Trim()
            }
          }
        }
        if ($roleTypes.Count -eq 0 -and $queryText) {
          $wholeRole = @(Ax-ControlTypesFor $queryText)
          if ($wholeRole.Count -gt 0) { $roleTypes = $wholeRole; $queryText = '' }
        }
      }
      if (-not $queryText -and -not $autoId -and $roleTypes.Count -eq 0) {
        Reply @{ ok = $false; error = 'axFind 需要 query（控件名）或 automationId / controlType' }
      }
      $elements = @(Ax-Snapshot $handle $maxElements $maxDepth)
      $windowId = $handle.ToInt64()
      Ax-SaveCache $windowId $elements
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($handle, $title, 512)
      $hits = New-Object System.Collections.ArrayList
      foreach ($element in $elements) {
        $score = 0
        if ($autoId) {
          if (-not [string]::Equals([string]$element.automationId, $autoId, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
          $score += 80
        }
        if ($roleTypes.Count -gt 0) {
          if (-not (Ax-RoleMatch $element $roleTypes)) { continue }
          $score += 25
        }
        if ($queryText) {
          $nameHit = Ax-TextHit ([string]$element.name) $queryText $exact
          $autoHit = Ax-TextHit ([string]$element.automationId) $queryText $exact
          $valueHit = Ax-TextHit ([string]$element.value) $queryText $exact
          $classHit = Ax-TextHit ([string]$element.className) $queryText $exact
          if (-not ($nameHit -or $autoHit -or $valueHit -or $classHit)) { continue }
          if ($nameHit) {
            if ($exact) { $score += 100 }
            elseif (([string]$element.name).StartsWith($queryText, [System.StringComparison]::OrdinalIgnoreCase)) { $score += 75 }
            else { $score += 45 }
          }
          if ($autoHit) { $score += 80 }
          if ($valueHit) { $score += 20 }
          if ($classHit) { $score += 10 }
        }
        if ($element.patterns -or $element.focusable) { $score += 12 }
        $hits.Add([pscustomobject]@{
          ref = $element.ref
          type = $element.type
          name = $element.name
          automationId = $element.automationId
          className = $element.className
          patterns = $element.patterns
          state = $element.state
          bounds = $element.bounds
          value = $element.value
          score = $score
        }) | Out-Null
      }
      $sorted = @($hits | Sort-Object -Property @{ Expression = { $_.score }; Descending = $true }, @{ Expression = { $_.name }; Descending = $false })
      $results = @($sorted | Select-Object -First $maxResults)
      $suggestions = @()
      if ($results.Count -eq 0) {
        $suggestions = @($elements | Where-Object { $_.name -or $_.patterns -or $_.focusable } | Select-Object -First 6 | ForEach-Object {
          [pscustomobject]@{ ref = $_.ref; type = $_.type; name = $_.name; patterns = $_.patterns }
        })
      }
      $hint = $(if ($results.Count -gt 0) {
        '结果里的 ref 可直接传给 axInvoke / axSetValue / axFocus / axSelect；ref 失效时重新 axFind 或 axSnapshot'
      } else {
        '没有匹配的控件：可以换 query，或先 axSnapshot 看完整控件树；上面的 suggestions 是当前窗口里较可用的元素'
      })
      Reply @{
        ok = $true
        windowId = $windowId
        title = $title.ToString()
        query = $originalQuery
        text = $(if ($originalQuery -ne $queryText -and $queryText) { $queryText } else { $null })
        automationId = $(if ($autoId) { $autoId } else { $null })
        controlType = $(if ($roleTypes.Count -gt 0) { ($roleTypes -join ',') } else { $null })
        count = $hits.Count
        truncated = ($hits.Count -gt $maxResults)
        desktop = $(if ($script:Isolated) { 'isolated' } else { 'current' })
        hint = $hint
        results = @($results)
        suggestions = @($suggestions)
      }
    }
    'axFocus' {
      Ax-RequireUia
      $target = Ax-Target
      $target.element.SetFocus()
      Start-Sleep -Milliseconds 60
      Reply (Ax-Result $target 'focus' $null)
    }
    'axSetValue' {
      Ax-RequireUia
      $target = Ax-Target
      $text = [string]$request.text
      $holder = $null
      if (Ax-PatternObject $target.element ([System.Windows.Automation.ValuePattern]::Pattern) ([ref]$holder)) {
        $valuePattern = $holder -as [System.Windows.Automation.ValuePattern]
        if ($null -ne $valuePattern -and -not [bool]$valuePattern.Current.IsReadOnly) {
          $valuePattern.SetValue($text)
          Start-Sleep -Milliseconds 60
          Reply (Ax-Result $target 'value' @{ chars = $text.Length })
        }
      }
      # 独立桌面：没有 ValuePattern 时不能靠「聚焦 + ctrl+v」——键盘落在当前桌面的前台窗口上，
      # 而且系统剪贴板是共用的。改为按元素所在窗口 PostMessage 逐字打字。
      if ($script:Isolated) {
        $win = [IntPtr]::Zero
        try { $win = [IntPtr]$target.element.Current.NativeWindowHandle } catch { $win = [IntPtr]::Zero }
        if ($win -eq [IntPtr]::Zero) { $win = Find-Window }
        $sentVd = Send-VdText $win $text
        Reply (Ax-Result $target 'wmchar' @{ chars = $text.Length; sent = $sentVd.sent; desktop = 'isolated'; note = '控件不支持直接写值，已在独立桌面里逐字发送' })
      }
      # 没有 ValuePattern（比如网页编辑器、某些 Win32 输入框）：聚焦后粘贴，仍不走坐标。
      $target.element.SetFocus()
      Start-Sleep -Milliseconds 120
      $previous = ''
      $hadText = $false
      try { $previous = [System.Windows.Forms.Clipboard]::GetText(); $hadText = $true } catch { $hadText = $false }
      [System.Windows.Forms.Clipboard]::SetText($text)
      Start-Sleep -Milliseconds 80
      Send-Combo 'ctrl+v'
      Start-Sleep -Milliseconds 500
      try {
        if ($hadText -and $previous) { [System.Windows.Forms.Clipboard]::SetText($previous) } else { [System.Windows.Forms.Clipboard]::Clear() }
      } catch { }
      Reply (Ax-Result $target 'paste' @{ chars = $text.Length })
    }
    'axToggle' {
      Ax-RequireUia
      $target = Ax-Target
      $holder = $null
      if (-not (Ax-PatternObject $target.element ([System.Windows.Automation.TogglePattern]::Pattern) ([ref]$holder))) {
        Reply @{ ok = $false; error = "控件 $($target.item.ref)（$($target.item.type)）不支持勾选切换" }
      }
      $togglePattern = $holder -as [System.Windows.Automation.TogglePattern]
      $togglePattern.Toggle()
      Start-Sleep -Milliseconds 60
      Reply (Ax-Result $target 'toggle' @{ state = [string]$togglePattern.Current.ToggleState })
    }
    'axSelect' {
      Ax-RequireUia
      $target = Ax-Target
      $option = ([string]$request.option).Trim()
      if (-not $option) { Reply @{ ok = $false; error = 'axSelect 需要 option（要选中的项目名）' } }
      $holder = $null
      if (Ax-PatternObject $target.element ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        $selectItem = $holder -as [System.Windows.Automation.SelectionItemPattern]
        $selectItem.Select()
        Start-Sleep -Milliseconds 60
        Reply (Ax-Result $target 'selectItem' @{ option = $target.item.name })
      }
      $expandHolder = $null
      if (Ax-PatternObject $target.element ([System.Windows.Automation.ExpandCollapsePattern]::Pattern) ([ref]$expandHolder)) {
        $expand = $expandHolder -as [System.Windows.Automation.ExpandCollapsePattern]
        if ([string]$expand.Current.ExpandCollapseState -ne 'Expanded') { $expand.Expand(); Start-Sleep -Milliseconds 260 }
      }
      $byName = $null
      try {
        $byName = $target.element.FindFirst($script:TScope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($script:AE::NameProperty, $option)))
      } catch { $byName = $null }
      if ($null -eq $byName) {
        try {
          $byName = $target.element.FindFirst($script:TScope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($script:AE::NameProperty, $option, [System.Windows.Automation.PropertyConditionFlags]::IgnoreCase)))
        } catch { $byName = $null }
      }
      if ($null -eq $byName) { Reply @{ ok = $false; error = "下拉里没有找到「$option」，先 axSnapshot 看 items" } }
      $itemHolder = $null
      if (Ax-PatternObject $byName ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        $selectItem = $holder -as [System.Windows.Automation.SelectionItemPattern]
        $selectItem.Select()
        Start-Sleep -Milliseconds 60
        Reply (Ax-Result $target 'selectItem' @{ option = $option })
      }
      try { $byName.SetFocus() } catch { }
      Start-Sleep -Milliseconds 80
      Reply (Ax-Result $target 'selectFocus' @{ option = $option; note = '项目不支持 SelectionItemPattern，只做了聚焦，请确认是否选中' })
    }
    'axInvoke' {
      Ax-RequireUia
      $target = Ax-Target
      $element = $target.element
      $holder = $null
      if (Ax-PatternObject $element ([System.Windows.Automation.InvokePattern]::Pattern) ([ref]$holder)) {
        $invoke = $holder -as [System.Windows.Automation.InvokePattern]
        $invoke.Invoke()
        Start-Sleep -Milliseconds 80
        Reply (Ax-Result $target 'invoke' $null)
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.TogglePattern]::Pattern) ([ref]$holder)) {
        $toggle = $holder -as [System.Windows.Automation.TogglePattern]
        $toggle.Toggle()
        Start-Sleep -Milliseconds 80
        Reply (Ax-Result $target 'toggle' @{ state = [string]$toggle.Current.ToggleState })
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        $selectItem = $holder -as [System.Windows.Automation.SelectionItemPattern]
        $selectItem.Select()
        Start-Sleep -Milliseconds 80
        Reply (Ax-Result $target 'selectItem' $null)
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.ExpandCollapsePattern]::Pattern) ([ref]$holder)) {
        $expand = $holder -as [System.Windows.Automation.ExpandCollapsePattern]
        if ([string]$expand.Current.ExpandCollapseState -eq 'Expanded') { $expand.Collapse() } else { $expand.Expand() }
        Start-Sleep -Milliseconds 260
        Reply (Ax-Result $target 'expandCollapse' @{ state = [string]$expand.Current.ExpandCollapseState })
      }
      # 坐标兜底：控件没有任何可用模式（自绘按钮、部分网页元素）时点它的中心。
      $rect = $element.Current.BoundingRectangle
      if ($rect.IsEmpty -or $rect.Width -lt 2 -or $rect.Height -lt 2) {
        Reply @{ ok = $false; error = "控件 $($target.item.ref) 既不支持 UIA 动作、也没有可点区域，请改用截图坐标点击" }
      }
      $cx = [int]($rect.X + $rect.Width / 2)
      $cy = [int]($rect.Y + $rect.Height / 2)
      $null = Press-At $cx $cy 'left' 1 ([IntPtr]$target.windowId)
      Start-Sleep -Milliseconds 120
      Reply (Ax-Result $target 'coords' @{ fallback = $true; x = $cx; y = $cy })
    }
    'axClick' {
      Ax-RequireUia
      $target = Ax-Target
      $element = $target.element
      $holder = $null
      if (Ax-PatternObject $element ([System.Windows.Automation.InvokePattern]::Pattern) ([ref]$holder)) {
        $invoke = $holder -as [System.Windows.Automation.InvokePattern]
        $invoke.Invoke()
        Start-Sleep -Milliseconds 80
        Reply (Ax-Result $target 'invoke' $null)
      }
      if (Ax-PatternObject $element ([System.Windows.Automation.SelectionItemPattern]::Pattern) ([ref]$holder)) {
        $selectItem = $holder -as [System.Windows.Automation.SelectionItemPattern]
        $selectItem.Select()
        Start-Sleep -Milliseconds 80
        Reply (Ax-Result $target 'selectItem' $null)
      }
      $rect = $element.Current.BoundingRectangle
      if ($rect.IsEmpty -or $rect.Width -lt 2 -or $rect.Height -lt 2) {
        Reply @{ ok = $false; error = "控件 $($target.item.ref) 没有可点区域，请先 axSnapshot 换一个 ref" }
      }
      $cx = [int]($rect.X + $rect.Width / 2)
      $cy = [int]($rect.Y + $rect.Height / 2)
      $null = Press-At $cx $cy ([string]$request.button) ([int]$request.count) ([IntPtr]$target.windowId)
      Start-Sleep -Milliseconds 120
      Reply (Ax-Result $target 'coords' @{ fallback = $true; x = $cx; y = $cy })
    }
    # ── 独立桌面（P2）：virtualCreate / virtualLaunch / virtualStatus / virtualClose / screenshot ──
    'virtualCreate' {
      $err = ''
      $handle = [EabWin]::EnsureDesktop($script:VdName, [ref]$err)
      if ($handle -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = "独立桌面创建失败：$err" } }
      $script:VdHandle = $handle
      $launched = ''
      $pidValue = 0
      $launchError = ''
      $skipped = $false
      $target = ([string]$request.target).Trim()
      if ($target) {
        $exe = Resolve-VdExe $target
        if (-not $exe) {
          $launchError = "独立桌面里只能起确定的 exe，找不到「$target」；协议地址（ms-settings: 等）依赖 shell，开不了"
        } else {
          # 桌面是跨调用活着的：同名 exe 已经在里面跑着就不要再拉一个（模型很容易重复 virtualCreate）
          $processName = [System.IO.Path]::GetFileNameWithoutExtension($exe)
          $already = @(New-WindowItems ([EabWin]::DesktopTopWindows($handle)) | Where-Object { $_.process -eq $processName })
          if ($already.Count -gt 0 -and $request.relaunch -ne $true) {
            $skipped = $true
            $launched = $exe
            $pidValue = [int]$already[0].pid
          } else {
            $pidValue = [EabWin]::LaunchOnDesktop($script:VdName, $exe, [string]$request.arguments, [ref]$launchError)
            $launched = $exe
          }
        }
        Start-Sleep -Milliseconds 400
      }
      # 别用固定 sleep 赌窗口出来的时间：新桌面上第一次拉起进程，窗口可能晚到 4-6 秒，
      # 赌早了返回 windowCount=0，模型会误判成「没起来」再补一次 virtualLaunch，白跑一轮。
      $windows = @(Wait-VdWindow -Handle $handle -ProcessId $pidValue -TimeoutMs 6000)
      # Store/UWP 应用（计算器、设置、新版画图）会把窗口托管到用户桌面，隐藏桌面里一个窗口都不会有
      $hint = $null
      if ($launched -and $windows.Count -eq 0) {
        $hint = '应用起来了但独立桌面上没有窗口：它大概是 Store/UWP 应用（计算器、设置、画图这类），窗口托管在用户桌面，独立桌面接不住；这类应用请用 desktop=current 在前台做。'
      }
      Reply @{
        ok = $true
        desktop = 'isolated'
        desktopName = $script:VdName
        created = $true
        launched = $launched
        relaunchSkipped = $skipped
        pid = $pidValue
        windowCount = $windows.Count
        windows = $windows
        hint = $hint
        error = $(if ($launchError) { $launchError } else { $null })
      }
    }
    'virtualLaunch' {
      $target = ([string]$request.target).Trim()
      if (-not $target) { Reply @{ ok = $false; error = 'virtualLaunch 需要 target（exe 路径或系统应用名）' } }
      $handle = Get-VdHandle $false
      if ($handle -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = $script:VdError } }
      $exe = Resolve-VdExe $target
      if (-not $exe) { Reply @{ ok = $false; error = "找不到「$target」；请给完整 exe 路径（如 C:\Windows\System32\notepad.exe），协议地址在独立桌面里开不了" } }
      $err = ''
      $pidValue = [EabWin]::LaunchOnDesktop($script:VdName, $exe, [string]$request.arguments, [ref]$err)
      $windows = @(Wait-VdWindow -Handle $handle -ProcessId $pidValue -TimeoutMs 6000)
      Reply @{ ok = (-not $err); desktop = 'isolated'; target = $exe; pid = $pidValue; windowCount = $windows.Count; windows = $windows; error = $(if ($err) { $err } else { $null }) }
    }
    'virtualStatus' {
      $handle = Get-VdHandle $false
      $windows = @()
      if ($handle -ne [IntPtr]::Zero) { $windows = @(New-WindowItems ([EabWin]::DesktopTopWindows($handle))) }
      Reply @{
        ok = $true
        desktop = 'isolated'
        desktopName = $script:VdName
        exists = ($handle -ne [IntPtr]::Zero)
        windowCount = $windows.Count
        windows = $windows
        error = $(if ($handle -eq [IntPtr]::Zero) { $script:VdError } else { $null })
      }
    }
    'virtualClose' {
      $handle = Get-VdHandle $false
      if ($handle -eq [IntPtr]::Zero) { Reply @{ ok = $true; closed = $false; desktopName = $script:VdName; note = '独立桌面本来就没开' } }
      $killed = @()
      foreach ($item in @(New-WindowItems ([EabWin]::DesktopTopWindows($handle)))) {
        if ($item.pid -gt 0) {
          try { Stop-Process -Id $item.pid -Force -ErrorAction Stop; $killed += $item.pid } catch { }
        }
      }
      [EabWin]::ReleaseDesktop($handle)
      $script:VdHandle = [IntPtr]::Zero
      Reply @{ ok = $true; closed = $true; desktopName = $script:VdName; killed = @($killed) }
    }
    'screenshot' {
      if (-not $script:Isolated) {
        Reply @{ ok = $false; error = '前台截图由桌面端主进程负责；这个 action 只在 desktop=isolated 下走 helper' }
      }
      $handle = Get-VdHandle $false
      if ($handle -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = $script:VdError } }
      $window = Find-Window
      if ($window -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '独立桌面里没有窗口，先 virtualLaunch 起应用' } }
      $rect = [EabWin+RECT]::new()
      [void][EabWin]::GetWindowRect($window, [ref]$rect)
      $width = $rect.Right - $rect.Left
      $height = $rect.Bottom - $rect.Top
      if ($width -lt 2 -or $height -lt 2) { Reply @{ ok = $false; error = '目标窗口尺寸异常，可能已经关闭' } }
      $bmp = New-Object System.Drawing.Bitmap($width, $height)
      $graphics = [System.Drawing.Graphics]::FromImage($bmp)
      $hdc = $graphics.GetHdc()
      $captured = [EabWin]::CaptureWindow($window, $hdc)
      $graphics.ReleaseHdc($hdc)
      $graphics.Dispose()
      if (-not $captured) {
        $bmp.Dispose()
        Reply @{ ok = $false; error = 'PrintWindow 截图失败：这个窗口可能是 GPU 直出，独立桌面里截不到' }
      }
      $maxDimension = [int]$request.maxDimension
      if ($maxDimension -le 0) { $maxDimension = 1400 }
      $scale = [Math]::Min(1.0, $maxDimension / [double][Math]::Max($width, $height))
      $targetBmp = $bmp
      if ($scale -lt 0.999) {
        $scaledWidth = [Math]::Max(1, [int]($width * $scale))
        $scaledHeight = [Math]::Max(1, [int]($height * $scale))
        $scaled = New-Object System.Drawing.Bitmap($scaledWidth, $scaledHeight)
        $scaledGraphics = [System.Drawing.Graphics]::FromImage($scaled)
        $scaledGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $scaledGraphics.DrawImage($bmp, 0, 0, $scaledWidth, $scaledHeight)
        $scaledGraphics.Dispose()
        $bmp.Dispose()
        $targetBmp = $scaled
      }
      $stream = New-Object System.IO.MemoryStream
      $targetBmp.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
      $bytes = $stream.ToArray()
      $finalWidth = $targetBmp.Width
      $finalHeight = $targetBmp.Height
      $stream.Dispose()
      $targetBmp.Dispose()
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($window, $title, 512)
      Reply @{
        ok = $true
        desktop = 'isolated'
        windowId = $window.ToInt64()
        title = $title.ToString()
        screenshotBase64 = [Convert]::ToBase64String($bytes)
        screenshotMime = 'image/png'
        screenshotWidth = $finalWidth
        screenshotHeight = $finalHeight
        displayWidth = $width
        displayHeight = $height
        originX = $rect.Left
        originY = $rect.Top
      }
    }
    # ── 经典菜单栏：记事本这类 Win32 菜单不在 UIA 里，走 HMENU + WM_COMMAND ──
    'menuList' {
      $window = Find-Window
      if ($window -eq [IntPtr]::Zero) {
        if ($script:Isolated) { Reply @{ ok = $false; error = '独立桌面里没有窗口，先 virtualLaunch 起应用' } }
        $window = [EabWin]::GetForegroundWindow()
      }
      if ($window -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '没有找到目标窗口' } }
      $title = [System.Text.StringBuilder]::new(512)
      [void][EabWin]::GetWindowText($window, $title, 512)
      $json = [EabWin]::MenuTreeJson($window)
      $menus = @(ConvertFrom-Json $json)
      $commandCount = 0
      foreach ($bar in $menus) { $commandCount += @($bar.items).Count }
      $hint = '菜单命令用 menuClick，参数 menu 传「菜单/命令」（如 "格式/自动换行"）；不需要点坐标、不抢焦点'
      if ($menus.Count -eq 0) {
        $hint = '这个窗口没有经典菜单栏（Office、新版资源管理器、自绘界面都这样）：改用 axSnapshot 找按钮，或用 key 发快捷键'
      }
      Reply @{
        ok = $true
        windowId = $window.ToInt64()
        title = $title.ToString()
        menuCount = $menus.Count
        commandCount = $commandCount
        desktop = $(if ($script:Isolated) { 'isolated' } else { 'current' })
        hint = $hint
        menus = @($menus)
      }
    }
    'menuClick' {
      $window = Find-Window
      if ($window -eq [IntPtr]::Zero) {
        if ($script:Isolated) { Reply @{ ok = $false; error = '独立桌面里没有窗口，先 virtualLaunch 起应用' } }
        $window = [EabWin]::GetForegroundWindow()
      }
      if ($window -eq [IntPtr]::Zero) { Reply @{ ok = $false; error = '没有找到目标窗口' } }
      $menuPath = ([string]$request.menu).Trim()
      $commandId = [int64]0
      if ($null -ne $request.menuId) { $commandId = [int64]([uint32](([int64]$request.menuId) -band 0xFFFFFFFF)) }
      $barName = ''
      $commandText = $menuPath
      if ($menuPath.Contains('/')) {
        $parts = @($menuPath.Split('/') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        if ($parts.Count -ge 2) { $barName = $parts[0]; $commandText = ($parts[1..($parts.Count - 1)] -join '/') }
      }
      $detail = ''
      if ($commandId -eq 0) {
        $commandId = [int64][uint32]([EabWin]::ResolveMenuCommand($window, $barName, $commandText, [ref]$detail))
      }
      if ($commandId -eq 0) {
        $message = switch -Wildcard ($detail) {
          'no-menu' { '这个窗口没有经典菜单栏（Office、新版资源管理器、自绘界面都这样）：改用 axSnapshot 找按钮或 key 快捷键' }
          'no-bar' { "没有找到名为「$barName」的菜单栏项，先 menuList 看有哪些" }
          'no-submenu' { "「$barName」不是下拉菜单" }
          'disabled:*' { "「$($detail.Substring(9))」当前是灰的（不可用），先确认界面状态" }
          'submenu:*' { "「$($detail.Substring(8))」还有下一级菜单，当前只支持两级" }
          'no-command:*' { "「$barName」下没有找到「$commandText」，可选：$($detail.Substring(11))" }
          default { "没有找到菜单命令：$menuPath" }
        }
        Reply @{ ok = $false; error = $message; detail = $detail }
      }
      # WM_COMMAND 直接触发：菜单不用真的展开，独立桌面上也一样有效
      $beforeIds = @(Get-TopWindows | ForEach-Object { [int64]$_.windowId })
      $beforeIds += @(Get-DialogItems | ForEach-Object { [int64]$_.windowId })
      [void][EabWin]::PostMessage($window, 0x0111, [IntPtr]$commandId, [IntPtr]0)
      Start-Sleep -Milliseconds 320
      # 顺手把「这条命令有没有弹出新窗口」带回去：勾选类命令本来就该是空的，
      # 而「打开 / 另存为 / 字体」这类会弹模态对话框（dialog=true，主窗口被置灰），
      # 对话框也是带属主的窗口，所以这里连 Get-DialogItems 一起比。
      $newWindows = @()
      try {
        $nowAll = @(Get-TopWindows) + @(Get-DialogItems)
        $newWindows = @($nowAll | Where-Object { $beforeIds -notcontains [int64]$_.windowId } | ForEach-Object {
          @{ windowId = [int64]$_.windowId; title = $_.title; process = $_.process; dialog = ($_.dialog -eq $true) }
        })
      } catch { $newWindows = @() }
      $windowBlocked = -not [EabWin]::IsEnabled($window)
      Reply @{
        ok = $true
        via = 'wmcommand'
        windowId = $window.ToInt64()
        menu = $menuPath
        commandId = $commandId
        newWindowCount = $newWindows.Count
        newWindows = $newWindows
        mainWindowDisabled = $windowBlocked
        desktop = $(if ($script:Isolated) { 'isolated' } else { 'current' })
        note = $(if ($newWindows.Count -gt 0) { '命令已执行并弹出了对话框：在上面填内容或点确认，主窗口在对话框关闭前不能点' } elseif ($windowBlocked) { '命令已执行，出现了模态对话框（主窗口已置灰），用 windows 看它的标题' } else { '命令已投递，没有弹窗：勾选类命令（状态栏、自动换行、缩放）本来就这样，用 screenshot 或 axSnapshot 确认状态' })
      }
    }
    default {
      Reply @{ ok = $false; error = "不支持的电脑操作：$action" }
    }
  }
}

# ── 入口：-AsHost 常驻循环；默认仍是一次性 CLI（读完 stdin 一条、回一条、退出）──
if ($AsHost) {
  $script:HostMode = $true
  Initialize-EabComputer
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if (-not $line) { continue }
    try { $req = $line | ConvertFrom-Json } catch {
      [Console]::Out.WriteLine((@{ ok = $false; error = '宿主收到坏行（不是合法 JSON）' } | ConvertTo-Json -Depth 8 -Compress))
      [Console]::Out.Flush()
      continue
    }
    if ([string]$req.cmd -eq 'quit') {
      # 可见层是本进程里的窗口，退之前收掉：不然进程没了，屏幕上那一帧还会挂着
      try {
        if ($script:OverlayForm -or $script:OvAnno) { Close-EabOverlay }
      } catch { }
      break
    }
    $isPing = ([string]$req.action -eq 'ping' -or [string]$req.cmd -eq 'ping')
    $reply = $null
    try {
      if ($isPing) {
        # 健康探测：不碰桌面、不跑动作，只证明进程活着且类型已就绪。
        $reply = @{ ok = $true; pong = $true; pid = $PID; ready = $script:EabReady } | ConvertTo-Json -Depth 8 -Compress
      } else {
        # 动作体里的零散输出必须吞掉，否则会把 stdout 的「一行一 JSON」搅坏。
        $null = Invoke-EabComputerRequest $req
      }
    } catch [EabHostReply] {
      $reply = $_.Exception.Json
    } catch {
      $reply = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Depth 8 -Compress
    }
    if ($reply) {
      [Console]::Out.WriteLine($reply)
      [Console]::Out.Flush()
    }
  }
} else {
  try {
    $raw = [Console]::In.ReadToEnd()
    if (-not $raw.Trim()) { Reply @{ ok = $false; error = '缺少操作参数' } }
    $request = $raw | ConvertFrom-Json
    Initialize-EabComputer
    Invoke-EabComputerRequest $request
  } catch {
    Reply @{ ok = $false; error = $_.Exception.Message }
  }
}

