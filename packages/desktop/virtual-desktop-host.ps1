param([string]$DesktopName = 'EAB-Agent-VD')
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'virtual-desktop-frame-health.ps1')

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class EabVdHost {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X, Y; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string reserved; public string desktop; public string title;
    public int x, y, xSize, ySize, xChars, yChars, fill; public int flags;
    public short show; public short reserved2; public IntPtr reservedPtr, stdIn, stdOut, stdErr;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr process, thread; public int pid, tid; }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  public sealed class WindowInfo {
    public long WindowId;
    public int Pid;
    public string Process;
    public string Title;
    public string ClassName;
    public int X, Y, Width, Height;
    public int ClientWidth, ClientHeight;
  }

  public const uint DESKTOP_ALL = 0x000F01FF;
  public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  public const int JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
  public const uint CREATE_NO_WINDOW = 0x08000000;
  public const uint CREATE_SUSPENDED = 0x00000004;
  public const uint WM_MOUSEMOVE = 0x0200;
  public const uint WM_LBUTTONDOWN = 0x0201;
  public const uint WM_LBUTTONUP = 0x0202;
  public const uint WM_LBUTTONDBLCLK = 0x0203;
  public const uint WM_RBUTTONDOWN = 0x0204;
  public const uint WM_RBUTTONUP = 0x0205;
  public const uint WM_MOUSEWHEEL = 0x020A;
  public const uint WM_MOUSEHWHEEL = 0x020E;
  public const uint WM_KEYDOWN = 0x0100;
  public const uint WM_KEYUP = 0x0101;
  public const uint WM_CHAR = 0x0102;
  public const uint WM_CLOSE = 0x0010;
  public const uint WM_SYSCOMMAND = 0x0112;
  public const uint WM_NCHITTEST = 0x0084;
  public const uint WM_NCLBUTTONDOWN = 0x00A1;
  public const uint WM_NCLBUTTONUP = 0x00A2;
  public const uint WM_NCLBUTTONDBLCLK = 0x00A3;
  public const uint SC_MINIMIZE = 0xF020;
  public const uint SC_MAXIMIZE = 0xF030;
  public const uint SC_RESTORE = 0xF120;
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOACTIVATE = 0x0010;

  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateDesktopW(string name, string device, IntPtr devmode, int flags, uint access, IntPtr sa);

  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr OpenDesktopW(string name, int flags, bool inherit, uint access);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool CloseDesktop(IntPtr desk);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SetThreadDesktop(IntPtr desk);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool EnumDesktopWindows(IntPtr desk, EnumProc callback, IntPtr extra);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsZoomed(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int max);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int max);

  public delegate bool EnumChildProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")]
  static extern bool EnumChildWindows(IntPtr hWnd, EnumChildProc cb, IntPtr lParam);
  [DllImport("user32.dll")]
  static extern IntPtr GetParent(IntPtr hWnd);

  public static string ClassOf(IntPtr hWnd) {
    var text = new StringBuilder(256); GetClassNameW(hWnd, text, 256); return text.ToString();
  }

  public static string TitleOf(IntPtr hWnd) {
    var text = new StringBuilder(512); GetWindowTextW(hWnd, text, 512); return text.ToString();
  }

  // Explorer 地址栏在面包屑态是 ToolbarWindow32，点进去后才生成 ComboBox 里的 Edit。
  // 键盘消息只有发给这个 Edit 才会真正替换地址并触发导航。
  public static IntPtr FindComboEdit(IntPtr top) {
    IntPtr found = IntPtr.Zero;
    EnumChildProc cb = null;
    cb = delegate(IntPtr h, IntPtr l) {
      if (ClassOf(h) == "Edit") {
        var parent = GetParent(h);
        if (parent != IntPtr.Zero && ClassOf(parent) == "ComboBox") {
          found = h;
          return false;
        }
      }
      return true;
    };
    EnumChildWindows(top, cb, IntPtr.Zero);
    GC.KeepAlive(cb);
    return found;
  }

  [DllImport("user32.dll")]
  public static extern bool IsWindowEnabled(IntPtr hWnd);

  // 不是所有 #32770 都有 ComboBox；页面设置、打印等对话框是普通 Edit，
  // 没有键盘焦点信息时按可见、可编辑控件从前往后兜底。
  public static IntPtr FindFirstEdit(IntPtr top) {
    IntPtr found = IntPtr.Zero;
    EnumChildProc cb = null;
    cb = delegate(IntPtr h, IntPtr l) {
      if (ClassOf(h) == "Edit" && IsWindowVisible(h) && IsWindowEnabled(h)) {
        found = h;
        return false;
      }
      return true;
    };
    EnumChildWindows(top, cb, IntPtr.Zero);
    GC.KeepAlive(cb);
    return found;
  }

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

  [StructLayout(LayoutKind.Sequential)]
  struct GUITHREADINFO {
    public int cbSize;
    public int flags;
    public IntPtr hwndActive;
    public IntPtr hwndFocus;
    public IntPtr hwndCapture;
    public IntPtr hwndMenuOwner;
    public IntPtr hwndMoveSize;
    public IntPtr hwndCaret;
    public RECT rcCaret;
  }

  [DllImport("user32.dll")]
  static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

  [DllImport("user32.dll")]
  public static extern bool IsChild(IntPtr hWndParent, IntPtr hWnd);

  // 直接查目标窗口线程的焦点，不 AttachThreadInput。GetWindowThreadProcessId 的
  // 返回值才是线程 ID（不是 PID），GetGUIThreadInfo 能跨线程读到 hwndFocus。
  public static IntPtr FocusedChild(IntPtr top) {
    if (top == IntPtr.Zero) return IntPtr.Zero;
    uint pid;
    uint tid = GetWindowThreadProcessId(top, out pid);
    if (tid == 0) return IntPtr.Zero;
    var info = new GUITHREADINFO();
    info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    if (!GetGUIThreadInfo(tid, ref info)) return IntPtr.Zero;
    var focus = info.hwndFocus;
    if (focus == IntPtr.Zero) return IntPtr.Zero;
    if (focus == top || IsChild(top, focus)) return focus;
    return IntPtr.Zero;
  }

  [DllImport("user32.dll")]
  static extern IntPtr GetWindowLongPtrW(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll")]
  static extern bool GetScrollInfo(IntPtr hWnd, int nBar, ref SCROLLINFO lpsi);

  [StructLayout(LayoutKind.Sequential)]
  struct SCROLLINFO {
    public int cbSize;
    public uint fMask;
    public int nMin;
    public int nMax;
    public int nPage;
    public int nPos;
    public int nTrackPos;
  }

  const int GWL_STYLE = -16;
  const long WS_VSCROLL = 0x00200000L;
  const long WS_HSCROLL = 0x00100000L;
  const uint SIF_ALL = 0x0017;
  const int SB_VERT = 1;
  const int SB_HORZ = 0;
  const int SM_CXVSCROLL = 2;
  const int SM_CYHSCROLL = 3;
  const uint WM_VSCROLL = 0x0115;
  const uint WM_HSCROLL = 0x0114;

  // 返回 [left, top, height, width, nMin, nMax, nPage, nPos]；没有可见纵向滚动条返回 null。
  // 可滚动控件（如多行 Edit）的滚动条属于子控件非客户区，顶层 HitTest 只会报 client，
  // 必须单独画一条带。
  public static int[] VerticalScrollBarInfo(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return null;
    long style = GetWindowLongPtrW(hWnd, GWL_STYLE).ToInt64();
    if ((style & WS_VSCROLL) == 0) return null;
    var si = new SCROLLINFO();
    si.cbSize = Marshal.SizeOf(typeof(SCROLLINFO));
    si.fMask = SIF_ALL;
    if (!GetScrollInfo(hWnd, SB_VERT, ref si)) return null;
    if (si.nMax <= si.nMin) return null;
    var wr = new RECT();
    var cr = new RECT();
    var origin = new POINT();
    if (!GetWindowRect(hWnd, out wr)) return null;
    if (!GetClientRect(hWnd, out cr)) return null;
    if (!ClientToScreen(hWnd, ref origin)) return null;
    int width = GetSystemMetrics(SM_CXVSCROLL);
    int height = cr.Bottom - cr.Top;
    if (height <= 0 || width <= 0) return null;
    int left = origin.X + (cr.Right - cr.Left);
    int top = origin.Y;
    return new int[] { left, top, height, width, si.nMin, si.nMax, si.nPage, si.nPos };
  }

  // 横向滚动条带：客户端底部，宽度取客户区宽度，高度取系统横向滚动条厚度。
  public static int[] HorizontalScrollBarInfo(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return null;
    var si = new SCROLLINFO();
    si.cbSize = Marshal.SizeOf(typeof(SCROLLINFO));
    si.fMask = SIF_ALL;
    if (!GetScrollInfo(hWnd, SB_HORZ, ref si)) return null;
    if (si.nMax <= si.nMin) return null;
    var wr = new RECT();
    var cr = new RECT();
    var origin = new POINT();
    if (!GetWindowRect(hWnd, out wr)) return null;
    if (!GetClientRect(hWnd, out cr)) return null;
    if (!ClientToScreen(hWnd, ref origin)) return null;
    int height = GetSystemMetrics(SM_CYHSCROLL);
    int width = cr.Right - cr.Left;
    if (width <= 0 || height <= 0) return null;
    int left = origin.X;
    int top = origin.Y + (cr.Bottom - cr.Top);
    return new int[] { left, top, height, width, si.nMin, si.nMax, si.nPage, si.nPos };
  }

  public static bool PostVScroll(IntPtr hWnd, int code, int position) {
    int wParam = ((code & 0xFFFF) << 16) | (position & 0xFFFF);
    return PostMessageW(hWnd, WM_VSCROLL, (IntPtr)wParam, IntPtr.Zero);
  }

  public static bool SendVScroll(IntPtr hWnd, int code, int position) {
    int wParam = ((code & 0xFFFF) << 16) | (position & 0xFFFF);
    IntPtr result;
    return SendMessageTimeoutW(hWnd, WM_VSCROLL, (IntPtr)wParam, IntPtr.Zero, 3, 200, out result) != IntPtr.Zero;
  }

  public static bool SendHScroll(IntPtr hWnd, int code, int position) {
    int wParam = ((code & 0xFFFF) << 16) | (position & 0xFFFF);
    IntPtr result;
    return SendMessageTimeoutW(hWnd, WM_HSCROLL, (IntPtr)wParam, IntPtr.Zero, 3, 200, out result) != IntPtr.Zero;
  }

  public static bool PostHScroll(IntPtr hWnd, int code, int position) {
    int wParam = ((code & 0xFFFF) << 16) | (position & 0xFFFF);
    return PostMessageW(hWnd, WM_HSCROLL, (IntPtr)wParam, IntPtr.Zero);
  }

  const uint EM_LINESCROLL = 0x00B6;
  const uint LVM_SCROLL = 0x1014;
  public static void ScrollEditLines(IntPtr hWnd, int lines) {
    IntPtr result;
    SendMessageTimeoutW(hWnd, EM_LINESCROLL, IntPtr.Zero, (IntPtr)lines, 3, 200, out result);
  }

  public static void ScrollEditColumns(IntPtr hWnd, int chars) {
    IntPtr result;
    SendMessageTimeoutW(hWnd, EM_LINESCROLL, (IntPtr)chars, IntPtr.Zero, 3, 200, out result);
  }

  // ListView 的 WM_HSCROLL 在部分版本会被忽略；LVM_SCROLL 直接按像素滚动内容并更新滚动条位置。
  public static bool ScrollListView(IntPtr hWnd, int dx) {
    IntPtr result;
    return SendMessageTimeoutW(hWnd, LVM_SCROLL, (IntPtr)dx, IntPtr.Zero, 3, 200, out result) != IntPtr.Zero;
  }

  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

  [DllImport("user32.dll")]
  public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);

  [DllImport("user32.dll")]
  public static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);

  [DllImport("user32.dll")]
  public static extern bool ScreenToClient(IntPtr hWnd, ref POINT point);

  [DllImport("user32.dll", SetLastError = true)]
  static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll")]
  static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);

  [DllImport("user32.dll")]
  static extern IntPtr ChildWindowFromPointEx(IntPtr hWnd, POINT point, uint flags);

  [DllImport("user32.dll")]
  static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  static extern IntPtr SetActiveWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  static extern IntPtr GetMenu(IntPtr hWnd);

  [DllImport("user32.dll")]
  static extern int GetMenuItemCount(IntPtr hMenu);

  [DllImport("user32.dll")]
  static extern bool GetMenuItemRect(IntPtr hWnd, IntPtr hMenu, uint item, out RECT rect);

  [DllImport("user32.dll")]
  static extern int GetSystemMetrics(int index);

  [DllImport("user32.dll")]
  static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);

  [DllImport("dwmapi.dll")]
  static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT value, int size);

  // DWM 的扩展边框去掉了阴影/不可见 resize 边框，返回的是屏幕上真正可见的窗口边界。
  // 隐藏桌面里 PrintWindow 会把不可见边框画成纯黑，用它裁剪即可去掉黑边。
  public static int[] ExtendedFrameBounds(IntPtr hWnd) {
    var rect = new RECT();
    int hr = DwmGetWindowAttribute(hWnd, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */, out rect, Marshal.SizeOf(typeof(RECT)));
    if (hr != 0) return null;
    if (rect.Right <= rect.Left || rect.Bottom <= rect.Top) return null;
    return new int[] { rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top };
  }

  // DWM 对部分窗口（尤其自绘标题栏/最大化窗口）给不出内缩边界，PrintWindow 仍会带
  // 一圈纯黑不可见边框。这里只在“外侧确实是一条纯黑带、紧接着出现亮内容”时才裁，
  // 避免把深色主题本身的深色边缘误当成黑边。直接读 32bpp 位图内存，避免引入
  // System.Drawing 的编译期依赖。
  public static int[] BlackInsetsRaw(IntPtr scan0, int width, int height, int stride) {
    int[] result = new int[4];
    if (width < 4 || height < 4 || stride <= 0) return result;
    int max = Math.Min(24, Math.Min(width, height) / 3);
    result[0] = ScanInset(max, delegate(int i) { return ColumnMeanRaw(scan0, stride, i, height); });
    result[2] = ScanInset(max, delegate(int i) { return ColumnMeanRaw(scan0, stride, width - 1 - i, height); });
    result[1] = ScanInset(max, delegate(int i) { return RowMeanRaw(scan0, stride, i, width); });
    result[3] = ScanInset(max, delegate(int i) { return RowMeanRaw(scan0, stride, height - 1 - i, width); });
    return result;
  }

  static double ColumnMeanRaw(IntPtr scan0, int stride, int x, int h) {
    double sum = 0;
    for (int y = 0; y < h; y++) {
      int v = Marshal.ReadInt32(scan0, y * stride + x * 4);
      sum += ((v & 0xFF) + ((v >> 8) & 0xFF) + ((v >> 16) & 0xFF)) / 3.0;
    }
    return sum / h;
  }

  static double RowMeanRaw(IntPtr scan0, int stride, int y, int w) {
    double sum = 0;
    int row = y * stride;
    for (int x = 0; x < w; x++) {
      int v = Marshal.ReadInt32(scan0, row + x * 4);
      sum += ((v & 0xFF) + ((v >> 8) & 0xFF) + ((v >> 16) & 0xFF)) / 3.0;
    }
    return sum / w;
  }

  static int ScanInset(int max, Func<int, double> mean) {
    int n = 0;
    while (n < max && mean(n) < 12) n++;
    if (n == 0) return 0;
    if (n >= max) return 0;
    // 纯黑带外缘后面常有一列抗锯齿过渡（亮度 12~60），再往里才是内容。
    double edge = mean(n);
    double next = n + 1 < max ? mean(n + 1) : 255;
    if (edge < 60 && next >= 80) n++;
    return n;
  }

  // 只截单个窗口，不碰整屏 BitBlt：隐藏桌面不是输入桌面，GetDC(NULL) 实测全黑。
  public static bool CaptureWindow(IntPtr hWnd, IntPtr hdc) {
    return PrintWindow(hWnd, hdc, 2 /* PW_RENDERFULLCONTENT */);
  }

  public static int ScreenWidth() { return GetSystemMetrics(0); }
  public static int ScreenHeight() { return GetSystemMetrics(1); }

  public static bool ClientOrigin(IntPtr hWnd, out int x, out int y) {
    var client = new RECT();
    var point = new POINT();
    if (!GetClientRect(hWnd, out client) || !ClientToScreen(hWnd, ref point)) {
      x = 0; y = 0; return false;
    }
    x = point.X;
    y = point.Y;
    return true;
  }

  public static IntPtr ChildAt(IntPtr hWnd, int clientX, int clientY) {
    var point = new POINT();
    point.X = clientX;
    point.Y = clientY;
    return ChildWindowFromPointEx(hWnd, point, 0);
  }

  public static IntPtr ChildAtDeep(IntPtr hWnd, ref int clientX, ref int clientY) {
    var current = hWnd;
    var x = clientX;
    var y = clientY;
    for (int depth = 0; depth < 8; depth++) {
      var child = ChildAt(current, x, y);
      if (child == IntPtr.Zero || child == current) break;
      var point = new POINT();
      point.X = x; point.Y = y;
      if (!ClientToScreen(current, ref point) || !ScreenToClient(child, ref point)) break;
      x = point.X; y = point.Y;
      current = child;
    }
    clientX = x; clientY = y;
    return current;
  }

  public static void BringToTop(IntPtr hWnd) {
    SetWindowPos(hWnd, IntPtr.Zero, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
  }

  public static void ForceToTop(IntPtr hWnd) {
    // 隐藏桌面不在前台，单纯 HWND_TOP 有时不会改变 z-order；
    // 先临时置顶再取消置顶，能稳定把目标窗口抬到最上层。
    SetWindowPos(hWnd, new IntPtr(-1), 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
    SetWindowPos(hWnd, new IntPtr(-2), 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
  }

  public static void ActivateWindow(IntPtr hWnd) {
    // 隐藏桌面没有“前台窗口”概念，菜单/任务栏需要先成为本桌面活动窗口才会响应点击。
    BringToTop(hWnd);
    SetActiveWindow(hWnd);
    SetForegroundWindow(hWnd);
  }
  public static void MoveWindowTo(IntPtr hWnd, int x, int y, int cx, int cy) {
    SetWindowPos(hWnd, IntPtr.Zero, x, y, cx, cy, SWP_NOACTIVATE);
  }

  public static bool PostMouse(IntPtr hWnd, uint msg, int clientX, int clientY, int keyState) {
    // lParam 里的客户区坐标只取低 16 位；坐标超出窗口时先夹到 0..32767。
    int x = Math.Max(0, Math.Min(32767, clientX));
    int y = Math.Max(0, Math.Min(32767, clientY));
    int lParam = (y << 16) | (x & 0xFFFF);
    return PostMessageW(hWnd, msg, (IntPtr)keyState, (IntPtr)lParam);
  }

  public static bool SendMouse(IntPtr hWnd, uint msg, int clientX, int clientY, int keyState) {
    int x = Math.Max(0, Math.Min(32767, clientX));
    int y = Math.Max(0, Math.Min(32767, clientY));
    int lParam = (y << 16) | (x & 0xFFFF);
    return SendMessageW(hWnd, msg, (IntPtr)keyState, (IntPtr)lParam) != IntPtr.Zero;
  }

  public static bool PostWheel(IntPtr hWnd, int screenX, int screenY, int delta) {
    int wParam = (delta << 16);
    int lParam = (screenY << 16) | (screenX & 0xFFFF);
    return PostMessageW(hWnd, WM_MOUSEWHEEL, (IntPtr)wParam, (IntPtr)lParam);
  }

  // ListBox 对 WM_HSCROLL 完全不响应，但接受 WM_MOUSEHWHEEL；横向滚轮可作为通用兜底。
  public static bool PostHWheel(IntPtr hWnd, int screenX, int screenY, int delta) {
    int wParam = (delta << 16);
    int lParam = (screenY << 16) | (screenX & 0xFFFF);
    return PostMessageW(hWnd, WM_MOUSEHWHEEL, (IntPtr)wParam, (IntPtr)lParam);
  }

  public static bool PostKey(IntPtr hWnd, uint msg, int vk, bool down) {
    int lParam = down ? 1 : unchecked((int)0xC0000001);
    return PostMessageW(hWnd, msg, (IntPtr)vk, (IntPtr)lParam);
  }

  public static bool PostChar(IntPtr hWnd, int codePoint) {
    return PostMessageW(hWnd, WM_CHAR, (IntPtr)codePoint, (IntPtr)1);
  }

  public static bool SelectAllText(IntPtr hWnd) {
    return SendMessageW(hWnd, 0x00B1 /* EM_SETSEL */, IntPtr.Zero, (IntPtr)(-1)) != IntPtr.Zero;
  }

  public static int HitTest(IntPtr hWnd, int screenX, int screenY) {
    int lParam = (screenY << 16) | (screenX & 0xFFFF);
    return (int)SendMessageW(hWnd, WM_NCHITTEST, IntPtr.Zero, (IntPtr)lParam);
  }

  public static int MenuBarIndex(IntPtr hWnd, int screenX, int screenY) {
    var menu = GetMenu(hWnd);
    if (menu == IntPtr.Zero) return -1;
    int count = GetMenuItemCount(menu);
    for (int i = 0; i < count; i++) {
      var rect = new RECT();
      if (!GetMenuItemRect(hWnd, menu, (uint)i, out rect)) continue;
      if (screenX >= rect.Left && screenX < rect.Right && screenY >= rect.Top && screenY < rect.Bottom) return i;
    }
    return -1;
  }

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetMenuStringW(IntPtr hMenu, uint item, StringBuilder text, int max, uint flags);

  [DllImport("user32.dll")]
  static extern IntPtr GetSubMenu(IntPtr hMenu, int pos);

  [DllImport("user32.dll")]
  static extern uint GetMenuItemID(IntPtr hMenu, int pos);

  [DllImport("user32.dll")]
  static extern uint GetMenuState(IntPtr hMenu, uint item, uint flags);

  const uint MF_BYPOSITION = 0x00000400;
  const uint MF_SEPARATOR = 0x00000800;
  const uint MF_GRAYED = 0x00000001;
  const uint MF_DISABLED = 0x00000002;

  static string ReadMenuLabel(IntPtr menu, int index) {
    var text = new StringBuilder(256);
    GetMenuStringW(menu, (uint)index, text, 256, MF_BYPOSITION);
    return text.ToString();
  }

  public static int MenuBarCount(IntPtr hWnd) {
    var menu = GetMenu(hWnd);
    return menu == IntPtr.Zero ? 0 : GetMenuItemCount(menu);
  }

  public static string MenuBarLabel(IntPtr hWnd, int index) {
    var menu = GetMenu(hWnd);
    if (menu == IntPtr.Zero || index < 0) return "";
    return ReadMenuLabel(menu, index);
  }

  public static int SubMenuCount(IntPtr hWnd, int index) {
    var menu = GetMenu(hWnd);
    if (menu == IntPtr.Zero || index < 0) return 0;
    var sub = GetSubMenu(menu, index);
    return sub == IntPtr.Zero ? 0 : GetMenuItemCount(sub);
  }

  public static string SubMenuLabel(IntPtr hWnd, int index, int subIndex) {
    var menu = GetMenu(hWnd);
    if (menu == IntPtr.Zero || index < 0) return "";
    var sub = GetSubMenu(menu, index);
    if (sub == IntPtr.Zero) return "";
    return ReadMenuLabel(sub, subIndex);
  }

  // 返回 -1 表示分隔线或无法直接执行的子菜单；>0 才是 WM_COMMAND 命令号。
  public static int SubMenuCommand(IntPtr hWnd, int index, int subIndex) {
    var menu = GetMenu(hWnd);
    if (menu == IntPtr.Zero || index < 0) return -1;
    var sub = GetSubMenu(menu, index);
    if (sub == IntPtr.Zero) return -1;
    uint state = GetMenuState(sub, (uint)subIndex, MF_BYPOSITION);
    if ((state & MF_SEPARATOR) != 0) return -1;
    if (GetSubMenu(sub, subIndex) != IntPtr.Zero) return -1;
    uint id = GetMenuItemID(sub, subIndex);
    if (id == 0xFFFFFFFF || id == 0) return -1;
    return (int)id;
  }

  public static bool SubMenuEnabled(IntPtr hWnd, int index, int subIndex) {
    var menu = GetMenu(hWnd);
    if (menu == IntPtr.Zero || index < 0) return false;
    var sub = GetSubMenu(menu, index);
    if (sub == IntPtr.Zero) return false;
    uint state = GetMenuState(sub, (uint)subIndex, MF_BYPOSITION);
    return (state & (MF_GRAYED | MF_DISABLED)) == 0;
  }

  // 多级子菜单需要按句柄递归；上面的 SubMenu* 只能看两级，复杂应用（WPS/浏览器）不够用。
  public static IntPtr RootMenuHandle(IntPtr hWnd) {
    return GetMenu(hWnd);
  }

  public static IntPtr ChildMenuHandle(IntPtr hMenu, int pos) {
    return GetSubMenu(hMenu, pos);
  }

  public static int MenuHandleCount(IntPtr hMenu) {
    return hMenu == IntPtr.Zero ? 0 : GetMenuItemCount(hMenu);
  }

  public static string MenuHandleLabel(IntPtr hMenu, int pos) {
    return hMenu == IntPtr.Zero ? "" : ReadMenuLabel(hMenu, pos);
  }

  public static bool MenuHandleSeparator(IntPtr hMenu, int pos) {
    if (hMenu == IntPtr.Zero) return false;
    return (GetMenuState(hMenu, (uint)pos, MF_BYPOSITION) & MF_SEPARATOR) != 0;
  }

  public static bool MenuHandleEnabled(IntPtr hMenu, int pos) {
    if (hMenu == IntPtr.Zero) return false;
    return (GetMenuState(hMenu, (uint)pos, MF_BYPOSITION) & (MF_GRAYED | MF_DISABLED)) == 0;
  }

  public static bool MenuHandleHasChildren(IntPtr hMenu, int pos) {
    return hMenu != IntPtr.Zero && GetSubMenu(hMenu, pos) != IntPtr.Zero;
  }

  public static int MenuHandleCommand(IntPtr hMenu, int pos) {
    if (hMenu == IntPtr.Zero) return -1;
    if ((GetMenuState(hMenu, (uint)pos, MF_BYPOSITION) & MF_SEPARATOR) != 0) return -1;
    if (GetSubMenu(hMenu, pos) != IntPtr.Zero) return -1;
    uint id = GetMenuItemID(hMenu, pos);
    if (id == 0xFFFFFFFF || id == 0) return -1;
    return (int)id;
  }

  public static bool SubMenuSeparator(IntPtr hWnd, int index, int subIndex) {
    var menu = GetMenu(hWnd);
    if (menu == IntPtr.Zero || index < 0) return false;
    var sub = GetSubMenu(menu, index);
    if (sub == IntPtr.Zero) return false;
    return (GetMenuState(sub, (uint)subIndex, MF_BYPOSITION) & MF_SEPARATOR) != 0;
  }

  public static bool SubMenuHasChildren(IntPtr hWnd, int index, int subIndex) {
    var menu = GetMenu(hWnd);
    if (menu == IntPtr.Zero || index < 0) return false;
    var sub = GetSubMenu(menu, index);
    if (sub == IntPtr.Zero) return false;
    return GetSubMenu(sub, subIndex) != IntPtr.Zero;
  }

  public static bool PostNcMouse(IntPtr hWnd, uint msg, int screenX, int screenY, int hitCode) {
    int lParam = (screenY << 16) | (screenX & 0xFFFF);
    return PostMessageW(hWnd, msg, (IntPtr)hitCode, (IntPtr)lParam);
  }

  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);

  // 经典菜单在鼠标按下时进入 modal 循环；SendMessage 会卡住宿主，PostMessage 又不触发菜单。
  // 用带超时的同步发送：菜单能弹，宿主最多等 200ms。
  public static bool SendNcMouse(IntPtr hWnd, uint msg, int screenX, int screenY, int hitCode) {
    int lParam = (screenY << 16) | (screenX & 0xFFFF);
    IntPtr result;
    SendMessageTimeoutW(hWnd, msg, (IntPtr)hitCode, (IntPtr)lParam, 0x0002, 200, out result);
    return true;
  }

  public static bool PostCommand(IntPtr hWnd, uint msg, uint command) {
    return PostMessageW(hWnd, msg, (IntPtr)command, IntPtr.Zero);
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct LVITEM {
    public uint mask; public int iItem; public int iSubItem; public uint state; public uint stateMask;
    public IntPtr pszText; public int cchTextMax; public int iImage; public IntPtr lParam;
    public int iIndent; public int iGroupId; public uint cColumns; public IntPtr puColumns; public IntPtr piColFmt; public int iGroup;
  }

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);

  [DllImport("user32.dll")]
  static extern IntPtr SendMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr VirtualAllocEx(IntPtr process, IntPtr address, UIntPtr size, uint type, uint protect);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool VirtualFreeEx(IntPtr process, IntPtr address, UIntPtr size, uint type);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, UIntPtr size, out UIntPtr read);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool WriteProcessMemory(IntPtr process, IntPtr address, IntPtr buffer, UIntPtr size, out UIntPtr written);

  static IntPtr FindClassDeep(IntPtr parent, string cls, int depth) {
    var hit = FindWindowExW(parent, IntPtr.Zero, cls, null);
    if (hit != IntPtr.Zero) return hit;
    if (depth >= 5) return IntPtr.Zero;
    for (var child = FindWindowExW(parent, IntPtr.Zero, null, null); child != IntPtr.Zero;
         child = FindWindowExW(parent, child, null, null)) {
      var found = FindClassDeep(child, cls, depth + 1);
      if (found != IntPtr.Zero) return found;
    }
    return IntPtr.Zero;
  }

  public static IntPtr DesktopList(IntPtr progman) {
    return FindClassDeep(progman, "SysListView32", 0);
  }

  public static int ListItemCount(IntPtr list) {
    return (int)SendMessageW(list, 0x1004 /* LVM_GETITEMCOUNT */, IntPtr.Zero, IntPtr.Zero);
  }

  public static int HitTestItem(IntPtr list, int clientX, int clientY) {
    uint pid = 0;
    GetWindowThreadProcessId(list, out pid);
    if (pid == 0) return -1;
    var process = OpenProcess(0x0008 | 0x0010 | 0x0020 | 0x0400, false, pid);
    if (process == IntPtr.Zero) return -1;
    var point = VirtualAllocEx(process, IntPtr.Zero, (UIntPtr)8, 0x1000, 0x04);
    if (point == IntPtr.Zero) { CloseHandle(process); return -1; }
    try {
      var local = Marshal.AllocHGlobal(8);
      Marshal.WriteInt32(local, 0, clientX);
      Marshal.WriteInt32(local, 4, clientY);
      UIntPtr written;
      WriteProcessMemory(process, point, local, (UIntPtr)8, out written);
      Marshal.FreeHGlobal(local);
      var hit = (int)SendMessageW(list, 0x1012 /* LVM_HITTEST */, IntPtr.Zero, point);
      return hit;
    } finally {
      VirtualFreeEx(process, point, UIntPtr.Zero, 0x8000);
      CloseHandle(process);
    }
  }

  public static void WindowOrigin(IntPtr hWnd, out int x, out int y) {
    var rect = new RECT();
    if (GetWindowRect(hWnd, out rect)) { x = rect.Left; y = rect.Top; }
    else { x = 0; y = 0; }
  }

  public static string ItemPosition(IntPtr list, int index) {
    uint pid = 0;
    GetWindowThreadProcessId(list, out pid);
    if (pid == 0) return "";
    var process = OpenProcess(0x0008 | 0x0010 | 0x0020 | 0x0400, false, pid);
    if (process == IntPtr.Zero) return "";
    var point = VirtualAllocEx(process, IntPtr.Zero, (UIntPtr)8, 0x1000, 0x04);
    if (point == IntPtr.Zero) { CloseHandle(process); return ""; }
    try {
      SendMessageW(list, 0x1010 /* LVM_GETITEMPOSITION */, (IntPtr)index, point);
      var bytes = new byte[8];
      UIntPtr read;
      if (!ReadProcessMemory(process, point, bytes, (UIntPtr)8, out read)) return "";
      return BitConverter.ToInt32(bytes, 0) + "," + BitConverter.ToInt32(bytes, 4);
    } finally {
      VirtualFreeEx(process, point, UIntPtr.Zero, 0x8000);
      CloseHandle(process);
    }
  }

  public static string ViewOrigin(IntPtr list) {
    uint pid = 0;
    GetWindowThreadProcessId(list, out pid);
    if (pid == 0) return "";
    var process = OpenProcess(0x0008 | 0x0010 | 0x0020 | 0x0400, false, pid);
    if (process == IntPtr.Zero) return "";
    var point = VirtualAllocEx(process, IntPtr.Zero, (UIntPtr)8, 0x1000, 0x04);
    if (point == IntPtr.Zero) { CloseHandle(process); return ""; }
    try {
      SendMessageW(list, 0x1029 /* LVM_GETORIGIN */, IntPtr.Zero, point);
      var bytes = new byte[8];
      UIntPtr read;
      if (!ReadProcessMemory(process, point, bytes, (UIntPtr)8, out read)) return "";
      return BitConverter.ToInt32(bytes, 0) + "," + BitConverter.ToInt32(bytes, 4);
    } finally {
      VirtualFreeEx(process, point, UIntPtr.Zero, 0x8000);
      CloseHandle(process);
    }
  }

  public static string ItemRect(IntPtr list, int index) {
    uint pid = 0;
    GetWindowThreadProcessId(list, out pid);
    if (pid == 0) return "";
    var process = OpenProcess(0x0008 | 0x0010 | 0x0020 | 0x0400, false, pid);
    if (process == IntPtr.Zero) return "";
    var rect = VirtualAllocEx(process, IntPtr.Zero, (UIntPtr)16, 0x1000, 0x04);
    if (rect == IntPtr.Zero) { CloseHandle(process); return ""; }
    try {
      var local = Marshal.AllocHGlobal(16);
      Marshal.WriteInt32(local, 0, 0); // LVIR_BOUNDS
      UIntPtr written;
      WriteProcessMemory(process, rect, local, (UIntPtr)16, out written);
      Marshal.FreeHGlobal(local);
      SendMessageW(list, 0x100E /* LVM_GETITEMRECT */, (IntPtr)index, rect);
      var bytes = new byte[16];
      UIntPtr read;
      if (!ReadProcessMemory(process, rect, bytes, (UIntPtr)16, out read)) return "";
      return BitConverter.ToInt32(bytes, 0) + "," + BitConverter.ToInt32(bytes, 4) + "," + BitConverter.ToInt32(bytes, 8) + "," + BitConverter.ToInt32(bytes, 12);
    } finally {
      VirtualFreeEx(process, rect, UIntPtr.Zero, 0x8000);
      CloseHandle(process);
    }
  }

  public static string WindowRect(IntPtr hWnd) {
    var rect = new RECT();
    if (!GetWindowRect(hWnd, out rect)) return "";
    return rect.Left + "," + rect.Top + "," + rect.Right + "," + rect.Bottom;
  }

  public static string ItemText(IntPtr list, int index) {    if (index < 0) return "";
    uint pid = 0;
    GetWindowThreadProcessId(list, out pid);
    if (pid == 0) return "";
    var process = OpenProcess(0x0008 | 0x0010 | 0x0020 | 0x0400, false, pid);
    if (process == IntPtr.Zero) return "";
    IntPtr item = IntPtr.Zero;
    IntPtr text = IntPtr.Zero;
    try {
      item = VirtualAllocEx(process, IntPtr.Zero, (UIntPtr)128, 0x1000, 0x04);
      text = VirtualAllocEx(process, IntPtr.Zero, (UIntPtr)520, 0x1000, 0x04);
      if (item == IntPtr.Zero || text == IntPtr.Zero) return "";
      var lv = new LVITEM();
      lv.mask = 1; lv.iItem = index; lv.iSubItem = 0; lv.cchTextMax = 260; lv.pszText = text;
      int size = Marshal.SizeOf(typeof(LVITEM));
      var local = Marshal.AllocHGlobal(size);
      Marshal.StructureToPtr(lv, local, false);
      UIntPtr written;
      WriteProcessMemory(process, item, local, (UIntPtr)size, out written);
      Marshal.FreeHGlobal(local);
      SendMessageW(list, 0x1073 /* LVM_GETITEMTEXTW */, (IntPtr)index, item);
      var bytes = new byte[520];
      UIntPtr read;
      if (!ReadProcessMemory(process, text, bytes, (UIntPtr)520, out read)) return "";
      var value = Encoding.Unicode.GetString(bytes);
      var zero = value.IndexOf('\0');
      if (zero >= 0) value = value.Substring(0, zero);
      return value;
    } finally {
      if (item != IntPtr.Zero) VirtualFreeEx(process, item, UIntPtr.Zero, 0x8000);
      if (text != IntPtr.Zero) VirtualFreeEx(process, text, UIntPtr.Zero, 0x8000);
      CloseHandle(process);
    }
  }

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit,
    uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr process, uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetHandleInformation(IntPtr handle, out uint flags);

  [DllImport("kernel32.dll")]
  static extern void SetLastError(uint code);

  public static bool IsValidHandle(IntPtr handle) {
    if (handle == IntPtr.Zero) return false;
    uint flags;
    return GetHandleInformation(handle, out flags);
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateJobObject(IntPtr job, uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr handle);

  public static IntPtr EnsureDesktop(string name, out string error) {
    var handle = OpenDesktopW(name, 0, false, DESKTOP_ALL);
    if (handle != IntPtr.Zero) { error = ""; return handle; }
    handle = CreateDesktopW(name, null, IntPtr.Zero, 0, DESKTOP_ALL, IntPtr.Zero);
    error = handle == IntPtr.Zero ? ("CreateDesktop err=" + Marshal.GetLastWin32Error()) : "";
    return handle;
  }

  public static IntPtr CreateKillJob(out string error) {
    var job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) { error = "CreateJobObject err=" + Marshal.GetLastWin32Error(); return IntPtr.Zero; }
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, ref info, (uint)Marshal.SizeOf(info))) {
      error = "SetInformationJobObject err=" + Marshal.GetLastWin32Error();
      CloseHandle(job);
      return IntPtr.Zero;
    }
    error = "";
    return job;
  }

  public static int Launch(string desktop, string exe, string args, IntPtr job, out bool assigned, out string error) {
    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.desktop = @"winsta0\" + desktop;
    var command = new StringBuilder("\"" + exe + "\"" + (string.IsNullOrEmpty(args) ? "" : " " + args));
    var pi = new PROCESS_INFORMATION();
    // Windows PowerShell 5.1 的 .NET Framework 不会在调用前清零 last error，成功调用后
    // GetLastWin32Error 读到的可能还是旧值（以前这里报的 err=6 就是这么来的）。
    SetLastError(0);
    // 先挂起再收进 Job：进程一旦跑起来就已经在任何继承来的 Job 里，这时再 Assign
    // 会被拒（ERROR_ACCESS_DENIED）；挂起状态收编成功率高得多，也顺便堵住启动瞬间拉起子进程。
    if (!CreateProcessW(exe, command, IntPtr.Zero, IntPtr.Zero, false, CREATE_NO_WINDOW | CREATE_SUSPENDED, IntPtr.Zero, null, ref si, out pi)) {
      assigned = false;
      error = "CreateProcess err=" + Marshal.GetLastWin32Error();
      return 0;
    }
    assigned = false;
    error = "";
    if (job != IntPtr.Zero) {
      SetLastError(0);
      assigned = AssignProcessToJobObject(job, pi.process);
      if (!assigned) {
        int firstError = Marshal.GetLastWin32Error();
        // CreateProcess 回的进程句柄偶发不可用（err=6）：用 pid 重开一个干净句柄再试一次。
        var fresh = OpenProcess(0x1F0FFF /* PROCESS_ALL_ACCESS */, false, pi.pid);
        if (fresh != IntPtr.Zero) {
          SetLastError(0);
          assigned = AssignProcessToJobObject(job, fresh);
          if (!assigned) error = "AssignProcessToJobObject err=" + Marshal.GetLastWin32Error() + "（重开句柄后仍失败，首次 err=" + firstError + "）";
          CloseHandle(fresh);
        } else {
          error = "AssignProcessToJobObject err=" + firstError + "（OpenProcess 也拿不到句柄）";
        }
      }
    }
    ResumeThread(pi.thread);
    CloseHandle(pi.thread);
    CloseHandle(pi.process);
    return pi.pid;
  }

  public static bool KillPid(int pid) {
    var handle = OpenProcess(0x0001 /* PROCESS_TERMINATE */, false, pid);
    if (handle == IntPtr.Zero) return false;
    bool ok = TerminateProcess(handle, 1);
    CloseHandle(handle);
    return ok;
  }

  public static WindowInfo[] Windows(IntPtr desk) {
    var list = new List<WindowInfo>();
    if (desk == IntPtr.Zero) return list.ToArray();
    EnumDesktopWindows(desk, delegate(IntPtr hWnd, IntPtr extra) {
      if (!IsWindowVisible(hWnd)) return true;
      var title = new StringBuilder(512);
      GetWindowTextW(hWnd, title, 512);
      var cls = new StringBuilder(256);
      GetClassNameW(hWnd, cls, 256);
      var className = cls.ToString();
      // 空标题窗口也要收：任务栏、开始菜单、右键菜单、通知浮层都没有标题，
      // 以前只按标题过滤，预览里点任务栏会落到 Program Manager 上。
      var shellPopup = className == "Shell_TrayWnd" || className == "Shell_SecondaryTrayWnd" ||
        className == "Windows.UI.Core.CoreWindow" || className == "#32768" ||
        className == "NotifyIconOverflowWindow" || className == "TopLevelWindowForOverflowXamlIsland" ||
        className == "XamlExplorerHostIslandWindow";
      if (title.Length <= 0 && !shellPopup) return true;
      uint pid = 0;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pid == 0) return true;
      var rect = new RECT();
      GetWindowRect(hWnd, out rect);
      var client = new RECT();
      GetClientRect(hWnd, out client);
      string process = "";
      try { process = Process.GetProcessById((int)pid).ProcessName; } catch { }
      list.Add(new WindowInfo {
        WindowId = hWnd.ToInt64(),
        Pid = (int)pid,
        Process = process,
        Title = title.Length > 0 ? title.ToString() : (className == "Shell_TrayWnd" || className == "Shell_SecondaryTrayWnd" ? "任务栏" : className),
        ClassName = className,
        X = rect.Left,
        Y = rect.Top,
        Width = Math.Max(0, rect.Right - rect.Left),
        Height = Math.Max(0, rect.Bottom - rect.Top),
        ClientWidth = Math.Max(0, client.Right - client.Left),
        ClientHeight = Math.Max(0, client.Bottom - client.Top),
      });
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }
}
'@

# 开始面板的真实应用图标：shell:AppsFolder 的项用 IShellItemImageFactory 取 32×32 位图。
# 图标由宿主一次性缓存，预览页拿到 base64 后直接贴到瓦片上。
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class EabVdIcon {
  [StructLayout(LayoutKind.Sequential)]
  public struct SIZE { public int cx; public int cy; public SIZE(int cx, int cy) { this.cx = cx; this.cy = cy; } }

  [Flags]
  public enum SIIGBF {
    RESIZETOFIT = 0x00,
    BIGGERSIZEOK = 0x01,
    MEMORYONLY = 0x02,
    ICONONLY = 0x04,
    THUMBNAILONLY = 0x08,
    INCACHEONLY = 0x10,
    CROPTOSQUARE = 0x20,
    WIDETHUMBNAILS = 0x40,
    ICONBACKGROUND = 0x80,
    SCALEUP = 0x100
  }

  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IShellItemImageFactory {
    [PreserveSig] int GetImage(SIZE size, SIIGBF flags, out IntPtr phbm);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern IShellItemImageFactory SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid);

  [DllImport("gdi32.dll")]
  public static extern bool DeleteObject(IntPtr hObject);

  public static IntPtr GetHBitmap(string path, int size) {
    Guid iid = new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b");
    var factory = SHCreateItemFromParsingName(path, IntPtr.Zero, iid);
    try {
      IntPtr hbm = IntPtr.Zero;
      int hr = factory.GetImage(new SIZE(size, size), SIIGBF.BIGGERSIZEOK | SIIGBF.ICONONLY, out hbm);
      if (hr != 0) return IntPtr.Zero;
      return hbm;
    } finally {
      Marshal.ReleaseComObject(factory);
    }
  }
}
'@

$script:Name = $DesktopName
$script:Desk = [IntPtr]::Zero
$script:Job = [IntPtr]::Zero
$script:DeskError = ''
$script:JobError = ''
$script:InputWindow = [IntPtr]::Zero
$script:InputHwnd = [IntPtr]::Zero
$script:DragActive = $false
$script:DragHwnd = [IntPtr]::Zero
$script:DragTop = [IntPtr]::Zero
$script:WindowDrag = $null
$script:WindowResize = $null
$script:ScrollDrag = $null
$script:StartAppCache = $null
$script:StartAppCacheAt = [DateTime]::MinValue
$script:AppIconCache = @{}
$script:StatsSample = $null
$script:TrackedPids = @()
# 每次启动的应用都记一行到本机文件：宿主自己被强杀时（来不及跑 finally），
# 下次开同名桌面前由 virtual-desktop-cleanup.ps1 按这个清单收掉残留进程。
$script:PidFile = Join-Path $env:LOCALAPPDATA ("EAB\virtual-desktops\" + $DesktopName + ".pids")
$script:Running = $true

function Reply($payload) {
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Depth 8 -Compress))
  [Console]::Out.Flush()
}

function Get-Desk {
  if ($script:Desk -ne [IntPtr]::Zero) { return $script:Desk }
  $err = ''
  $handle = [EabVdHost]::EnsureDesktop($script:Name, [ref]$err)
  if ($handle -eq [IntPtr]::Zero) {
    $script:DeskError = "独立桌面「$($script:Name)」打不开：$err"
    return [IntPtr]::Zero
  }
  $script:Desk = $handle
  $script:DeskError = ''
  return $script:Desk
}

function Get-Job {
  # 句柄可能已经被 close/terminate 收走，剩下非零的旧值；直接拿去 AssignProcessToJobObject
  # 只会回 ERROR_INVALID_HANDLE（err=6）。这里先验一次有效性，失效就重建。
  if ($script:Job -ne [IntPtr]::Zero) {
    if ([EabVdHost]::IsValidHandle($script:Job)) { return $script:Job }
    $script:Job = [IntPtr]::Zero
    $script:JobError = ''
  }
  $err = ''
  $job = [EabVdHost]::CreateKillJob([ref]$err)
  if ($job -eq [IntPtr]::Zero) {
    $script:JobError = $err
    return [IntPtr]::Zero
  }
  $script:Job = $job
  $script:JobError = ''
  return $script:Job
}

# 进程进不了 Job 时（宿主自己就在某个不允许嵌套的 Job 里，Assign 一律 ACCESS_DENIED），
# 靠这份 PID 清单兜底：close/退出时逐个 TerminateProcess，避免隐藏桌面里留下无窗口的残留进程。
function Register-LaunchPid($pidValue, $assigned) {
  if ($pidValue -le 0) { return }
  if (-not $assigned -and ($script:TrackedPids -notcontains [int]$pidValue)) {
    $script:TrackedPids += [int]$pidValue
  }
  # 不管进没进 Job 都落一行：宿主被外部强杀时来不及跑 finally，只能靠这份清单。
  try {
    $procName = ''
    try { $procName = (Get-Process -Id $pidValue -ErrorAction Stop).ProcessName } catch { }
    $dir = Split-Path -Parent $script:PidFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void](New-Item -ItemType Directory -Path $dir -Force) }
    [IO.File]::AppendAllText($script:PidFile, ("{0}`t{1}" -f [int]$pidValue, $procName) + [Environment]::NewLine)
  } catch { }
}

function Clear-TrackedPids {
  foreach ($tracked in $script:TrackedPids) {
    try { [void][EabVdHost]::KillPid([int]$tracked) } catch { }
  }
  $script:TrackedPids = @()
  try { if (Test-Path -LiteralPath $script:PidFile) { Remove-Item -LiteralPath $script:PidFile -Force } } catch { }
}

function Get-Windows {
  $desk = Get-Desk
  if ($desk -eq [IntPtr]::Zero) { return @() }
  $items = @()
  $index = 0
  $activeMarked = $false
  foreach ($w in @([EabVdHost]::Windows($desk))) {
    $clientX = 0
    $clientY = 0
    try { [void][EabVdHost]::ClientOrigin([IntPtr][int64]$w.WindowId, [ref]$clientX, [ref]$clientY) } catch { }
    $isApp = ([string]$w.Title -ne 'Program Manager' -and [string]$w.ClassName -ne 'Shell_TrayWnd')
    $isActive = $false
    if ($isApp -and -not $activeMarked) { $isActive = $true; $activeMarked = $true }
    $items += [pscustomobject]@{
      windowId = [int64]$w.WindowId
      pid = [int]$w.Pid
      process = [string]$w.Process
      title = [string]$w.Title
      className = [string]$w.ClassName
      x = [int]$w.X
      y = [int]$w.Y
      width = [int]$w.Width
      height = [int]$w.Height
      clientScreenX = [int]$clientX
      clientScreenY = [int]$clientY
      clientWidth = [int]$w.ClientWidth
      clientHeight = [int]$w.ClientHeight
      active = $isActive
      desktop = 'isolated'
    }
    $index++
  }
  return @($items)
}

function Wait-Window([int]$ProcessId = 0, [int]$TimeoutMs = 6000) {
  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
  while ($true) {
    $items = @(Get-Windows)
    $hit = if ($ProcessId -gt 0) { @($items | Where-Object { $_.pid -eq $ProcessId }) } else { $items }
    if ($hit.Count -gt 0 -or (Get-Date) -ge $deadline) { return $items }
    Start-Sleep -Milliseconds 250
  }
}

function Resolve-Exe([string]$target) {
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

function Add-EdgeProfileArguments([string]$exe, [string]$launchArgs) {
  # 用户桌面已有 Edge 时，裸 msedge.exe 会把命令委托给现有实例，隐藏桌面拿不到窗口。
  # 虚拟桌面里的 Edge 固定使用该桌面自己的 profile，避免实例复用，也不碰主桌面书签。
  $value = ([string]$exe).Trim()
  if (-not $value) { return $launchArgs }
  $leaf = [System.IO.Path]::GetFileName($value)
  if ($leaf -ne 'msedge.exe') { return $launchArgs }
  if ($launchArgs -match '(?i)--user-data-dir') { return $launchArgs }
  $safeName = ($script:Name -replace '[^A-Za-z0-9._-]', '_')
  if (-not $safeName) { $safeName = 'default' }
  $root = if ($env:EAB_VD_EDGE_PROFILE) { $env:EAB_VD_EDGE_PROFILE } else {
    Join-Path $env:LOCALAPPDATA 'EAB\virtual-desktop-profiles'
  }
  $profile = Join-Path $root ("edge-" + $safeName)
  New-Item -ItemType Directory -Force -Path $profile | Out-Null
  $prefix = ([string]$launchArgs).Trim()
  return (($prefix + $(if ($prefix) { ' ' } else { '' }) + "--user-data-dir=`"$profile`" --no-first-run").Trim())
}


function Ensure-Shell {
  # 豆包式虚拟桌面不是单个应用窗口，而是一整块桌面。先起本桌面的 explorer shell，
  # Program Manager 负责壁纸、图标和文件入口；用户能在预览里直接双击图标。
  $windows = @(Get-Windows)
  $shell = @($windows | Where-Object { $_.process -eq 'explorer' -and $_.title -eq 'Program Manager' })
  if ($shell.Count -gt 0) { return $shell[0] }
  $exe = Resolve-Exe 'explorer.exe'
  if (-not $exe) { return $null }
  $job = Get-Job
  $assigned = $false
  $err = ''
  $pidValue = [EabVdHost]::Launch($script:Name, $exe, '', $job, [ref]$assigned, [ref]$err)
  Register-LaunchPid $pidValue $assigned
  Start-Sleep -Milliseconds 900
  return @(Get-Windows | Where-Object { $_.title -eq 'Program Manager' } | Select-Object -First 1)
}

function Ensure-ExplorerWindow {
  # 兜底入口：桌面图标双击在隐藏桌面上不一定走 shell 的默认动作，
  # 预览里的「此电脑」按钮可单独开一个文件入口。
  $exe = Resolve-Exe 'explorer.exe'
  if (-not $exe) { return $null }
  $job = Get-Job
  $assigned = $false
  $err = ''
  $pidValue = [EabVdHost]::Launch($script:Name, $exe, 'shell:MyComputerFolder', $job, [ref]$assigned, [ref]$err)
  Register-LaunchPid $pidValue $assigned
  Start-Sleep -Milliseconds 1200
  return @(Get-Windows | Where-Object { $_.process -eq 'explorer' -and $_.title -ne 'Program Manager' } | Select-Object -First 1)
}

function Resolve-StartShortcut([string]$name) {
  # Get-StartApps 对 Win32 应用只给 AppUserModelID（如 Chrome），不能直接拼 shell:AppsFolder；
  # 按显示名回查开始菜单里的 .lnk，拿到真实 target，才能在隐藏桌面里启动。
  if (-not $name) { return $null }
  $dirs = @(
    (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs')
  )
  $lnk = $null
  foreach ($dir in $dirs) {
    if (-not (Test-Path -LiteralPath $dir)) { continue }
    $lnk = Get-ChildItem -LiteralPath $dir -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue |
      Where-Object { $_.BaseName -eq $name } | Select-Object -First 1
    if ($lnk) { break }
  }
  if (-not $lnk) { return $null }
  try {
    $wsh = New-Object -ComObject WScript.Shell
    $sc = $wsh.CreateShortcut($lnk.FullName)
    $target = [string]$sc.TargetPath
    if (-not $target) { return $null }
    return @{
      target = $target
      arguments = [string]$sc.Arguments
      workingDirectory = [string]$sc.WorkingDirectory
      lnk = $lnk.FullName
    }
  } catch {
    return $null
  }
}

function Get-StartAppList {
  # 只读已安装应用清单；URL 型入口不是桌面应用，直接排除。
  if ($script:StartAppCache -and ((Get-Date) - $script:StartAppCacheAt).TotalSeconds -lt 120) {
    return @($script:StartAppCache)
  }
  $items = @()
  try {
    $items = @(Get-StartApps | ForEach-Object {
      $name = ([string]$_.Name).Trim()
      $appId = ([string]$_.AppID).Trim()
      if (-not $name -or -not $appId) { return }
      if ($appId -match '^(?i)https?://') { return }
      [pscustomobject]@{ name = $name; appId = $appId }
    })
  } catch { }
  if ($items.Count -eq 0) {
    $dirs = @(
      (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
      (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs')
    )
    foreach ($dir in $dirs) {
      if (-not (Test-Path -LiteralPath $dir)) { continue }
      $items += @(Get-ChildItem -LiteralPath $dir -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue |
        ForEach-Object { [pscustomobject]@{ name = $_.BaseName; appId = $_.FullName } })
    }
  }
  $items = @($items | Group-Object name | ForEach-Object {
    # 同名条目优先保留可直接启动的 Win32 AppID（无 "!"），再按 AppID 长度取更短的一个。
    # 例如 Edge 同时有 MSEdge 与旧 UWP Microsoft.MicrosoftEdge_8wekyb3d8bbwe!MicrosoftEdge，
    # 按名称去重会把能用的 MSEdge 丢掉，只剩进不了隐藏桌面的旧 UWP 入口。
    $_.Group | Sort-Object @{ Expression = { if ($_.appId -match '!') { 1 } else { 0 } } }, @{ Expression = { $_.appId.Length } } |
      Select-Object -First 1
  })
  $script:StartAppCache = $items
  $script:StartAppCacheAt = Get-Date
  return $items
}

function Get-AppIconData([string]$appId) {
  if (-not $appId) { return '' }
  if ($script:AppIconCache.ContainsKey($appId)) { return [string]$script:AppIconCache[$appId] }
  $parsingName = $appId
  if (-not ($appId -match '^(?i)([a-z]:\\|\\\\)' -and (Test-Path -LiteralPath $appId))) {
    $parsingName = "shell:AppsFolder\$appId"
  }
  $handle = [IntPtr]::Zero
  try { $handle = [EabVdIcon]::GetHBitmap($parsingName, 32) } catch { $handle = [IntPtr]::Zero }
  if ($handle -eq [IntPtr]::Zero) {
    $script:AppIconCache[$appId] = ''
    return ''
  }
  $image = $null
  $stream = $null
  try {
    $image = [System.Drawing.Image]::FromHbitmap($handle)
    $stream = New-Object System.IO.MemoryStream
    $image.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    $base64 = [Convert]::ToBase64String($stream.ToArray())
    $script:AppIconCache[$appId] = $base64
    return $base64
  } catch {
    $script:AppIconCache[$appId] = ''
    return ''
  } finally {
    if ($stream) { $stream.Dispose() }
    if ($image) { $image.Dispose() }
    [void][EabVdIcon]::DeleteObject($handle)
  }
}

function Invoke-AppIcons($req) {
  $ids = @($req.appIds | Where-Object { $_ } | Select-Object -First 30)
  $icons = @{}
  foreach ($appId in $ids) {
    $value = Get-AppIconData ([string]$appId)
    $icons[[string]$appId] = $value
  }
  return @{
    id = $req.id
    ok = $true
    icons = $icons
    count = @($icons.Values | Where-Object { $_ }).Count
    requested = $ids.Count
    desktopName = $script:Name
  }
}

function Open-StartApp([string]$appId, [string]$name) {
  if (-not $appId) { return @{ ok = $false; error = '缺少应用 AppID' } }
  $before = @(Get-Windows | ForEach-Object { [int64]$_.windowId })
  $exe = ''
  $launchArgs = ''
  if ($appId -match '^(?i)https?://') {
    return @{ ok = $false; error = 'URL 入口不是桌面应用' }
  }
  if ($appId -match '!') {
    # Store/UWP 应用通过 AppModel 激活，窗口由用户桌面的 ApplicationFrameHost 托管；
    # CreateDesktop 建出的隐藏桌面接不住，放行会变成“点了没反应、窗口跑到主桌面”。
    return @{
      ok = $false
      error = 'Store/UWP 应用不能在虚拟桌面里打开：它的窗口由用户桌面托管。请改用本地电脑执行，或换 Win32 应用。'
      unsupported = 'store-app'
      stage = 'preflight'
      appId = $appId
      appName = $name
      desktopName = $script:Name
    }
  }
  if ($appId -eq 'Microsoft.Windows.Explorer') {
    # 开始菜单里的“文件资源管理器”没有同名 .lnk，AppID 也不是 shell:AppsFolder 能识别的格式；
    # 必须用 /separate，否则 explorer.exe 会把请求转给主桌面已有实例。固定落 C: 根，
    # 避免默认打开“文档/快速访问”导致不同机器上固定任务坐标漂移。
    $exe = Resolve-Exe 'explorer.exe'
    $launchArgs = '/separate,C:\'
  } elseif ($appId -like '*.lnk' -and (Test-Path -LiteralPath $appId)) {
    $exe = Resolve-Exe 'cmd.exe'
    $launchArgs = "/c start `"`" `"$appId`""
  } elseif (Test-Path -LiteralPath $appId -PathType Leaf) {
    if ($appId -match '(?i)\.exe$') {
      $exe = $appId
    } else {
      $exe = Resolve-Exe 'cmd.exe'
      $launchArgs = "/c start `"`" `"$appId`""
    }
  } elseif ($appId -match '^\{') {
    $exe = Resolve-Exe 'explorer.exe'
    $launchArgs = "shell:AppsFolder\$appId"
  } else {
    $shortcut = Resolve-StartShortcut $name
    if ($shortcut) {
      if ($shortcut.target -match '(?i)\.exe$') {
        $exe = $shortcut.target
        $launchArgs = $shortcut.arguments
      } else {
        $exe = Resolve-Exe 'cmd.exe'
        $launchArgs = "/c start `"`" `"$($shortcut.target)`""
      }
    } else {
      $exe = Resolve-Exe 'explorer.exe'
      $launchArgs = "shell:AppsFolder\$appId"
    }
  }
  if (-not $exe) { return @{ ok = $false; error = "找不到「$name」的启动目标" } }
  $launchArgs = Add-EdgeProfileArguments $exe $launchArgs
  $job = Get-Job
  [void](Ensure-Shell)
  $assigned = $false
  $err = ''
  $pidValue = [EabVdHost]::Launch($script:Name, $exe, $launchArgs, $job, [ref]$assigned, [ref]$err)
  Register-LaunchPid $pidValue $assigned
  # Chrome 这类单实例应用在隐藏桌面里冷启动可能超过 1.4s；按 200ms 轮询最多 4s，
  # 一出现新窗口就停，避免每个应用都固定等满。
  $windows = @(Get-Windows)
  $newWindows = @()
  $deadline = (Get-Date).AddSeconds(4)
  while ($true) {
    $windows = @(Get-Windows)
    $newWindows = @($windows | Where-Object {
      $_.title -ne 'Program Manager' -and $_.className -ne 'Shell_TrayWnd' -and
      $before -notcontains [int64]$_.windowId
    })
    if ($newWindows.Count -gt 0 -or (Get-Date) -ge $deadline) { break }
    Start-Sleep -Milliseconds 200
  }
  $focus = $newWindows | Select-Object -Last 1
  if ($focus) { [EabVdHost]::BringToTop([IntPtr][int64]$focus.windowId) }
  return @{
    ok = (-not $err)
    pid = [int]$pidValue
    target = $exe
    launchArguments = $launchArgs
    appName = $name
    appId = $appId
    launched = ($newWindows.Count -gt 0)
    openedTitle = $(if ($focus) { [string]$focus.title } else { '' })
    windowCount = $windows.Count
    windows = $windows
    error = $(if ($err) { $err } else { $null })
  }
}

function Invoke-IconMetrics($req) {
  $windows = @(Get-Windows)
  $shell = Get-ShellWindow $windows
  if (-not $shell) {
    return @{ id = $req.id; ok = $false; error = '桌面 shell 还没起来'; desktopName = $script:Name }
  }
  $list = [EabVdHost]::DesktopList([IntPtr][int64]$shell.windowId)
  if ($list -eq [IntPtr]::Zero) {
    return @{ id = $req.id; ok = $false; error = '没有找到桌面 SysListView32'; desktopName = $script:Name }
  }
  $originX = 0; $originY = 0
  [EabVdHost]::WindowOrigin($list, [ref]$originX, [ref]$originY)
  $count = [EabVdHost]::ListItemCount($list)
  $limit = [Math]::Min([Math]::Max(0, [int]$count), [Math]::Max(0, [int]$req.limit))
  if ($limit -le 0) { $limit = [Math]::Min([int]$count, 100) }
  $items = @()
  for ($i = 0; $i -lt $limit; $i++) {
    $items += @{
      index = $i
      text = [string][EabVdHost]::ItemText($list, $i)
      position = [string][EabVdHost]::ItemPosition($list, $i)
      rect = [string][EabVdHost]::ItemRect($list, $i)
    }
  }
  return @{
    id = $req.id
    ok = $true
    desktopName = $script:Name
    count = $count
    listWindowId = [int64]$list.ToInt64()
    originX = $originX
    originY = $originY
    windowRect = [string][EabVdHost]::WindowRect($list)
    viewOrigin = [string][EabVdHost]::ViewOrigin($list)
    items = @($items)
  }
}

function Invoke-StartApps($req) {
  $apps = @(Get-StartAppList)
  return @{
    id = $req.id
    ok = $true
    apps = $apps
    count = $apps.Count
    desktopName = $script:Name
  }
}

function Invoke-OpenApp($req) {
  $result = Open-StartApp ([string]$req.appId) ([string]$req.name)
  return @{
    id = $req.id
    ok = [bool]$result.ok
    desktop = 'isolated'
    desktopName = $script:Name
    appId = [string]$req.appId
    appName = [string]$req.name
    pid = [int]$result.pid
    target = [string]$result.target
    launchArguments = [string]$result.launchArguments
    launched = [bool]$result.launched
    openedTitle = [string]$result.openedTitle
    windowCount = [int]$result.windowCount
    windows = @($result.windows)
    error = $result.error
  }
}

function Open-AppsFolder {
  # 开始菜单是 StartMenuExperienceHost 的 XAML 岛，隐藏桌面拿不到它的可点击子窗口；
  # 用 shell:AppsFolder 打开同一份已安装应用清单，作为可用的软件入口。
  $existing = @(Get-Windows | Where-Object { $_.title -eq 'Applications' } | Select-Object -First 1)
  if ($existing.Count -gt 0) {
    [EabVdHost]::BringToTop([IntPtr][int64]$existing[0].windowId)
    return $existing[0]
  }
  $exe = Resolve-Exe 'explorer.exe'
  if (-not $exe) { return $null }
  $assigned = $false
  $err = ''
  $pidValue = [EabVdHost]::Launch($script:Name, $exe, 'shell:AppsFolder', (Get-Job), [ref]$assigned, [ref]$err)
  Register-LaunchPid $pidValue $assigned
  Start-Sleep -Milliseconds 1200
  return @(Get-Windows | Where-Object { $_.title -eq 'Applications' } | Select-Object -First 1)
}

function Start-DesktopItem([string]$name) {
  if (-not $name) { return $false }
  $before = @(Get-Windows | Where-Object { $_.title -ne 'Program Manager' }).Count
  $dirs = @(
    [Environment]::GetFolderPath('Desktop'),
    (Join-Path $env:PUBLIC 'Desktop')
  )
  $path = $dirs | Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $_ $name)) } | ForEach-Object { Join-Path $_ $name } | Select-Object -First 1
  if ($path -and (Test-Path -LiteralPath $path)) {
    $cmd = Resolve-Exe 'cmd.exe'
    if ($cmd) {
      $assigned = $false
      $err = ''
      $pidValue = [EabVdHost]::Launch($script:Name, $cmd, "/c start `"`" `"$path`"", (Get-Job), [ref]$assigned, [ref]$err)
      Register-LaunchPid $pidValue $assigned
      Start-Sleep -Milliseconds 2500
      $after = @(Get-Windows | Where-Object { $_.title -ne 'Program Manager' }).Count
      if ($after -gt $before) { return $true }
    }
  }
  $exe = Resolve-Exe 'explorer.exe'
  if (-not $exe) { return $false }
  $shellArgs = switch ($name) {
    '此电脑' { 'shell:MyComputerFolder' }
    '回收站' { 'shell:RecycleBinFolder' }
    '网络' { 'shell:NetworkPlacesFolder' }
    '控制面板' { 'shell:ControlPanelFolder' }
    default { '' }
  }
  if (-not $shellArgs) { return $false }
  $assigned = $false
  $err = ''
  $pidValue = [EabVdHost]::Launch($script:Name, $exe, $shellArgs, (Get-Job), [ref]$assigned, [ref]$err)
  Register-LaunchPid $pidValue $assigned
  Start-Sleep -Milliseconds 700
  return $true
}

function Open-DesktopIconAt([IntPtr]$shellHwnd, [int]$screenX, [int]$screenY) {
  try {
    $list = [EabVdHost]::DesktopList($shellHwnd)
    if ($list -eq [IntPtr]::Zero) {
      return @{ name = ''; opened = $false; error = 'no-list'; index = -1; originX = 0; originY = 0; localX = $screenX; localY = $screenY; hitSource = 'none'; rect = ''; listWindowId = 0 }
    }
    # 桌面列表窗口本身在 (0,0)，图标矩形是列表客户区坐标；以前写死 43,174，
    # 换分辨率/DPI 或图标排列变化就会点空。这里用窗口真实原点和 LVM_GETITEMRECT 动态命中。
    $originX = 0; $originY = 0
    [EabVdHost]::WindowOrigin($list, [ref]$originX, [ref]$originY)
    $localX = $screenX - $originX
    $localY = $screenY - $originY
    $index = [EabVdHost]::HitTestItem($list, $localX, $localY)
    $hitSource = 'hittest'
    $hitRect = ''
    if ($index -lt 0) {
      $count = [EabVdHost]::ListItemCount($list)
      for ($i = 0; $i -lt $count; $i++) {
        $raw = [string][EabVdHost]::ItemRect($list, $i)
        $parts = @($raw -split ',')
        if ($parts.Count -ne 4) { continue }
        $left = [int]$parts[0]; $top = [int]$parts[1]; $right = [int]$parts[2]; $bottom = [int]$parts[3]
        if ($localX -ge $left -and $localX -lt $right -and $localY -ge $top -and $localY -lt $bottom) {
          $index = $i
          $hitSource = 'rect'
          $hitRect = $raw
          break
        }
      }
    }
    if ($index -lt 0) {
      return @{ name = ''; opened = $false; error = ''; index = -1; originX = $originX; originY = $originY; localX = $localX; localY = $localY; hitSource = $hitSource; rect = $hitRect; listWindowId = [int64]$list.ToInt64() }
    }
    $name = [EabVdHost]::ItemText($list, $index)
    if (-not $name) {
      return @{ name = ''; opened = $false; error = 'no-text'; index = $index; originX = $originX; originY = $originY; localX = $localX; localY = $localY; hitSource = $hitSource; rect = $hitRect; listWindowId = [int64]$list.ToInt64() }
    }
    return @{ name = $name; opened = (Start-DesktopItem $name); error = ''; index = $index; originX = $originX; originY = $originY; localX = $localX; localY = $localY; hitSource = $hitSource; rect = $hitRect; listWindowId = [int64]$list.ToInt64() }
  } catch {
    return @{ name = ''; opened = $false; error = [string]$_.Exception.Message; index = -1; originX = 0; originY = 0; localX = $screenX; localY = $screenY; hitSource = 'error'; rect = ''; listWindowId = 0 }
  }
}

function Invoke-Create($req) {  $desk = Get-Desk
  if ($desk -eq [IntPtr]::Zero) {
    return @{ id = $req.id; ok = $false; error = $script:DeskError; desktopName = $script:Name }
  }
  $job = Get-Job
  $shell = Ensure-Shell
  $target = ([string]$req.target).Trim()
  $launched = ''
  $pidValue = 0
  $targetProcess = ''
  $jobAssigned = $false
  $launchError = ''
  $skipped = $false
  if ($target) {
    $exe = Resolve-Exe $target
    if (-not $exe) {
      $launchError = "独立桌面里只能起确定的 exe，找不到「$target」；协议地址（ms-settings: 等）依赖 shell，开不了"
    } else {
      $fileTarget = ''
      $launchArgs = [string]$req.arguments
      if ($exe -notmatch '(?i)\.exe$' -and -not $launchArgs) {
        # 文件/文档：让隐藏桌面里的 cmd 走 shell 关联，默认应用也会落在同一桌面。
        $fileTarget = $exe
        $exe = "$env:ComSpec"
        $launchArgs = "/c start `"`" `"$fileTarget`""
      }
      $launchArgs = Add-EdgeProfileArguments $exe $launchArgs
      if (-not $fileTarget) {
        $processName = [System.IO.Path]::GetFileNameWithoutExtension($exe)
        $targetProcess = $processName
        $already = @(Get-Windows | Where-Object {
          $_.process -eq $processName -and $_.title -ne 'Program Manager' -and $_.className -ne 'Shell_TrayWnd'
        })
        if ($already.Count -gt 0 -and $req.relaunch -ne $true) {
          $skipped = $true
          $launched = $exe
          $pidValue = [int]$already[0].pid
        } else {
          $pidValue = [EabVdHost]::Launch($script:Name, $exe, $launchArgs, $job, [ref]$jobAssigned, [ref]$launchError)
          Register-LaunchPid $pidValue $jobAssigned
          $launched = $exe
        }
      } else {
        $pidValue = [EabVdHost]::Launch($script:Name, $exe, $launchArgs, $job, [ref]$jobAssigned, [ref]$launchError)
        Register-LaunchPid $pidValue $jobAssigned
        $launched = $fileTarget
        $targetProcess = ''
      }
    }
    Start-Sleep -Milliseconds 300
  }
  if ($launched -and -not $targetProcess) {
    Start-Sleep -Milliseconds 1200
    $windows = @(Get-Windows)
  } else {
    $windows = @(Wait-Window -ProcessId $pidValue -TimeoutMs 6000)
  }
  $targetWindows = if ($targetProcess) {
    @($windows | Where-Object {
      $_.process -eq $targetProcess -and $_.title -ne 'Program Manager' -and $_.className -ne 'Shell_TrayWnd'
    })
  } elseif ($pidValue -gt 0) {
    @($windows | Where-Object { $_.pid -eq $pidValue })
  } else { @() }
  # 常驻的文件资源管理器会先占前台；把本次真正要操作的应用提到最上层。
  $focus = if ($targetWindows.Count -gt 0) {
    $targetWindows[0]
  } else {
    @($windows | Where-Object { $_.process -ne 'explorer' -and $_.title -ne 'Program Manager' } | Select-Object -Last 1)
  }
  if ($focus) {
    [EabVdHost]::BringToTop([IntPtr][int64]$focus.windowId)
    Start-Sleep -Milliseconds 180
  }
  $hint = $null
  if ($launched -and $targetProcess -and $targetWindows.Count -eq 0) {
    $hint = '应用起来了但独立桌面上没有窗口：它大概是 Store/UWP 应用（计算器、设置、画图这类），窗口托管在用户桌面，独立桌面接不住；这类应用请用 desktop=current 在前台做。'
  }
  return @{
    id = $req.id
    ok = $true
    desktop = 'isolated'
    desktopName = $script:Name
    created = $true
    launched = $launched
    relaunchSkipped = $skipped
    pid = $pidValue
    windowCount = $windows.Count
    targetWindowCount = $targetWindows.Count
    windows = @($windows)
    shell = $(if ($shell) { 'explorer' } else { $null })
    hint = $hint
    # 只有 CreateProcess 失败才算 error；进不了 Job 是降级（close/退出时按 PID 兜底收尾），
    # 放进 error 会让模型把建好的桌面当成失败。
    error = $(if ($launchError -and $pidValue -le 0) { $launchError } else { $null })
    warning = $(if ($launchError -and $pidValue -gt 0) { $launchError } else { $null })
    jobAssigned = $jobAssigned
    jobError = $(if ($script:JobError) { $script:JobError } else { $null })
    hostPid = $PID
  }
}

function Invoke-Launch($req) {
  $target = ([string]$req.target).Trim()
  if (-not $target) { return @{ id = $req.id; ok = $false; error = 'virtualLaunch 需要 target（exe 路径或系统应用名）' } }
  $desk = Get-Desk
  if ($desk -eq [IntPtr]::Zero) { return @{ id = $req.id; ok = $false; error = $script:DeskError } }
  $exe = Resolve-Exe $target
  if (-not $exe) { return @{ id = $req.id; ok = $false; error = "找不到「$target」；请给完整 exe 路径（如 C:\Windows\System32\notepad.exe），协议地址在独立桌面里开不了" } }
  $launchArgs = [string]$req.arguments
  $fileTarget = ''
  if ($exe -notmatch '(?i)\.exe$' -and -not $launchArgs) {
    $fileTarget = $exe
    $exe = "$env:ComSpec"
    $launchArgs = "/c start `"`" `"$fileTarget`""
  }
  $launchArgs = Add-EdgeProfileArguments $exe $launchArgs
  if ($launchArgs -eq 'shell:MyComputerFolder') {
    $existing = @(Get-Windows | Where-Object { $_.title -eq '此电脑' } | Select-Object -First 1)
    if ($existing.Count -gt 0) {
      [EabVdHost]::BringToTop([IntPtr][int64]$existing[0].windowId)
      return @{
        id = $req.id
        ok = $true
        desktop = 'isolated'
        desktopName = $script:Name
        target = $exe
        pid = [int]$existing[0].pid
        windowCount = @(Get-Windows).Count
        targetWindowCount = 1
        windows = @(Get-Windows)
        reused = $true
        error = $null
        hostPid = $PID
      }
    }
  }
  $job = Get-Job
  $shell = Ensure-Shell
  $jobAssigned = $false
  $err = ''
  $pidValue = [EabVdHost]::Launch($script:Name, $exe, $launchArgs, $job, [ref]$jobAssigned, [ref]$err)
  Register-LaunchPid $pidValue $jobAssigned
  if ($fileTarget) {
    Start-Sleep -Milliseconds 1200
    $windows = @(Get-Windows)
    $targetWindows = @()
  } else {
    $windows = @(Wait-Window -ProcessId $pidValue -TimeoutMs 6000)
    $processName = [System.IO.Path]::GetFileNameWithoutExtension($exe)
    $targetWindows = @($windows | Where-Object {
      $_.process -eq $processName -and $_.title -ne 'Program Manager' -and $_.className -ne 'Shell_TrayWnd'
    })
  }
  $focus = if ($targetWindows.Count -gt 0) {
    $targetWindows[0]
  } else {
    @($windows | Where-Object { $_.process -ne 'explorer' -and $_.title -ne 'Program Manager' } | Select-Object -Last 1)
  }
  if ($focus) {
    [EabVdHost]::BringToTop([IntPtr][int64]$focus.windowId)
    Start-Sleep -Milliseconds 180
  }
  return @{
    id = $req.id
    ok = (-not $err)
    desktop = 'isolated'
    desktopName = $script:Name
    target = $(if ($fileTarget) { $fileTarget } else { $exe })
    fileLaunch = [bool]$fileTarget
    pid = $pidValue
    windowCount = $windows.Count
    targetWindowCount = $targetWindows.Count
    windows = @($windows)
    shell = $(if ($shell) { 'explorer' } else { $null })
    error = $(if ($err -and $pidValue -le 0) { $err } else { $null })
    warning = $(if ($err -and $pidValue -gt 0) { $err } else { $null })
    jobAssigned = $jobAssigned
    hostPid = $PID
  }
}

function Invoke-Status($req) {
  $desk = Get-Desk
  $windows = @()
  if ($desk -ne [IntPtr]::Zero) { $windows = @(Get-Windows) }
  $health = Get-EabFrameHealth
  return @{
    id = $req.id
    ok = $true
    desktop = 'isolated'
    desktopName = $script:Name
    exists = ($desk -ne [IntPtr]::Zero)
    windowCount = $windows.Count
    windows = @($windows)
    frameState = $health.state
    frameFailureStreak = $health.failureStreak
    frameFailureThreshold = $health.failureThreshold
    frameLastError = $health.lastError
    error = $(if ($desk -eq [IntPtr]::Zero) { $script:DeskError } else { $null })
    jobExists = ($script:Job -ne [IntPtr]::Zero)
    hostPid = $PID
  }
}

# 只读能力自检：不创建/关闭应用，只回本机与当前桌面的能力矩阵，供设置页展示。
function Invoke-Probe($req) {
  $explorer = Resolve-Exe 'explorer.exe'
  $windows = @()
  if ($script:Desk -ne [IntPtr]::Zero) { $windows = @(Get-Windows) }
  $uiaAvailable = $true
  try { Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop } catch { $uiaAvailable = $false }
  return @{
    id = $req.id
    ok = ($script:Desk -ne [IntPtr]::Zero)
    desktop = 'isolated'
    desktopName = $script:Name
    desktopOpen = ($script:Desk -ne [IntPtr]::Zero)
    desktopError = $(if ($script:DeskError) { $script:DeskError } else { $null })
    jobExists = ($script:Job -ne [IntPtr]::Zero)
    jobError = $(if ($script:JobError) { $script:JobError } else { $null })
    explorerAvailable = [bool]$explorer
    uiaAvailable = $uiaAvailable
    windowCount = $windows.Count
    platform = 'windows'
    limits = @('Store/UWP 应用进不了隐藏桌面', '隐藏桌面不是安全沙箱，无文件/网络隔离', '无任务栏/开始菜单', '全局组合键不可用')
    hostPid = $PID
  }
}

function Get-ShellWindow($windows) {
  return @($windows | Where-Object { $_.process -eq 'explorer' -and $_.title -eq 'Program Manager' } | Select-Object -First 1)
}

function Get-WindowBitmap($window) {
  $bmp = New-Object System.Drawing.Bitmap([int]$window.width, [int]$window.height)
  $graphics = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $graphics.GetHdc()
  $captured = [EabVdHost]::CaptureWindow([IntPtr][int64]$window.windowId, $hdc)
  $graphics.ReleaseHdc($hdc)
  $graphics.Dispose()
  if (-not $captured) {
    $bmp.Dispose()
    return $null
  }
  return $bmp
}

# 预览是“连续画面”，PNG 对 2048×1152 壁纸每帧 2MB 以上，IPC 和页面解码都跟不上；
# JPEG 88 在文字仍可读的前提下把单帧压到几百 KB。
function Convert-BitmapToBase64($bmp, [string]$mime = 'image/jpeg', [int]$quality = 88) {
  $stream = New-Object System.IO.MemoryStream
  if ($mime -eq 'image/jpeg') {
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
      Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $params = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$quality)
    $bmp.Save($stream, $codec, $params)
    $params.Dispose()
  } else {
    $bmp.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
  }
  $bytes = $stream.ToArray()
  $stream.Dispose()
  return [Convert]::ToBase64String($bytes)
}

# 壁纸/桌面图标是整桌面里最贵的静态层；缓存 1.5s，桌面图标变化最多晚一帧半。
$script:ShellFrameCache = $null
function Get-ShellBitmap($window) {
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  $cache = $script:ShellFrameCache
  if ($cache -and $cache.windowId -eq [int64]$window.windowId -and
      $cache.width -eq [int]$window.width -and $cache.height -eq [int]$window.height -and
      ($now - $cache.at) -lt 1500) {
    return $cache.bitmap
  }
  $bmp = Get-WindowBitmap $window
  if (-not $bmp) { return $null }
  if ($cache -and $cache.bitmap) { $cache.bitmap.Dispose() }
  $script:ShellFrameCache = @{
    windowId = [int64]$window.windowId; width = [int]$window.width; height = [int]$window.height
    at = $now; bitmap = $bmp
  }
  return $bmp
}

# 非活动应用窗口按“窗口 id + 位置尺寸 + 标题”缓存；活动窗口每帧必抓，
# 背景窗口最多复用 0.9s，避免每帧把所有窗口重新 PrintWindow 一遍。
$script:WindowFrameCache = @{}
$script:FrameReusedCount = 0
function Get-AppBitmap($window, [int64]$activeId) {
  $id = [int64]$window.windowId
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  $entry = $script:WindowFrameCache[$id]
  $same = $entry -and
    $entry.x -eq [int]$window.x -and $entry.y -eq [int]$window.y -and
    $entry.width -eq [int]$window.width -and $entry.height -eq [int]$window.height -and
    $entry.title -eq [string]$window.title
  $active = $id -eq $activeId
  if ($same -and -not $active -and ($now - $entry.at) -lt 900) {
    $script:FrameReusedCount++
    return $entry.bitmap
  }
  $bmp = Get-WindowBitmap $window
  if (-not $bmp) {
    if ($same -and $entry.bitmap) { return $entry.bitmap }
    if ($entry -and $entry.bitmap) { $entry.bitmap.Dispose() }
    [void]$script:WindowFrameCache.Remove($id)
    return $null
  }
  if ($entry -and $entry.bitmap) { $entry.bitmap.Dispose() }
  $script:WindowFrameCache[$id] = @{
    x = [int]$window.x; y = [int]$window.y; width = [int]$window.width; height = [int]$window.height
    title = [string]$window.title; at = $now; bitmap = $bmp
  }
  return $bmp
}

function Remove-StaleWindowCache($windows) {
  $keep = @{}
  foreach ($item in $windows) { $keep[[int64]$item.windowId] = $true }
  foreach ($key in @($script:WindowFrameCache.Keys)) {
    if (-not $keep.ContainsKey([int64]$key)) {
      $entry = $script:WindowFrameCache[$key]
      if ($entry -and $entry.bitmap) { $entry.bitmap.Dispose() }
      [void]$script:WindowFrameCache.Remove($key)
    }
  }
}

function Get-BlackInsets($bmp) {
  $rect = New-Object System.Drawing.Rectangle(0, 0, $bmp.Width, $bmp.Height)
  $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  try {
    return [EabVdHost]::BlackInsetsRaw($data.Scan0, $bmp.Width, $bmp.Height, $data.Stride)
  } finally {
    $bmp.UnlockBits($data)
  }
}

function Invoke-Frame($req) {
  $script:FrameReusedCount = 0
  $windows = @(Get-Windows | Where-Object { $_.width -ge 2 -and $_.height -ge 2 })
  if ($windows.Count -eq 0) {
    $message = '虚拟桌面里没有可截的窗口'
    Set-EabFrameHealthFailure $message
    $health = Get-EabFrameHealth
    return @{
      id = $req.id; ok = $false; unavailable = $true; desktopName = $script:Name; error = $message
      frameState = $health.state; frameFailureStreak = $health.failureStreak
      frameFailureThreshold = $health.failureThreshold; frameLastError = $health.lastError
    }
  }
  $mode = ([string]$req.mode).Trim().ToLowerInvariant()
  $maxDimension = [int]$req.maxDimension
  if ($maxDimension -le 0) { $maxDimension = 1400 }

  # 单窗口模式保留给老调用；预览默认走整桌面合成。
  if ($mode -eq 'window' -or [int64]$req.windowId -gt 0) {
    $target = $windows | Where-Object { $_.windowId -eq [int64]$req.windowId } | Select-Object -First 1
    if (-not $target) {
      $target = $windows | Sort-Object { [int64]$_.width * [int64]$_.height } -Descending | Select-Object -First 1
    }
    if (-not $target) {
      $message = '指定的窗口已经不在了'
      Set-EabFrameHealthFailure $message
      $health = Get-EabFrameHealth
      return @{
        id = $req.id; ok = $false; unavailable = $true; error = $message
        frameState = $health.state; frameFailureStreak = $health.failureStreak
        frameFailureThreshold = $health.failureThreshold; frameLastError = $health.lastError
      }
    }
    $bmp = Get-WindowBitmap $target
    if (-not $bmp) {
      $message = 'PrintWindow 截图失败：这个窗口可能是 GPU 直出，独立桌面里截不到'
      Set-EabFrameHealthFailure $message
      $health = Get-EabFrameHealth
      return @{
        id = $req.id; ok = $false; unavailable = $true; desktopName = $script:Name
        windowId = [int64]$target.windowId; title = [string]$target.title
        error = $message
        frameState = $health.state; frameFailureStreak = $health.failureStreak
        frameFailureThreshold = $health.failureThreshold; frameLastError = $health.lastError
      }
    }
    $insets = Get-BlackInsets $bmp
    $trimL = 0; $trimT = 0; $trimR = 0; $trimB = 0
    if ($insets -and $insets.Count -ge 4) {
      $trimL = [Math]::Max(0, [int]$insets[0]); $trimT = [Math]::Max(0, [int]$insets[1])
      $trimR = [Math]::Max(0, [int]$insets[2]); $trimB = [Math]::Max(0, [int]$insets[3])
      if (($trimL + $trimR) -ge $bmp.Width) { $trimL = 0; $trimR = 0 }
      if (($trimT + $trimB) -ge $bmp.Height) { $trimT = 0; $trimB = 0 }
    }
    if ($trimL -gt 0 -or $trimT -gt 0 -or $trimR -gt 0 -or $trimB -gt 0) {
      $cropped = [System.Drawing.Bitmap]::new([Math]::Max(1, $bmp.Width - $trimL - $trimR), [Math]::Max(1, $bmp.Height - $trimT - $trimB))
      $cropGraphics = [System.Drawing.Graphics]::FromImage($cropped)
      $cropGraphics.DrawImage(
        $bmp,
        ([System.Drawing.Rectangle]::new(0, 0, $cropped.Width, $cropped.Height)),
        ([System.Drawing.Rectangle]::new($trimL, $trimT, $cropped.Width, $cropped.Height)),
        [System.Drawing.GraphicsUnit]::Pixel)
      $cropGraphics.Dispose()
      $bmp.Dispose()
      $bmp = $cropped
    }
    $scale = [Math]::Min(1.0, $maxDimension / [double][Math]::Max($bmp.Width, $bmp.Height))
    $targetBmp = $bmp
    if ($scale -lt 0.999) {
      $scaledWidth = [Math]::Max(1, [int]($bmp.Width * $scale))
      $scaledHeight = [Math]::Max(1, [int]($bmp.Height * $scale))
      $scaled = New-Object System.Drawing.Bitmap($scaledWidth, $scaledHeight)
      $scaledGraphics = [System.Drawing.Graphics]::FromImage($scaled)
      $scaledGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $scaledGraphics.DrawImage($bmp, 0, 0, $scaledWidth, $scaledHeight)
      $scaledGraphics.Dispose()
      $bmp.Dispose()
      $targetBmp = $scaled
    }
    $mime = 'image/jpeg'
    $data = Convert-BitmapToBase64 $targetBmp $mime 88
    $width = $targetBmp.Width
    $height = $targetBmp.Height
    $targetBmp.Dispose()
    Set-EabFrameHealthSuccess
    $health = Get-EabFrameHealth
    return @{
      id = $req.id; ok = $true; desktop = 'isolated'; desktopName = $script:Name
      mode = 'window'; windowId = [int64]$target.windowId; title = [string]$target.title
      width = $width; height = $height; mime = $mime; data = $data
      windowCount = $windows.Count; capturedAt = [DateTimeOffset]::Now.ToUnixTimeMilliseconds(); hostPid = $PID
      frameState = $health.state; frameFailureStreak = $health.failureStreak
      frameFailureThreshold = $health.failureThreshold; frameLastError = $health.lastError
    }
  }

  $shell = Get-ShellWindow $windows
  $desktopWidth = if ($shell) { [int]$shell.width } else { [int][EabVdHost]::ScreenWidth() }
  $desktopHeight = if ($shell) { [int]$shell.height } else { [int][EabVdHost]::ScreenHeight() }
  if ($desktopWidth -lt 2 -or $desktopHeight -lt 2) { $desktopWidth = 1280; $desktopHeight = 720 }
  # 直接按预览尺寸合成，避免先画 2048×1152 再缩一遍。
  $scale = [Math]::Min(1.0, $maxDimension / [double][Math]::Max($desktopWidth, $desktopHeight))
  $outWidth = [Math]::Max(1, [int]($desktopWidth * $scale))
  $outHeight = [Math]::Max(1, [int]($desktopHeight * $scale))
  $canvas = New-Object System.Drawing.Bitmap($outWidth, $outHeight)
  $graphics = [System.Drawing.Graphics]::FromImage($canvas)
  $graphics.Clear([System.Drawing.Color]::FromArgb(16, 18, 20))
  $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $baseCaptured = $false
  if ($shell) {
    $base = Get-ShellBitmap $shell
    if ($base) {
      $graphics.DrawImage($base, 0, 0, $outWidth, $outHeight)
      $baseCaptured = $true
    }
  }
  # EnumDesktopWindows 是 z-order 从上到下；先画底层，再盖上层。
  $appWindows = if ($shell) { @($windows | Where-Object { $_.windowId -ne $shell.windowId }) } else { @($windows) }
  $activeId = if ($script:InputWindow -ne [IntPtr]::Zero) { $script:InputWindow.ToInt64() } else { 0 }
  if ($activeId -eq 0) {
    $firstApp = @($appWindows | Where-Object { $_.className -ne 'Shell_TrayWnd' } | Select-Object -First 1)
    if ($firstApp.Count -gt 0) { $activeId = [int64]$firstApp[0].windowId }
  }
  $unavailable = @()
  $capturedAppCount = 0
  for ($i = $appWindows.Count - 1; $i -ge 0; $i--) {
    $item = $appWindows[$i]
    if ($item.width -lt 2 -or $item.height -lt 2) { continue }
    $bmp = Get-AppBitmap $item $activeId
    if (-not $bmp) {
      # GPU 直出 / 特殊窗口 PrintWindow 抓不到：记进帧元数据，不能静默跳过后显示纯黑假画面。
      $unavailable += [pscustomobject]@{
        windowId = [int64]$item.windowId
        title = [string]$item.title
        process = [string]$item.process
      }
      continue
    }
    $capturedAppCount += 1
    $srcX = 0; $srcY = 0; $srcW = [int]$item.width; $srcH = [int]$item.height
    $trimL = 0; $trimT = 0; $trimR = 0; $trimB = 0
    try {
      $frame = [EabVdHost]::ExtendedFrameBounds([IntPtr][int64]$item.windowId)
      if ($frame -and $frame.Count -ge 4) {
        $fx = [int]$frame[0] - [int]$item.x
        $fy = [int]$frame[1] - [int]$item.y
        $fw = [int]$frame[2]
        $fh = [int]$frame[3]
        if ($fx -ge 0 -and $fy -ge 0 -and $fw -gt 0 -and $fh -gt 0 -and
            ($fx + $fw) -le $bmp.Width -and ($fy + $fh) -le $bmp.Height) {
          $trimL = $fx; $trimT = $fy
          $trimR = [int]$item.width - ($fx + $fw)
          $trimB = [int]$item.height - ($fy + $fh)
        }
      }
    } catch { }
    try {
      # DWM 对自绘标题栏/最大化窗口常常返回整窗矩形，再用像素黑带兜底。
      $black = Get-BlackInsets $bmp
      if ($black -and $black.Count -ge 4) {
        $trimL = [Math]::Max($trimL, [int]$black[0])
        $trimT = [Math]::Max($trimT, [int]$black[1])
        $trimR = [Math]::Max($trimR, [int]$black[2])
        $trimB = [Math]::Max($trimB, [int]$black[3])
      }
    } catch { }
    $trimL = [Math]::Max(0, [Math]::Min($trimL, 24))
    $trimT = [Math]::Max(0, [Math]::Min($trimT, 24))
    $trimR = [Math]::Max(0, [Math]::Min($trimR, 24))
    $trimB = [Math]::Max(0, [Math]::Min($trimB, 24))
    if (($trimL + $trimR) -ge $bmp.Width) { $trimL = 0; $trimR = 0 }
    if (($trimT + $trimB) -ge $bmp.Height) { $trimT = 0; $trimB = 0 }
    $srcX = $trimL; $srcY = $trimT
    $srcW = [int]$item.width - $trimL - $trimR
    $srcH = [int]$item.height - $trimT - $trimB
    # 被裁掉的是不可见边框；用内容边缘的标题栏底色补满外框，避免窗口周围露出一圈壁纸。
    if ($trimL -gt 0 -or $trimT -gt 0 -or $trimR -gt 0 -or $trimB -gt 0) {
      $sampleX = [Math]::Min($srcX + 2, $bmp.Width - 1)
      $sampleY = [Math]::Min($srcY + 2, $bmp.Height - 1)
      $borderBrush = [System.Drawing.SolidBrush]::new($bmp.GetPixel($sampleX, $sampleY))
      $graphics.FillRectangle($borderBrush, [int]($item.x * $scale), [int]($item.y * $scale), [int]($item.width * $scale), [int]($item.height * $scale))
      $borderBrush.Dispose()
    }
    $destRect = New-Object System.Drawing.Rectangle(
      [int](($item.x + $srcX) * $scale), [int](($item.y + $srcY) * $scale),
      [Math]::Max(1, [int]($srcW * $scale)), [Math]::Max(1, [int]($srcH * $scale)))
    $srcRect = New-Object System.Drawing.Rectangle($srcX, $srcY, $srcW, $srcH)
    $graphics.DrawImage($bmp, $destRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
  }
  $hasFrameContent = $baseCaptured -or $capturedAppCount -gt 0
  $allAppsFailed = ($appWindows.Count -gt 0 -and $capturedAppCount -eq 0)
  if (-not $hasFrameContent -or $allAppsFailed) {
    $message = if ($allAppsFailed) {
      "$($appWindows.Count) 个应用窗口截图失败，桌面只剩壁纸层"
    } else {
      '桌面和应用窗口都没有截到画面'
    }
    Set-EabFrameHealthFailure $message
    $health = Get-EabFrameHealth
    # 连续失败到阈值后不再回壁纸/旧帧，明确报失败，让预览显示抓帧异常。
    if ((-not $hasFrameContent) -or $health.state -eq 'failed') {
      $graphics.Dispose()
      $canvas.Dispose()
      return @{
        id = $req.id
        ok = $false
        unavailable = $true
        desktop = 'isolated'
        desktopName = $script:Name
        mode = 'desktop'
        desktopWidth = $desktopWidth
        desktopHeight = $desktopHeight
        windowCount = $windows.Count
        windows = @($windows)
        unavailableWindows = @($unavailable)
        error = $message
        frameState = $health.state
        frameFailureStreak = $health.failureStreak
        frameFailureThreshold = $health.failureThreshold
        frameLastError = $health.lastError
        capturedAt = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
        hostPid = $PID
      }
    }
  } else {
    Set-EabFrameHealthSuccess $unavailable.Count
  }
  $health = Get-EabFrameHealth

  Remove-StaleWindowCache $windows
  $graphics.Dispose()

  $targetBmp = $canvas
  $width = $targetBmp.Width
  $height = $targetBmp.Height
  $mime = 'image/jpeg'
  $data = Convert-BitmapToBase64 $targetBmp $mime 88
  $targetBmp.Dispose()

  $active = $null
  if ($script:InputWindow -ne [IntPtr]::Zero) {
    $active = $windows | Where-Object { $_.windowId -eq $script:InputWindow.ToInt64() } | Select-Object -First 1
  }
  if (-not $active) {
    $active = $windows | Where-Object { $_.title -ne 'Program Manager' -and $_.className -ne 'Shell_TrayWnd' } | Select-Object -First 1
  }
  return @{
    id = $req.id
    ok = $true
    desktop = 'isolated'
    desktopName = $script:Name
    mode = 'desktop'
    desktopWidth = $desktopWidth
    desktopHeight = $desktopHeight
    width = $width
    height = $height
    mime = $mime
    data = $data
    windowCount = $windows.Count
    windows = @($windows)
    shellWindowId = $(if ($shell) { [int64]$shell.windowId } else { 0 })
    shellCaptured = $baseCaptured
    unavailableWindows = @($unavailable)
    reusedWindows = [int]$script:FrameReusedCount
    activeWindowId = $(if ($active) { [int64]$active.windowId } else { 0 })
    title = $(if ($active) { [string]$active.title } else { '虚拟桌面' })
    frameState = $health.state
    frameFailureStreak = $health.failureStreak
    frameFailureThreshold = $health.failureThreshold
    frameLastError = $health.lastError
    capturedAt = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
    hostPid = $PID
  }
}

function Get-TargetWindow([double]$xRatio = 0.5, [double]$yRatio = 0.5) {
  $windows = @(Get-Windows | Where-Object { $_.width -ge 2 -and $_.height -ge 2 })
  if ($windows.Count -eq 0) { return $null }
  $shell = Get-ShellWindow $windows
  $width = if ($shell) { [int]$shell.width } else { [int][EabVdHost]::ScreenWidth() }
  $height = if ($shell) { [int]$shell.height } else { [int][EabVdHost]::ScreenHeight() }
  if ($width -lt 2) { $width = 1280 }
  if ($height -lt 2) { $height = 720 }
  $screenX = [int][Math]::Round([Math]::Max([double]0, [Math]::Min([double]1, [double]$xRatio)) * $width)
  $screenY = [int][Math]::Round([Math]::Max([double]0, [Math]::Min([double]1, [double]$yRatio)) * $height)
  $apps = @($windows | Where-Object {
      $_.title -ne 'Program Manager' -and
      $screenX -ge $_.x -and $screenX -lt ($_.x + $_.width) -and
      $screenY -ge $_.y -and $screenY -lt ($_.y + $_.height)
    })
  $target = $null
  if ($apps.Count -gt 0) { $target = $apps[0] }
  elseif ($shell) { $target = $shell }
  else { $target = $windows[0] }
  if (-not $target) { return $null }
  $topHwnd = [IntPtr][int64]$target.windowId
  $clientX = $screenX - [int]$target.clientScreenX
  $clientY = $screenY - [int]$target.clientScreenY
  # 非客户区（标题栏/边框/系统按钮/滚动条）必须用真实客户区矩形判断。
  # 旧写法拿窗口外框宽高当客户区，标题栏永远被当成 client，最小化/最大化/关闭点了都没反应。
  $clientWidth = [int]$target.clientWidth
  $clientHeight = [int]$target.clientHeight
  $inClient = $clientWidth -gt 0 -and $clientHeight -gt 0 -and
    $screenX -ge [int]$target.clientScreenX -and
    $screenX -lt ([int]$target.clientScreenX + $clientWidth) -and
    $screenY -ge [int]$target.clientScreenY -and
    $screenY -lt ([int]$target.clientScreenY + $clientHeight)
  $area = if ($inClient) { 'client' } else { 'nonClient' }
  $hitCode = 0
  try { $hitCode = [EabVdHost]::HitTest($topHwnd, $screenX, $screenY) } catch { }
  $menuIndex = -1
  try { $menuIndex = [EabVdHost]::MenuBarIndex($topHwnd, $screenX, $screenY) } catch { }
  if ($menuIndex -ge 0) {
    # 经典菜单栏是 top-level 窗口管理的非客户区，不能被下面的 Edit/DirectUI 子控件吃掉。
    $area = 'menu'
    $hitCode = 5
  }
  $inputHwnd = $topHwnd
  $inputX = $clientX
  $inputY = $clientY
  $child = [IntPtr]::Zero
  $scrollBar = $null
  if ($area -eq 'client' -and $clientX -ge 0 -and $clientY -ge 0) {
    $deepX = $clientX
    $deepY = $clientY
    try { $child = [EabVdHost]::ChildAtDeep($topHwnd, [ref]$deepX, [ref]$deepY) } catch { }
    if ($child -ne [IntPtr]::Zero -and $child -ne $topHwnd) {
      $inputHwnd = $child
      $inputX = $deepX
      $inputY = $deepY
      $scrollBar = Get-ChildScrollBar $child $screenX $screenY
      if ($scrollBar) {
        # 子控件（多行 Edit 等）的纵向滚动条不在顶层客户区判定里，单独标成 scroll。
        $scrollBar | Add-Member -NotePropertyName topHwnd -NotePropertyValue $topHwnd -Force
        $area = 'scroll'
        $hitCode = 7
      }
    }
  }
  # 横向条通常在客户区下方，按 inClient 判断会直接落到 nonClient 分支；
  # 这里再向下钻一次，允许点在客户区外的底边仍命中子控件滚动条。
  if (-not $scrollBar -and $clientX -ge 0 -and $clientY -ge 0) {
    $deepX = $clientX
    $deepY = $clientY
    try { $child = [EabVdHost]::ChildAtDeep($topHwnd, [ref]$deepX, [ref]$deepY) } catch { }
    if ($child -ne [IntPtr]::Zero -and $child -ne $topHwnd) {
      $scrollBar = Get-ChildScrollBar $child $screenX $screenY
      if ($scrollBar) {
        $inputHwnd = $child
        $inputX = $deepX
        $inputY = $deepY
        $scrollBar | Add-Member -NotePropertyName topHwnd -NotePropertyValue $topHwnd -Force
        $area = 'scroll'
        $hitCode = 7
      }
    }
  }
  # 状态栏/边框有时压在 Edit 的横向条上，ChildAtDeep 会返回 statusbar 而不是 Edit；
  # 底部命中不到时直接找窗口里的第一个 Edit 再试一次。
  if (-not $scrollBar -and $clientY -ge 0) {
    $edit = [IntPtr]::Zero
    try { $edit = [EabVdHost]::FindFirstEdit($topHwnd) } catch { }
    if ($edit -ne [IntPtr]::Zero) {
      $scrollBar = Get-ChildScrollBar $edit $screenX $screenY
      if ($scrollBar) {
        $scrollBar | Add-Member -NotePropertyName topHwnd -NotePropertyValue $topHwnd -Force
        $area = 'scroll'
        $hitCode = 7
      }
    }
  }
  if (-not $scrollBar) {
    try { $topInfo = [EabVdHost]::HorizontalScrollBarInfo($topHwnd) } catch { $topInfo = $null }
    if ($topInfo -and $topInfo.Count -ge 8) {
      $sLeft = [int]$topInfo[0]; $sTop = [int]$topInfo[1]
      $sHeight = [int]$topInfo[2]; $sWidth = [int]$topInfo[3]
      if ($screenX -ge $sLeft -and $screenX -lt ($sLeft + $sWidth) -and
          $screenY -ge $sTop -and $screenY -lt ($sTop + $sHeight)) {
        $scrollBar = [pscustomobject]@{
          hwnd = $topHwnd; orientation = 'horizontal'
          left = $sLeft; top = $sTop; height = $sHeight; width = $sWidth
          min = [int]$topInfo[4]; max = [int]$topInfo[5]; page = [int]$topInfo[6]; pos = [int]$topInfo[7]
          topHwnd = $topHwnd
        }
        $area = 'scroll'
        $hitCode = 7
      }
    }
  }
  return [pscustomobject]@{
    window = $target
    topHwnd = $topHwnd
    inputHwnd = $inputHwnd
    scrollBar = $scrollBar
    screenX = $screenX
    screenY = $screenY
    clientX = $inputX
    clientY = $inputY
    area = $area
    hitTest = $hitCode
    menuIndex = $menuIndex
    desktopWidth = $width
    desktopHeight = $height
  }
}

function Test-ExplorerAddressBar([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return $false }
  try {
    return ([EabVdHost]::ClassOf($h) -eq 'ToolbarWindow32' -and [EabVdHost]::TitleOf($h) -match '^地址')
  } catch { return $false }
}

function Test-WindowAlive([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return $false }
  try { return [EabVdHost]::IsWindow($h) } catch { return $false }
}

function Get-Mnemonic([string]$raw) {
  $amp = $raw.IndexOf('&')
  if ($amp -lt 0 -or $amp + 1 -ge $raw.Length) { return '' }
  $char = [string]$raw[$amp + 1]
  if ($char -eq '&') { return '' }
  return $char.ToUpperInvariant()
}

function Convert-MenuLabel([string]$raw) {
  $text = ($raw -replace '&', '').Trim()
  $tab = [char]9
  $pos = $text.IndexOf($tab)
  if ($pos -ge 0) {
    return @{ label = $text.Substring(0, $pos).Trim(); shortcut = $text.Substring($pos + 1).Trim() }
  }
  return @{ label = $text; shortcut = '' }
}

# 隐藏桌面上 GetMenuItemRect 对所有项都返回失败，命中不到具体菜单栏项。
# 用菜单文字宽度做一次近似：Windows 经典菜单每项宽 ≈ 文本宽 + 左右内边距。
# 这里同时给鼠标命中和 Alt 助记键浮层提供栏目位置。
function Get-MenuBarLayout($window) {
  $bars = @()
  if (-not $window) { return $bars }
  $hwnd = [IntPtr][int64]$window.windowId
  $count = [EabVdHost]::MenuBarCount($hwnd)
  if ($count -le 0) { return $bars }
  $graphics = $null
  $font = $null
  try {
    $graphics = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
    try { $font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9) }
    catch { $font = New-Object System.Drawing.Font('Segoe UI', 9) }
    $cursor = [double][int]$window.clientScreenX
    for ($i = 0; $i -lt $count; $i++) {
      $raw = [string][EabVdHost]::MenuBarLabel($hwnd, $i)
      $item = Convert-MenuLabel $raw
      if (-not $item.label) { continue }
      $textWidth = [double]$graphics.MeasureString($item.label, $font).Width
      $itemWidth = [Math]::Max(34.0, $textWidth + 18.0)
      $bars += [pscustomobject]@{
        index = $i
        label = $item.label
        shortcut = $item.shortcut
        mnemonic = (Get-Mnemonic $raw)
        x = [int][Math]::Round($cursor)
        y = [int]$window.clientScreenY
        width = [int][Math]::Round($itemWidth)
      }
      $cursor += $itemWidth
    }
  } catch { } finally {
    if ($font) { $font.Dispose() }
    if ($graphics) { $graphics.Dispose() }
  }
  return $bars
}

function Get-MenuBarIndexApprox($window, [int]$screenX) {
  foreach ($bar in @(Get-MenuBarLayout $window)) {
    if ($screenX -ge $bar.x -and $screenX -lt ($bar.x + $bar.width)) { return [int]$bar.index }
  }
  return -1
}

function Get-MenuItems([IntPtr]$menu, [int]$depth = 0) {
  $items = @()
  if ($menu -eq [IntPtr]::Zero -or $depth -ge 4) { return @() }
  $count = [EabVdHost]::MenuHandleCount($menu)
  for ($i = 0; $i -lt $count; $i++) {
    if ([EabVdHost]::MenuHandleSeparator($menu, $i)) {
      $items += [pscustomobject]@{ separator = $true }
      continue
    }
    $raw = [string][EabVdHost]::MenuHandleLabel($menu, $i)
    $item = Convert-MenuLabel $raw
    if (-not $item.label) { continue }
    $children = @()
    if ([EabVdHost]::MenuHandleHasChildren($menu, $i)) {
      $children = Get-MenuItems ([EabVdHost]::ChildMenuHandle($menu, $i)) ($depth + 1)
    }
    $items += [pscustomobject]@{
      separator = $false
      id = [int][EabVdHost]::MenuHandleCommand($menu, $i)
      label = $item.label
      shortcut = $item.shortcut
      mnemonic = (Get-Mnemonic $raw)
      enabled = [bool][EabVdHost]::MenuHandleEnabled($menu, $i)
      submenu = [bool][EabVdHost]::MenuHandleHasChildren($menu, $i)
      children = @($children)
    }
  }
  return $items
}

# 经典菜单的弹出层在隐藏桌面上点不开，但菜单结构和命令号是可靠的。
# 宿主只负责把“这一栏有哪些命令”交出去，预览页画一个本地菜单，选中后回传 WM_COMMAND。
function Get-MenuBar($window, [int]$barIndex) {
  if (-not $window) { return $null }
  $hwnd = [IntPtr][int64]$window.windowId
  $count = [EabVdHost]::MenuBarCount($hwnd)
  if ($barIndex -lt 0 -or $barIndex -ge $count) { return $null }
  $raw = [string][EabVdHost]::MenuBarLabel($hwnd, $barIndex)
  $top = Convert-MenuLabel $raw
  if (-not $top.label) { $top.label = "菜单 $($barIndex + 1)" }
  $root = [EabVdHost]::RootMenuHandle($hwnd)
  $items = @(Get-MenuItems ([EabVdHost]::ChildMenuHandle($root, $barIndex)) 0)
  return [pscustomobject]@{
    index = $barIndex
    label = $top.label
    shortcut = $top.shortcut
    mnemonic = (Get-Mnemonic $raw)
    items = $items
  }
}

# Alt 助记键需要一个不依赖鼠标点击的入口：直接读当前窗口的菜单栏结构。
# 返回每一栏的近似屏幕位置和完整菜单树，预览页按 Alt 后本地浮层打开。
function Invoke-MenuBar($req) {
  $windows = @(Get-Windows | Where-Object { $_.title -ne 'Program Manager' -and $_.width -ge 2 -and $_.height -ge 2 })
  $window = $null
  $targetId = [int64]$req.windowId
  if ($targetId -gt 0) {
    $window = @($windows | Where-Object { $_.windowId -eq $targetId } | Select-Object -First 1)[0]
  }
  if (-not $window) {
    $inputId = 0
    try { $inputId = [int64]$script:InputWindow.ToInt64() } catch { }
    if ($inputId -gt 0) {
      $window = @($windows | Where-Object { $_.windowId -eq $inputId } | Select-Object -First 1)[0]
    }
  }
  if (-not $window) {
    $window = @($windows | Where-Object { $_.active } | Select-Object -First 1)[0]
  }
  if (-not $window) { return @{ id = $req.id; ok = $false; error = '当前没有可读取菜单的窗口' } }
  $layout = @(Get-MenuBarLayout $window)
  if ($layout.Count -eq 0) { return @{ id = $req.id; ok = $false; error = '当前窗口没有经典菜单栏' } }
  $screenWidth = [int][EabVdHost]::ScreenWidth()
  $screenHeight = [int][EabVdHost]::ScreenHeight()
  if ($screenWidth -lt 2 -or $screenHeight -lt 2) { return @{ id = $req.id; ok = $false; error = '拿不到桌面尺寸' } }
  $bars = @()
  foreach ($bar in $layout) {
    $menu = Get-MenuBar $window ([int]$bar.index)
    if (-not $menu) { continue }
    $bars += [pscustomobject]@{
      index = [int]$bar.index
      label = [string]$bar.label
      mnemonic = [string]$bar.mnemonic
      xRatio = [double]$bar.x / $screenWidth
      yRatio = [double]$bar.y / $screenHeight
      menu = $menu
    }
  }
  return @{
    id = $req.id
    ok = $true
    windowId = [int64]$window.windowId
    title = [string]$window.title
    desktopWidth = $screenWidth
    desktopHeight = $screenHeight
    bars = @($bars)
  }
}

function Invoke-FocusWindow($req) {
  $id = [int64]$req.windowId
  if ($id -le 0) { return @{ id = $req.id; ok = $false; error = 'focusWindow 需要 windowId' } }
  $windows = @(Get-Windows)
  $hit = @($windows | Where-Object { $_.windowId -eq $id }) | Select-Object -First 1
  if (-not $hit) {
    return @{ id = $req.id; ok = $false; error = '窗口已经关闭，请刷新窗口列表' }
  }
  $hwnd = [IntPtr]$id
  $restored = $false
  try {
    if ([EabVdHost]::IsIconic($hwnd)) {
      [void][EabVdHost]::ShowWindow($hwnd, 9)
      $restored = $true
    }
  } catch { }
  [EabVdHost]::ForceToTop($hwnd)
  [EabVdHost]::ActivateWindow($hwnd)
  # 隐藏桌面的“当前窗口”以宿主记录的输入目标为准；不更新它，切完仍是旧窗口高亮，
  # 后续键盘输入也会继续发给旧窗口。置顶和活动标记都依赖这一句。
  $script:InputWindow = $hwnd
  Start-Sleep -Milliseconds 120
  return @{
    id = $req.id
    ok = $true
    windowId = $id
    title = [string]$hit.title
    process = [string]$hit.process
    restored = $restored
    windowCount = $windows.Count
  }
}

function Get-ProcessCpuSeconds($proc) {
  try {
    if ($proc.TotalProcessorTime) { return [double]$proc.TotalProcessorTime.TotalSeconds }
  } catch { }
  try { return [double]$proc.CPU } catch { return 0 }
}

function Invoke-Stats($req) {
  # 隐藏桌面没有任务栏，预览窗用这条命令给它补一份资源读数。
  # CPU 是两次采样之间所有相关进程的增量，按逻辑处理器数折算成任务管理器口径。
  $windows = @(Get-Windows)
  $pids = @($windows | ForEach-Object { [int]$_.pid } | Where-Object { $_ -gt 0 } | Sort-Object -Unique)
  if ($PID -gt 0 -and $pids -notcontains $PID) { $pids = @($pids + $PID) }
  $cpuSeconds = 0.0
  $memoryBytes = 0L
  $processCount = 0
  foreach ($procId in $pids) {
    $proc = $null
    try { $proc = Get-Process -Id $procId -ErrorAction Stop } catch { continue }
    $processCount++
    try { $memoryBytes += [int64]$proc.WorkingSet64 } catch { }
    $cpuSeconds += Get-ProcessCpuSeconds $proc
  }
  $now = [DateTimeOffset]::Now
  $elapsed = 0.0
  $deltaCpu = 0.0
  if ($script:StatsSample) {
    $elapsed = ($now - $script:StatsSample.At).TotalSeconds
    if ($elapsed -gt 0 -and $cpuSeconds -ge $script:StatsSample.CpuSeconds) {
      $deltaCpu = $cpuSeconds - $script:StatsSample.CpuSeconds
    }
  }
  $cpuPercent = 0.0
  if ($elapsed -ge 0.2) {
    $cpuPercent = [Math]::Round(($deltaCpu / $elapsed / [Math]::Max(1, [Environment]::ProcessorCount)) * 100, 1)
  }
  $script:StatsSample = @{ At = $now; CpuSeconds = $cpuSeconds }
  return @{
    id = $req.id
    ok = $true
    desktop = 'isolated'
    desktopName = $script:Name
    cpuPercent = $cpuPercent
    memoryBytes = $memoryBytes
    processCount = $processCount
    windowCount = $windows.Count
    hostPid = $PID
    sampledAt = $now.ToUnixTimeMilliseconds()
  }
}

function Invoke-MenuCommand($req) {
  $windowId = [int64]$req.windowId
  $commandId = [int]$req.commandId
  if ($commandId -le 0 -or $commandId -gt 65535) {
    return @{ id = $req.id; ok = $false; error = '菜单命令号不合法' }
  }
  $windows = @(Get-Windows)
  $target = $windows | Where-Object { $_.windowId -eq $windowId } | Select-Object -First 1
  if (-not $target) { return @{ id = $req.id; ok = $false; error = '这个窗口已经不在了' } }
  $hwnd = [IntPtr][int64]$target.windowId
  [EabVdHost]::ActivateWindow($hwnd)
  # WM_COMMAND：wParam 低 16 位是命令号，高 16 位通知码为 0。
  [void][EabVdHost]::PostCommand($hwnd, 0x0111, [uint32]$commandId)
  Start-Sleep -Milliseconds 60
  return @{
    id = $req.id; ok = $true
    windowId = $windowId
    title = [string]$target.title
    commandId = $commandId
  }
}

function Get-FocusedControl([IntPtr]$top) {
  if ($top -eq [IntPtr]::Zero) { return [IntPtr]::Zero }
  try { return [EabVdHost]::FocusedChild($top) } catch { return [IntPtr]::Zero }
}

function Get-WindowInputControl($window) {
  $topHwnd = [IntPtr][int64]$window.windowId
  $focused = Get-FocusedControl $topHwnd
  if ($focused -ne [IntPtr]::Zero) { return $focused }
  # 文件打开/保存对话框的焦点可能落在 ComboBox 内部，GUIThreadInfo 取不到时
  # 再用地址栏同一套 ComboBox->Edit 查找兜底。
  if ([string]$window.className -eq '#32770') {
    try {
      $edit = [EabVdHost]::FindComboEdit($topHwnd)
      if ($edit -ne [IntPtr]::Zero) { return $edit }
      $edit = [EabVdHost]::FindFirstEdit($topHwnd)
      if ($edit -ne [IntPtr]::Zero) { return $edit }
    } catch { }
  }
  return [IntPtr]::Zero
}

function Get-ChildScrollBar([IntPtr]$child, [int]$screenX, [int]$screenY) {
  if ($child -eq [IntPtr]::Zero) { return $null }
  # 同一个 Edit 往往同时有纵/横两条滚动条。不能“有纵向信息就只试纵向”，
  # 否则点在底部横向条上永远返回 null。
  foreach ($orientation in @('vertical', 'horizontal')) {
    $info = $null
    try {
      if ($orientation -eq 'vertical') { $info = [EabVdHost]::VerticalScrollBarInfo($child) }
      else { $info = [EabVdHost]::HorizontalScrollBarInfo($child) }
    } catch { continue }
    if (-not $info -or $info.Count -lt 8) { continue }
    $left = [int]$info[0]
    $top = [int]$info[1]
    $height = [int]$info[2]
    $width = [int]$info[3]
    if ($screenX -lt $left -or $screenX -ge ($left + $width) -or
        $screenY -lt $top -or $screenY -ge ($top + $height)) { continue }
    return [pscustomobject]@{
      hwnd = $child; orientation = $orientation
      left = $left; top = $top; height = $height; width = $width
      min = [int]$info[4]; max = [int]$info[5]; page = [int]$info[6]; pos = [int]$info[7]
    }
  }
  return $null
}

function Start-ScrollDrag($scrollBar, [int]$screenX, [int]$screenY) {
  $horizontal = [string]$scrollBar.orientation -eq 'horizontal'
  $length = if ($horizontal) { [int][Math]::Max(1, $scrollBar.width) } else { [int][Math]::Max(1, $scrollBar.height) }
  $start = if ($horizontal) { [int]$scrollBar.left } else { [int]$scrollBar.top }
  $coord = if ($horizontal) { $screenX } else { $screenY }
  $total = [int][Math]::Max(1, $scrollBar.max - $scrollBar.min + 1)
  $page = [int][Math]::Max(1, $scrollBar.page)
  $thumbLength = [int][Math]::Max(20, [Math]::Round($length * $page / $total))
  if ($thumbLength -gt $length) { $thumbLength = $length }
  $travel = [int][Math]::Max(0, $length - $thumbLength)
  $trackMax = [int][Math]::Max(1, $scrollBar.max - $scrollBar.min - $page + 1)
  $thumbPos = 0
  if ($trackMax -gt 1) {
    $thumbPos = [int][Math]::Round(($scrollBar.pos - $scrollBar.min) * $travel / $trackMax)
  }
  $thumbPos = [int][Math]::Max(0, [Math]::Min($travel, $thumbPos))
  $offset = $coord - ($start + $thumbPos)
  if ($offset -lt 0 -or $offset -gt $thumbLength) { $offset = [int][Math]::Round($thumbLength / 2) }
  return [pscustomobject]@{
    hwnd = $scrollBar.hwnd; topHwnd = $scrollBar.topHwnd
    orientation = $scrollBar.orientation; start = $start; length = $length; min = $scrollBar.min
    max = $scrollBar.max; page = $page; thumbLength = $thumbLength; travel = $travel
    trackMax = $trackMax; offset = $offset
  }
}

function Set-ScrollDragPosition($drag, [int]$screenX, [int]$screenY) {
  $horizontal = [string]$drag.orientation -eq 'horizontal'
  $coord = if ($horizontal) { $screenX } else { $screenY }
  $thumbPos = [int][Math]::Max(0, [Math]::Min($drag.travel, $coord - $drag.start - $drag.offset))
  $pos = [int]$drag.min
  if ($drag.travel -gt 0) {
    $pos = [int][Math]::Round($drag.min + $thumbPos * $drag.trackMax / $drag.travel)
  }
  $pos = [int][Math]::Max($drag.min, [Math]::Min($drag.max, $pos))
  $className = [EabVdHost]::ClassOf([IntPtr][int64]$drag.hwnd)
  if ($horizontal -and $className -like '*SysListView32*') {
    # ListView 对 WM_HSCROLL 的 THUMBTRACK 不移动内容，LVM_SCROLL 才能同时滚动内容与滚动条。
    $info = [EabVdHost]::HorizontalScrollBarInfo([IntPtr][int64]$drag.hwnd)
    $current = if ($info -and $info.Count -ge 8) { [int]$info[7] } else { 0 }
    if ($pos -ne $current) { [void][EabVdHost]::ScrollListView([IntPtr][int64]$drag.hwnd, $pos - $current) }
  } elseif ($horizontal -and ($className -eq 'Edit' -or $className -like 'RichEdit*')) {
    # Edit/RichEdit 的 WM_HSCROLL 经常只动滚动条不动视图，直接按字符列滚动。
    $info = [EabVdHost]::HorizontalScrollBarInfo([IntPtr][int64]$drag.hwnd)
    $current = if ($info -and $info.Count -ge 8) { [int]$info[7] } else { 0 }
    if ($pos -ne $current) { [EabVdHost]::ScrollEditColumns([IntPtr][int64]$drag.hwnd, $pos - $current) }
  } elseif (-not $horizontal -and $className -eq 'Edit') {
    # 多行 Edit 对 WM_VSCROLL 的 THUMBTRACK 不一定会移动视图，直接按行滚动更可靠。
    $info = [EabVdHost]::VerticalScrollBarInfo([IntPtr][int64]$drag.hwnd)
    $current = if ($info -and $info.Count -ge 8) { [int]$info[7] } else { 0 }
    if ($pos -ne $current) { [EabVdHost]::ScrollEditLines([IntPtr][int64]$drag.hwnd, $pos - $current) }
  } elseif ($horizontal) {
    [void][EabVdHost]::SendHScroll([IntPtr][int64]$drag.hwnd, 5, $pos)
    [void][EabVdHost]::SendHScroll([IntPtr][int64]$drag.topHwnd, 5, $pos)
  } else {
    [void][EabVdHost]::SendVScroll([IntPtr][int64]$drag.hwnd, 5, $pos)
    [void][EabVdHost]::SendVScroll([IntPtr][int64]$drag.topHwnd, 5, $pos)
  }
  $drag | Add-Member -NotePropertyName lastPos -NotePropertyValue $pos -Force
  return $pos
}

function End-ScrollDrag($drag) {
  $horizontal = [string]$drag.orientation -eq 'horizontal'
  if ($null -ne $drag.lastPos) {
    if ($horizontal) {
      [void][EabVdHost]::SendHScroll([IntPtr][int64]$drag.hwnd, 4, [int]$drag.lastPos)
      [void][EabVdHost]::SendHScroll([IntPtr][int64]$drag.topHwnd, 4, [int]$drag.lastPos)
    } else {
      [void][EabVdHost]::SendVScroll([IntPtr][int64]$drag.hwnd, 4, [int]$drag.lastPos)
      [void][EabVdHost]::SendVScroll([IntPtr][int64]$drag.topHwnd, 4, [int]$drag.lastPos)
    }
  }
  if ($horizontal) {
    [void][EabVdHost]::PostHScroll([IntPtr][int64]$drag.hwnd, 8, 0)
  } else {
    [void][EabVdHost]::PostVScroll([IntPtr][int64]$drag.hwnd, 8, 0)
  }
}

function Get-KeyboardTarget {
  $windows = @(Get-Windows | Where-Object { $_.width -ge 2 -and $_.height -ge 2 })
  if ($windows.Count -eq 0) { return $null }
  # 模态对话框、消息框、新开的顶层窗口出现后，旧 InputWindow 仍然存活但已不是前台。
  # 先用 active 窗口纠正目标，再把 InputHwnd 落到它真正有焦点的子控件上。
  $active = $windows | Where-Object {
    $_.active -and $_.title -ne 'Program Manager' -and $_.className -ne 'Shell_TrayWnd'
  } | Select-Object -First 1

  function Use-KeyboardWindow($window) {
    $topHwnd = [IntPtr][int64]$window.windowId
    $script:InputWindow = $topHwnd
    $focused = Get-WindowInputControl $window
    $script:InputHwnd = if ($focused -ne [IntPtr]::Zero) { $focused } else { $topHwnd }
    return $window
  }

  if ($script:InputWindow -ne [IntPtr]::Zero) {
    if (Test-WindowAlive $script:InputWindow) {
      $hit = $windows | Where-Object { $_.windowId -eq $script:InputWindow.ToInt64() } | Select-Object -First 1
      if ($hit) {
        if ($active -and $active.windowId -ne $hit.windowId) { return Use-KeyboardWindow $active }
        $focused = Get-WindowInputControl $hit
        if ($focused -ne [IntPtr]::Zero) { $script:InputHwnd = $focused }
        return $hit
      }
    }
    # 记录的句柄已经失效（窗口关闭）：清掉旧焦点，避免后续输入发到死句柄上。
    $script:InputWindow = [IntPtr]::Zero
    $script:InputHwnd = [IntPtr]::Zero
  }
  $top = if ($active) { $active } else {
    $windows | Where-Object { $_.title -ne 'Program Manager' -and $_.className -ne 'Shell_TrayWnd' } | Select-Object -First 1
  }
  if ($top) { return Use-KeyboardWindow $top }
  return $windows[0]
}

function Invoke-Pointer($req) {
  $point = Get-TargetWindow ([double]$req.xRatio) ([double]$req.yRatio)
  if (-not $point) { return @{ id = $req.id; ok = $false; error = '虚拟桌面里没有可操作的窗口' } }
  $target = $point.window
  $topHwnd = [IntPtr][int64]$point.topHwnd
  $hwnd = [IntPtr][int64]$point.inputHwnd
  $effectiveInputHwnd = $hwnd
  $clientX = [int]$point.clientX
  $clientY = [int]$point.clientY
  if ($clientX -lt 0) { $clientX = 0 }
  if ($clientY -lt 0) { $clientY = 0 }
  $nonClient = [string]$point.area -ne 'client'
  $isScroll = [string]$point.area -eq 'scroll'
  $scrollBar = $point.scrollBar
  $hitCode = [int]$point.hitTest
  # 非客户区（标题栏/边框/系统按钮/滚动条）消息发给顶层窗口，坐标用屏幕坐标；客户区仍走子控件。
  $msgTarget = if ($nonClient) { $topHwnd } else { $hwnd }
  $msgX = if ($nonClient) { [int]$point.screenX } else { $clientX }
  $msgY = if ($nonClient) { [int]$point.screenY } else { $clientY }
  $action = ([string]$req.action).Trim().ToLowerInvariant()
  if ($isScroll) { $nonClient = $false }

  function Invoke-SystemButton([int]$code) {
    switch ($code) {
      8 { [void][EabVdHost]::PostCommand($topHwnd, [EabVdHost]::WM_SYSCOMMAND, [EabVdHost]::SC_MINIMIZE); return 'minimize' }
      9 {
        $command = if ([EabVdHost]::IsZoomed($topHwnd)) { [EabVdHost]::SC_RESTORE } else { [EabVdHost]::SC_MAXIMIZE }
        [void][EabVdHost]::PostCommand($topHwnd, [EabVdHost]::WM_SYSCOMMAND, $command)
        return $(if ($command -eq [EabVdHost]::SC_RESTORE) { 'restore' } else { 'maximize' })
      }
      20 { [void][EabVdHost]::PostCommand($topHwnd, [EabVdHost]::WM_CLOSE, 0); return 'close' }
      default { return '' }
    }
  }

  if ($isScroll -and $scrollBar) {
    [EabVdHost]::ActivateWindow($topHwnd)
    $script:InputWindow = $topHwnd
    $script:InputHwnd = $hwnd
    if ($action -eq 'down') {
      $script:ScrollDrag = Start-ScrollDrag $scrollBar ([int]$point.screenX) ([int]$point.screenY)
      $script:WindowDrag = $null
      $script:WindowResize = $null
      return @{
        id = $req.id; ok = $true; action = $action; area = 'scroll'; hitTest = 7
        windowId = [int64]$target.windowId; title = [string]$target.title
        screenX = [int]$point.screenX; screenY = [int]$point.screenY
        scrollBar = $true; orientation = [string]$script:ScrollDrag.orientation
        thumbLength = [int]$script:ScrollDrag.thumbLength; thumbHeight = [int]$script:ScrollDrag.thumbLength
      }
    }
    if ($action -eq 'move' -and $script:ScrollDrag) {
      $pos = Set-ScrollDragPosition $script:ScrollDrag ([int]$point.screenX) ([int]$point.screenY)
      return @{
        id = $req.id; ok = $true; action = $action; area = 'scroll'; hitTest = 7
        windowId = [int64]$target.windowId; title = [string]$target.title
        screenX = [int]$point.screenX; screenY = [int]$point.screenY
        scrollBar = $true; orientation = [string]$script:ScrollDrag.orientation; position = [int]$pos
      }
    }
    if ($action -eq 'up' -and $script:ScrollDrag) {
      End-ScrollDrag $script:ScrollDrag
      $script:ScrollDrag = $null
      return @{
        id = $req.id; ok = $true; action = $action; area = 'scroll'; hitTest = 7
        windowId = [int64]$target.windowId; title = [string]$target.title
        screenX = [int]$point.screenX; screenY = [int]$point.screenY
        scrollBar = $true
      }
    }
  }

  if ($nonClient -and $action -eq 'down') {
    [EabVdHost]::ActivateWindow($topHwnd)
    $script:InputWindow = $topHwnd
    $script:InputHwnd = $hwnd
    $systemAction = Invoke-SystemButton $hitCode
    if ($systemAction) {
      return @{
        id = $req.id; ok = $true; action = $action; systemAction = $systemAction
        xRatio = [double]$req.xRatio; yRatio = [double]$req.yRatio
        desktopWidth = [int]$point.desktopWidth; desktopHeight = [int]$point.desktopHeight
        windowId = [int64]$target.windowId; title = [string]$target.title
        screenX = [int]$point.screenX; screenY = [int]$point.screenY
        clientX = $clientX; clientY = $clientY; area = 'nonClient'; hitTest = $hitCode
      }
    }
    if ($hitCode -eq 2) {
      $script:WindowDrag = @{
        hwnd = $topHwnd; startX = [int]$point.screenX; startY = [int]$point.screenY
        x = [int]$target.x; y = [int]$target.y; width = [int]$target.width; height = [int]$target.height
      }
    } elseif ($hitCode -ge 10 -and $hitCode -le 17) {
      $script:WindowResize = @{
        hwnd = $topHwnd; hit = $hitCode; startX = [int]$point.screenX; startY = [int]$point.screenY
        x = [int]$target.x; y = [int]$target.y; width = [int]$target.width; height = [int]$target.height
      }
    } else {
      [void][EabVdHost]::PostNcMouse($topHwnd, [EabVdHost]::WM_NCLBUTTONDOWN, [int]$point.screenX, [int]$point.screenY, $hitCode)
    }
    return @{
      id = $req.id; ok = $true; action = $action
      xRatio = [double]$req.xRatio; yRatio = [double]$req.yRatio
      desktopWidth = [int]$point.desktopWidth; desktopHeight = [int]$point.desktopHeight
      windowId = [int64]$target.windowId; title = [string]$target.title
      screenX = [int]$point.screenX; screenY = [int]$point.screenY
      clientX = $clientX; clientY = $clientY; area = 'nonClient'; hitTest = $hitCode
      dragging = ($hitCode -eq 2); resizing = ($hitCode -ge 10 -and $hitCode -le 17)
    }
  }

  if ($action -eq 'down') {
    [EabVdHost]::ActivateWindow($topHwnd)
    $script:InputWindow = $topHwnd
    $script:InputHwnd = $hwnd
    $script:DragActive = $true
    $script:DragHwnd = $msgTarget
    $script:DragTop = $topHwnd
    $script:WindowDrag = $null
    $script:WindowResize = $null
    [void][EabVdHost]::PostMouse($msgTarget, [EabVdHost]::WM_LBUTTONDOWN, $msgX, $msgY, 1)
  } elseif ($action -eq 'move') {
    if ($script:WindowResize) {
      $resize = $script:WindowResize
      $dx = [int]$point.screenX - [int]$resize.startX
      $dy = [int]$point.screenY - [int]$resize.startY
      $x = [int]$resize.x; $y = [int]$resize.y; $w = [int]$resize.width; $h = [int]$resize.height
      $edge = [int]$resize.hit
      if ($edge -eq 10 -or $edge -eq 13 -or $edge -eq 16) { $x += $dx; $w -= $dx }
      if ($edge -eq 11 -or $edge -eq 14 -or $edge -eq 17) { $w += $dx }
      if ($edge -eq 12 -or $edge -eq 13 -or $edge -eq 14) { $y += $dy; $h -= $dy }
      if ($edge -eq 15 -or $edge -eq 16 -or $edge -eq 17) { $h += $dy }
      if ($w -lt 120) { if ($edge -eq 10 -or $edge -eq 13 -or $edge -eq 16) { $x = [int]$resize.x + [int]$resize.width - 120 }; $w = 120 }
      if ($h -lt 80) { if ($edge -eq 12 -or $edge -eq 13 -or $edge -eq 14) { $y = [int]$resize.y + [int]$resize.height - 80 }; $h = 80 }
      [EabVdHost]::MoveWindowTo([IntPtr][int64]$resize.hwnd, $x, $y, $w, $h)
      return @{
        id = $req.id; ok = $true; action = $action
        desktopWidth = [int]$point.desktopWidth; desktopHeight = [int]$point.desktopHeight
        windowId = [int64]$target.windowId; title = [string]$target.title
        screenX = [int]$point.screenX; screenY = [int]$point.screenY
        clientX = $clientX; clientY = $clientY; area = 'nonClient'
        resizing = $true
      }
    }
    if ($script:WindowDrag) {
      $drag = $script:WindowDrag
      [EabVdHost]::MoveWindowTo(
        [IntPtr][int64]$drag.hwnd,
        [int]$drag.x + ([int]$point.screenX - [int]$drag.startX),
        [int]$drag.y + ([int]$point.screenY - [int]$drag.startY),
        [int]$drag.width,
        [int]$drag.height
      )
      return @{
        id = $req.id
        ok = $true
        action = $action
        xRatio = [double]$req.xRatio
        yRatio = [double]$req.yRatio
        desktopWidth = [int]$point.desktopWidth
        desktopHeight = [int]$point.desktopHeight
        windowId = [int64]$target.windowId
        inputWindowId = [int64]$point.inputHwnd
        title = [string]$target.title
        screenX = [int]$point.screenX
        screenY = [int]$point.screenY
        clientX = $clientX
        clientY = $clientY
        area = [string]$point.area
        dragging = $true
      }
    }
    # 拖拽进行中复用按下时记录的句柄，避免移动过程中重新命中导致句柄飘移。
    $useHwnd = if ($script:DragActive) { $script:DragHwnd } else { $msgTarget }
    $buttons = if ($req.buttons -eq 1 -or $req.buttons -eq 3) { 1 } else { 0 }
    [void][EabVdHost]::PostMouse($useHwnd, [EabVdHost]::WM_MOUSEMOVE, $msgX, $msgY, $buttons)
  } elseif ($action -eq 'up') {
    $wasResize = $null -ne $script:WindowResize
    $wasDrag = $null -ne $script:WindowDrag
    $script:WindowDrag = $null
    $script:WindowResize = $null
    if ($nonClient) {
      $useHwnd = if ($script:DragActive) { $script:DragHwnd } else { $msgTarget }
      if (-not ($wasResize -or $wasDrag)) {
        [void][EabVdHost]::PostNcMouse($useHwnd, [EabVdHost]::WM_NCLBUTTONUP, [int]$point.screenX, [int]$point.screenY, $hitCode)
      }
      $script:DragActive = $false
      return @{ id = $req.id; ok = $true; action = $action; area = 'nonClient'; dragging = $false; resizing = $false }
    }
    $useHwnd = if ($script:DragActive) { $script:DragHwnd } else { $msgTarget }
    [void][EabVdHost]::PostMouse($useHwnd, [EabVdHost]::WM_LBUTTONUP, $msgX, $msgY, 0)
    $script:DragActive = $false
  } elseif ($action -eq 'click') {
    [EabVdHost]::ActivateWindow($topHwnd)
    $script:InputWindow = $topHwnd
    $script:InputHwnd = $hwnd
    if ($nonClient) {
      $systemAction = Invoke-SystemButton $hitCode
      if ($systemAction) {
        return @{
          id = $req.id; ok = $true; action = $action; systemAction = $systemAction
          windowId = [int64]$target.windowId; title = [string]$target.title; area = 'nonClient'; hitTest = $hitCode
        }
      }
      if ($hitCode -eq 2 -and [int]$req.detail -ge 2) {
        $command = if ([EabVdHost]::IsZoomed($topHwnd)) { [EabVdHost]::SC_RESTORE } else { [EabVdHost]::SC_MAXIMIZE }
        [void][EabVdHost]::PostCommand($topHwnd, [EabVdHost]::WM_SYSCOMMAND, $command)
        return @{ id = $req.id; ok = $true; action = $action; systemAction = 'maximize'; windowId = [int64]$target.windowId; title = [string]$target.title; area = 'nonClient'; hitTest = $hitCode }
      }
      if ($hitCode -eq 6 -or $hitCode -eq 7) {
        [void][EabVdHost]::PostNcMouse($topHwnd, [EabVdHost]::WM_NCLBUTTONDOWN, [int]$point.screenX, [int]$point.screenY, $hitCode)
        [void][EabVdHost]::PostNcMouse($topHwnd, [EabVdHost]::WM_NCLBUTTONUP, [int]$point.screenX, [int]$point.screenY, $hitCode)
      }
      if ($hitCode -eq 5) {
        $barIndex = [int]$point.menuIndex
        if ($barIndex -lt 0) { $barIndex = Get-MenuBarIndexApprox $target ([int]$point.screenX) }
        $menu = if ($barIndex -ge 0) { Get-MenuBar $target $barIndex } else { $null }
        if ($menu) {
          return @{
            id = $req.id; ok = $true; action = $action
            windowId = [int64]$target.windowId; title = [string]$target.title
            area = 'menu'; hitTest = $hitCode; menuBarIndex = $barIndex
            menuRequested = $true; menu = $menu
            screenX = [int]$point.screenX; screenY = [int]$point.screenY
          }
        }
        # 读不到菜单结构时保留旧的物理点击，至少不会静默吞掉。
        [void][EabVdHost]::PostNcMouse($topHwnd, [EabVdHost]::WM_NCLBUTTONDOWN, [int]$point.screenX, [int]$point.screenY, 5)
        [void][EabVdHost]::PostNcMouse($topHwnd, [EabVdHost]::WM_NCLBUTTONUP, [int]$point.screenX, [int]$point.screenY, 5)
      }
      return @{
        id = $req.id; ok = $true; action = $action
        windowId = [int64]$target.windowId; title = [string]$target.title; area = 'menu'; hitTest = $hitCode
      }
    }
    $iconResult = $null
    if ([string]$target.className -eq 'Shell_TrayWnd') {
      if ($clientX -lt 90) {
        # 原生开始菜单进不了隐藏桌面；把开始按钮改成本地开始面板的入口，
        # 面板由预览页绘制，应用清单和启动仍走宿主。
        return @{
          id = $req.id; ok = $true; action = $action; windowId = [int64]$target.windowId
          title = [string]$target.title; area = 'client'; shellAction = 'start'
        }
      }
      # 任务栏是 XAML/DirectUI 自绘，PostMessage 不会触发按钮；先同步投递，再补一次顶层。
      [void][EabVdHost]::SendMouse($hwnd, [EabVdHost]::WM_LBUTTONDOWN, $clientX, $clientY, 1)
      [void][EabVdHost]::SendMouse($hwnd, [EabVdHost]::WM_LBUTTONUP, $clientX, $clientY, 0)
      [void][EabVdHost]::SendMouse($topHwnd, [EabVdHost]::WM_LBUTTONDOWN, $clientX, $clientY, 1)
      [void][EabVdHost]::SendMouse($topHwnd, [EabVdHost]::WM_LBUTTONUP, $clientX, $clientY, 0)
      return @{
        id = $req.id; ok = $true; action = $action; windowId = [int64]$target.windowId
        title = [string]$target.title; area = 'client'; shellAction = 'taskbar'
      }
    }
    if ([int]$req.detail -ge 2) {
      # 只在桌面宿主上探测图标列表；普通应用窗口内部也可能有 SysListView32，
      # 无条件探测会把列表项误当成桌面图标。
      if (([string]$target.className -eq 'Progman') -or ([string]$target.className -eq 'WorkerW')) {
        $iconResult = Open-DesktopIconAt $topHwnd ([int]$point.screenX) ([int]$point.screenY)
      }
      if (-not ($iconResult -and $iconResult.opened)) {
        # 资源管理器/列表控件对 WM_LBUTTONDBLCLK 不敏感，按系统双击节奏发两次完整点击。
        [void][EabVdHost]::PostMouse($msgTarget, [EabVdHost]::WM_LBUTTONDOWN, $msgX, $msgY, 1)
        Start-Sleep -Milliseconds 30
        [void][EabVdHost]::PostMouse($msgTarget, [EabVdHost]::WM_LBUTTONUP, $msgX, $msgY, 0)
        Start-Sleep -Milliseconds 70
        [void][EabVdHost]::PostMouse($msgTarget, [EabVdHost]::WM_LBUTTONDOWN, $msgX, $msgY, 1)
        [void][EabVdHost]::PostMouse($msgTarget, [EabVdHost]::WM_LBUTTONDBLCLK, $msgX, $msgY, 1)
        Start-Sleep -Milliseconds 30
        [void][EabVdHost]::PostMouse($msgTarget, [EabVdHost]::WM_LBUTTONUP, $msgX, $msgY, 0)
      }
    } else {
      [void][EabVdHost]::PostMouse($msgTarget, [EabVdHost]::WM_LBUTTONDOWN, $msgX, $msgY, 1)
      [void][EabVdHost]::PostMouse($msgTarget, [EabVdHost]::WM_LBUTTONUP, $msgX, $msgY, 0)
    }
    # Explorer 地址栏点开后才会生成 ComboBox 里的 Edit；把后续键盘目标从
    # 面包屑工具栏迁到 Edit，否则字符全进了 ToolbarWindow32，地址栏不会变。
    if (-not $nonClient -and (Test-ExplorerAddressBar $hwnd)) {
      Start-Sleep -Milliseconds 150
      $addressEdit = [EabVdHost]::FindComboEdit($topHwnd)
      if ($addressEdit -ne [IntPtr]::Zero) {
        $script:InputHwnd = $addressEdit
        $effectiveInputHwnd = $addressEdit
      }
    }
  } elseif ($action -eq 'right') {
    [EabVdHost]::ActivateWindow($topHwnd)
    $script:InputWindow = $topHwnd
    $script:InputHwnd = $hwnd
    [void][EabVdHost]::PostMouse($msgTarget, [EabVdHost]::WM_RBUTTONDOWN, $msgX, $msgY, 2)
    [void][EabVdHost]::PostMouse($msgTarget, [EabVdHost]::WM_RBUTTONUP, $msgX, $msgY, 0)
  } elseif ($action -eq 'wheel') {
    $wheelAxis = ([string]$req.axis).Trim().ToLowerInvariant()
    if ($wheelAxis -eq 'horizontal') {
      # ListBox 不吃 WM_HSCROLL，但 WM_MOUSEHWHEEL 能真正移动正文；List/Edit 也走同一条兜底。
      [void][EabVdHost]::PostHWheel($hwnd, [int]$point.screenX, [int]$point.screenY, [int]$req.delta)
    } else {
      [void][EabVdHost]::PostWheel($hwnd, [int]$point.screenX, [int]$point.screenY, [int]$req.delta)
    }
  } else {
    return @{ id = $req.id; ok = $false; error = "未知的指针动作：$action" }
  }
  return @{
    id = $req.id
    ok = $true
    action = $action
    xRatio = [double]$req.xRatio
    yRatio = [double]$req.yRatio
    desktopWidth = [int]$point.desktopWidth
    desktopHeight = [int]$point.desktopHeight
    windowId = [int64]$target.windowId
    inputWindowId = [int64]$effectiveInputHwnd
    inputWindowClass = [EabVdHost]::ClassOf($effectiveInputHwnd)
    inputWindowTitle = [EabVdHost]::TitleOf($effectiveInputHwnd)
    title = [string]$target.title
    screenX = [int]$point.screenX
    screenY = [int]$point.screenY
    clientX = $clientX
    clientY = $clientY
    area = [string]$point.area
    detail = [int]$req.detail
    openedItem = if ($iconResult -and $iconResult.opened) { [string]$iconResult.name } else { '' }
    desktopItem = if ($iconResult) { [string]$iconResult.name } else { '' }
    desktopIconIndex = if ($iconResult) { [int]$iconResult.index } else { -1 }
    desktopIconOriginX = if ($iconResult) { [int]$iconResult.originX } else { 0 }
    desktopIconOriginY = if ($iconResult) { [int]$iconResult.originY } else { 0 }
    desktopIconLocalX = if ($iconResult) { [int]$iconResult.localX } else { 0 }
    desktopIconLocalY = if ($iconResult) { [int]$iconResult.localY } else { 0 }
    desktopIconHitSource = if ($iconResult) { [string]$iconResult.hitSource } else { '' }
    desktopIconRect = if ($iconResult) { [string]$iconResult.rect } else { '' }
    desktopIconListWindowId = if ($iconResult) { [int64]$iconResult.listWindowId } else { 0 }
    desktopIconError = if ($iconResult) { [string]$iconResult.error } else { '' }
  }
}

function Get-VirtualKey([string]$key) {
  switch ($key) {
    'Enter' { return 13 }
    'Backspace' { return 8 }
    'Tab' { return 9 }
    'Escape' { return 27 }
    'Space' { return 32 }
    'Delete' { return 46 }
    'Insert' { return 45 }
    'ArrowLeft' { return 37 }
    'ArrowUp' { return 38 }
    'ArrowRight' { return 39 }
    'ArrowDown' { return 40 }
    'Home' { return 36 }
    'End' { return 35 }
    'PageUp' { return 33 }
    'PageDown' { return 34 }
  }
  if ($key -match '^F([1-9]|1[0-2])$') { return 111 + [int]$Matches[1] }
  if ($key.Length -eq 1) { return [int][char]::ToUpperInvariant($key[0]) }
  if ($key.Length -ge 1) { return [int][char]::ToUpperInvariant($key[0]) }
  return 0
}

function Invoke-Key($req) {
  $target = Get-KeyboardTarget
  if (-not $target) { return @{ id = $req.id; ok = $false; error = '虚拟桌面里没有可输入的窗口' } }
  $hwnd = if ($script:InputHwnd -ne [IntPtr]::Zero) { $script:InputHwnd } else { [IntPtr][int64]$target.windowId }
  if (-not (Test-WindowAlive $hwnd)) {
    $script:InputWindow = [IntPtr]::Zero
    $script:InputHwnd = [IntPtr]::Zero
    return @{ id = $req.id; ok = $false; error = '目标窗口已关闭，请重新选择要操作的窗口' }
  }
  $text = [string]$req.text
  if ($text) {
    foreach ($ch in $text.ToCharArray()) {
      [void][EabVdHost]::PostChar($hwnd, [int][char]$ch)
    }
    return @{ id = $req.id; ok = $true; kind = 'text'; windowId = [int64]$target.windowId; title = [string]$target.title; chars = $text.Length; inputWindowId = [int64]$hwnd.ToInt64(); inputWindowClass = [EabVdHost]::ClassOf($hwnd) }
  }
  $key = [string]$req.key
  if (-not $key) { return @{ id = $req.id; ok = $false; error = '键盘动作缺少 key 或 text' } }
  $vk = Get-VirtualKey $key
  if ($vk -le 0) { return @{ id = $req.id; ok = $false; error = "不认识的按键：$key" } }
  $mods = @($req.modifiers | ForEach-Object { [string]$_ })
  if ($key -eq 'A' -and ($mods -contains 'ctrl') -and [EabVdHost]::ClassOf($hwnd) -eq 'Edit') {
    # 地址栏的 ComboBox 不认跨线程 Ctrl+A 组合键；直接 EM_SETSEL 全选，
    # 后续逐字 WM_CHAR 才能替换掉原地址。
    [void][EabVdHost]::SelectAllText($hwnd)
    return @{ id = $req.id; ok = $true; kind = 'key'; key = $key; windowId = [int64]$target.windowId; title = [string]$target.title }
  }
  $downKeys = @()
  if ($mods -contains 'ctrl') { $downKeys += 17 }
  if ($mods -contains 'alt') { $downKeys += 18 }
  if ($mods -contains 'shift') { $downKeys += 16 }
  if ($mods -contains 'meta') { $downKeys += 91 }
  foreach ($modVk in $downKeys) { [void][EabVdHost]::PostKey($hwnd, [EabVdHost]::WM_KEYDOWN, $modVk, $true) }
  [void][EabVdHost]::PostKey($hwnd, [EabVdHost]::WM_KEYDOWN, $vk, $true)
  if ($downKeys.Count -eq 0 -and ($key -eq 'Enter' -or $key -eq 'Backspace' -or $key -eq 'Tab' -or $key -eq 'Space')) {
    $charCode = switch ($key) { 'Enter' { 13 } 'Backspace' { 8 } 'Tab' { 9 } 'Space' { 32 } default { 0 } }
    if ($charCode -gt 0) { [void][EabVdHost]::PostChar($hwnd, $charCode) }
  }
  [void][EabVdHost]::PostKey($hwnd, [EabVdHost]::WM_KEYUP, $vk, $false)
  foreach ($modVk in ($downKeys | Sort-Object -Descending)) { [void][EabVdHost]::PostKey($hwnd, [EabVdHost]::WM_KEYUP, $modVk, $false) }
  return @{ id = $req.id; ok = $true; kind = 'key'; key = $key; windowId = [int64]$target.windowId; title = [string]$target.title; inputWindowId = [int64]$hwnd.ToInt64(); inputWindowClass = [EabVdHost]::ClassOf($hwnd) }
}

function Invoke-Close($req) {
  $desk = $script:Desk
  $killed = @()
  $windows = @()
  if ($desk -ne [IntPtr]::Zero) { $windows = @(Get-Windows) }
  foreach ($item in $windows) {
    if ($item.pid -gt 0 -and $killed -notcontains $item.pid) { $killed += [int]$item.pid }
  }
  if ($script:Job -ne [IntPtr]::Zero) {
    [void][EabVdHost]::TerminateJobObject($script:Job, 1)
    [void][EabVdHost]::CloseHandle($script:Job)
    $script:Job = [IntPtr]::Zero
  }
  foreach ($pidValue in $killed) {
    try { Stop-Process -Id $pidValue -Force -ErrorAction SilentlyContinue } catch { }
  }
  Clear-TrackedPids
  if ($desk -ne [IntPtr]::Zero) {
    [void][EabVdHost]::CloseDesktop($desk)
    $script:Desk = [IntPtr]::Zero
  }
  $script:InputWindow = [IntPtr]::Zero
  $script:InputHwnd = [IntPtr]::Zero
  return @{
    id = $req.id
    ok = $true
    desktop = 'isolated'
    desktopName = $script:Name
    closed = $true
    killed = @($killed)
    hostPid = $PID
  }
}

function Invoke-Quit($req) {
  $null = Invoke-Close $req
  return @{ id = $req.id; ok = $true; closed = $true; desktopName = $script:Name }
}

try {
  $err = ''
  $desk = [EabVdHost]::EnsureDesktop($script:Name, [ref]$err)
  if ($desk -eq [IntPtr]::Zero) { $script:DeskError = "独立桌面「$($script:Name)」打不开：$err" }
  else {
    $script:Desk = $desk
    # 让宿主线程自己站到目标桌面：GetMenu / EnumChildWindows / UIA 才不会只看到默认桌面。
    try {
      if (-not [EabVdHost]::SetThreadDesktop($desk)) {
        [Console]::Error.WriteLine("SetThreadDesktop failed: " + [System.ComponentModel.Win32Exception]::new([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()).Message)
      }
    } catch {
      [Console]::Error.WriteLine("SetThreadDesktop exception: " + $_.Exception.Message)
    }
  }
  $job = [EabVdHost]::CreateKillJob([ref]$err)
  if ($job -eq [IntPtr]::Zero) { $script:JobError = $err }
  else { $script:Job = $job }

  while ($script:Running) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $req = $null
    try {
      $req = $line | ConvertFrom-Json
      $cmd = [string]$req.cmd
      if ($cmd -eq 'create') { $response = Invoke-Create $req }
      elseif ($cmd -eq 'launch') { $response = Invoke-Launch $req }
      elseif ($cmd -eq 'status') { $response = Invoke-Status $req }
      elseif ($cmd -eq 'probe') { $response = Invoke-Probe $req }
      elseif ($cmd -eq 'frame') { $response = Invoke-Frame $req }
      elseif ($cmd -eq 'input') {
        if ([string]$req.kind -eq 'key') { $response = Invoke-Key $req }
        else { $response = Invoke-Pointer $req }
      }
      elseif ($cmd -eq 'startApps') { $response = Invoke-StartApps $req }
      elseif ($cmd -eq 'iconMetrics') { $response = Invoke-IconMetrics $req }
      elseif ($cmd -eq 'openApp') { $response = Invoke-OpenApp $req }
      elseif ($cmd -eq 'appIcons') { $response = Invoke-AppIcons $req }
      elseif ($cmd -eq 'menuBar') { $response = Invoke-MenuBar $req }
      elseif ($cmd -eq 'menuCommand') { $response = Invoke-MenuCommand $req }
      elseif ($cmd -eq 'focusWindow') { $response = Invoke-FocusWindow $req }
      elseif ($cmd -eq 'stats') { $response = Invoke-Stats $req }
      elseif ($cmd -eq 'close') { $response = Invoke-Close $req; $script:Running = $false }
      elseif ($cmd -eq 'quit') { $response = Invoke-Quit $req; $script:Running = $false }
      else { $response = @{ id = $req.id; ok = $false; error = "未知的虚拟桌面命令：$cmd" } }
    } catch {
      $response = @{ id = $(if ($req) { $req.id } else { $null }); ok = $false; error = $_.Exception.Message }
    }
    Reply $response
  }
} finally {
  # 管道断开（EAB 退出/崩溃）时也走这里；Job 关闭会把隐藏桌面里的应用一并收掉。
  try {
    if ($script:Job -ne [IntPtr]::Zero) {
      [void][EabVdHost]::TerminateJobObject($script:Job, 1)
      [void][EabVdHost]::CloseHandle($script:Job)
      $script:Job = [IntPtr]::Zero
    }
  } catch { }
  try {
    foreach ($item in @([EabVdHost]::Windows($script:Desk))) {
      if ($item.Pid -gt 0) { [void][EabVdHost]::KillPid([int]$item.Pid) }
    }
  } catch { }
  # 单独一层：枚举窗口失败也不能把 PID 兜底一起跳过。
  try { Clear-TrackedPids } catch { }
  try {
    if ($script:Desk -ne [IntPtr]::Zero) {
      [void][EabVdHost]::CloseDesktop($script:Desk)
      $script:Desk = [IntPtr]::Zero
    }
  } catch { }
}

