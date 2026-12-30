// QuickAddHotkey — system-wide quick-add hotkey helper for the DSH Task Hub panel.
//
// What it does:
//   1. Registers a global hotkey (default Ctrl+Alt+N) via RegisterHotKey — works even
//      when the DSH window has no focus, because this helper is the one receiving it.
//   2. On the hotkey: finds the visible "DeepSeek Harness" window, restores it if
//      minimized, brings it to the foreground (hotkey input grants activation rights),
//      then sends F13 — the task-hub client plugin listens for F13 at document level
//      and opens the new-task drawer. No app binds F13 by default, so no conflicts.
//   3. If DSH is not running at all, launches it via the dsh://open protocol (cold
//      start: no F13 sent, the app needs seconds to boot).
//
// Tray icon menu: trigger once (test) / reload config / quit. Double-click = trigger.
// CLI: QuickAddHotkey.exe --test  → run the wake sequence once, log it, exit.
//
// Build (Windows built-in .NET Framework, no extra installs):
//   csc /nologo /t:winexe /out:QuickAddHotkey.exe ^
//       /r:System.Windows.Forms.dll /r:System.Drawing.dll QuickAddHotkey.cs
//
// Config: QuickAddHotkey.ini next to the exe (auto-created with defaults):
//   modifiers=CTRL ALT | key=N | processName=DeepSeek Harness | signalKey=F13
//   focusTimeoutMs=1500 | settleMs=180 | iconPath=D:\software\dsh\resources\tray.ico

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Net;

namespace QuickAddHotkey
{
    internal sealed class Config
    {
        public string Modifiers = "CTRL ALT";
        public string Key = "N";
        // Full path of the DSH desktop executable — windows are matched by the exe path
        // of their owning process (GetProcessesByName proved unreliable across runtimes).
        public string ExePath = @"D:\software\dsh\DeepSeek Harness.exe";
        public string TitleMatch = "DeepSeek Harness";
        public string ProcessName = "DeepSeek Harness";
        public string SignalKey = "F13";
        public int FocusTimeoutMs = 1500;
        public int SettleMs = 180;
        public int ColdStartWaitMs = 10000;
        public string IconPath = @"D:\software\dsh\resources\tray.ico";
        // Intent file the task-hub backend reads for /quickadd. Default: beside the
        // exe (inside the DSH workspace) — this process runs with a restricted token
        // that can write here but NOT to arbitrary paths like the NAS dataDir.
        public string IntentFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".quickadd-intent");

        public static string IniPath()
        {
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "QuickAddHotkey.ini");
        }

        public static Config Load()
        {
            var cfg = new Config();
            string path = IniPath();
            if (!File.Exists(path))
            {
                try
                {
                    // UTF-8 with BOM so Notepad/PowerShell read the ini correctly on zh-CN systems.
                    File.WriteAllLines(path, new string[] {
                        "; QuickAddHotkey config — edit and use the tray menu 'reload' (or restart the exe).",
                        "; modifiers: any of CTRL ALT SHIFT WIN, separated by spaces.",
                        "modifiers=" + cfg.Modifiers,
                        "key=" + cfg.Key,
                        "; Full path of the DSH desktop executable; windows are matched by exe path.",
                        "exePath=" + cfg.ExePath,
                        "; Window-title substring used as a secondary match.",
                        "titleMatch=" + cfg.TitleMatch,
                        "; Used only by the --diag dump.",
                        "processName=" + cfg.ProcessName,
                        "; Key sent to the focused DSH window after wake. F13 is unbound everywhere.",
                        "signalKey=" + cfg.SignalKey,
                        "focusTimeoutMs=" + cfg.FocusTimeoutMs,
                        "settleMs=" + cfg.SettleMs,
                        "coldStartWaitMs=" + cfg.ColdStartWaitMs,
                        "iconPath=" + cfg.IconPath,
                        "; Intent file the task-hub backend reads (dataDir/.quickadd-intent).",
                        "intentFile=" + cfg.IntentFile,
                    }, new System.Text.UTF8Encoding(true));
                }
                catch { }
                return cfg;
            }
            try
            {
                foreach (string raw in File.ReadAllLines(path))
                {
                    string line = raw.Trim();
                    if (line.Length == 0 || line.StartsWith(";") || line.StartsWith("#")) continue;
                    int eq = line.IndexOf('=');
                    if (eq <= 0) continue;
                    string k = line.Substring(0, eq).Trim().ToLowerInvariant();
                    string v = line.Substring(eq + 1).Trim();
                    if (v.Length == 0) continue;
                    switch (k)
                    {
                        case "modifiers": cfg.Modifiers = v; break;
                        case "key": cfg.Key = v; break;
                        case "exepath": cfg.ExePath = v; break;
                        case "titlematch": cfg.TitleMatch = v; break;
                        case "processname": cfg.ProcessName = v; break;
                        case "signalkey": cfg.SignalKey = v; break;
                        case "focustimeoutms": int t; if (int.TryParse(v, out t) && t > 0) cfg.FocusTimeoutMs = t; break;
                        case "settlems": int s; if (int.TryParse(v, out s) && s >= 0) cfg.SettleMs = s; break;
                        case "coldstartwaitms": int w; if (int.TryParse(v, out w) && w > 0) cfg.ColdStartWaitMs = w; break;
                        case "iconpath": cfg.IconPath = v; break;
                        case "intentfile": cfg.IntentFile = v; break;
                    }
                }
            }
            catch { }
            return cfg;
        }

        public uint ModFlags()
        {
            uint flags = 0;
            foreach (string token in Modifiers.Split(new char[] { ' ', ',', '+' }, StringSplitOptions.RemoveEmptyEntries))
            {
                switch (token.Trim().TrimEnd(',').ToLowerInvariant())
                {
                    case "ctrl":
                    case "control": flags |= 2; break; // MOD_CONTROL
                    case "alt": flags |= 1; break;      // MOD_ALT
                    case "shift": flags |= 4; break;    // MOD_SHIFT
                    case "win":
                    case "super": flags |= 8; break;    // MOD_WIN
                }
            }
            return flags;
        }

        public string HotkeyDisplay()
        {
            return (Modifiers + "+" + Key).ToUpperInvariant();
        }

        // "N" -> 0x4E, "1".."9","0" -> digits row, "F1".."F24" -> 0x70.., else 'N'.
        public static uint VkOf(string name)
        {
            if (string.IsNullOrEmpty(name)) return 0x4E;
            string v = name.Trim().ToUpperInvariant();
            if (v.Length == 1 && v[0] >= 'A' && v[0] <= 'Z') return (uint)(0x41 + (v[0] - 'A'));
            if (v.Length == 1 && v[0] >= '0' && v[0] <= '9') return (uint)(0x30 + (v[0] - '0'));
            if (v.Length >= 2 && v[0] == 'F')
            {
                int n;
                if (int.TryParse(v.Substring(1), out n) && n >= 1 && n <= 24) return (uint)(0x70 + (n - 1));
            }
            return 0x4E;
        }
    }

    internal static class Log
    {
        private static readonly object Gate = new object();
        public static void Write(string message)
        {
            try
            {
                lock (Gate)
                {
                    string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "QuickAddHotkey.log");
                    if (File.Exists(path))
                    {
                        var info = new FileInfo(path);
                        if (info.Length > 64 * 1024)
                        {
                            string text = File.ReadAllText(path);
                            int keep = Math.Min(text.Length, 16 * 1024);
                            File.WriteAllText(path, text.Substring(text.Length - keep));
                        }
                    }
                    // UTF-8 with BOM so Notepad/PowerShell read the log correctly on zh-CN systems.
                    File.AppendAllText(path, "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + "] " + message + "\r\n",
                        new System.Text.UTF8Encoding(true));
                }
            }
            catch { }
        }
    }

    internal static class Win32
    {
        public const int WM_HOTKEY = 0x0312;
        public const uint SW_RESTORE = 9;
        public const uint SW_MINIMIZE = 6;
        public const uint VK_MENU = 0x12;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
        [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, uint nCmdShow);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
        [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
        [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
        [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool QueryFullProcessImageName(IntPtr hProcess, uint dwFlags, StringBuilder exeName, ref uint size);

        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

        [DllImport("kernel32.dll")] public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32First(IntPtr snap, ref PROCESSENTRY32 entry);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32Next(IntPtr snap, ref PROCESSENTRY32 entry);
        [DllImport("iphlpapi.dll")] public static extern int GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, int reserved);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct PROCESSENTRY32
        {
            public uint size;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase; // LONG: 4 bytes — an 8-byte field here shifts szExeFile off by 8
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
        }

        /// All process ids whose executable file name equals exeName (toolhelp snapshot:
        /// complete and reliable, unlike .NET GetProcessesByName which missed processes here).
        public static HashSet<int> ProcessIdsByName(string exeName)
        {
            var pids = new HashSet<int>();
            foreach (var entry in SnapshotProcesses())
            {
                if (string.Equals(entry.Value, exeName, StringComparison.OrdinalIgnoreCase)) pids.Add(entry.Key);
            }
            return pids;
        }

        /// Full toolhelp snapshot as pid → exe name pairs.
        public static Dictionary<int, string> SnapshotProcesses()
        {
            var map = new Dictionary<int, string>();
            IntPtr snap = CreateToolhelp32Snapshot(0x2 /*TH32CS_SNAPPROCESS*/, 0);
            if (snap == IntPtr.Zero || snap == (IntPtr)(-1)) return map;
            try
            {
                var entry = new PROCESSENTRY32 { size = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
                if (Process32First(snap, ref entry))
                {
                    do
                    {
                        map[(int)entry.th32ProcessID] = entry.szExeFile;
                    } while (Process32Next(snap, ref entry));
                }
            }
            finally { CloseHandle(snap); }
            return map;
        }

        /// TCP ports in LISTEN state owned by the given pids (loopback listener discovery).
        public static List<int> ListeningPorts(HashSet<int> pids)
        {
            var ports = new List<int>();
            int size = 0;
            GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2 /*AF_INET*/, 1 /*TCP_TABLE_OWNER_PID_LISTENER*/, 0);
            if (size <= 0) return ports;
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                if (GetExtendedTcpTable(buffer, ref size, false, 2, 1, 0) != 0) return ports;
                // MIB_TCPTABLE_OWNER_PID: DWORD numEntries at 0; rows of
                // MIB_TCPROW_OWNER_PID { dwState, dwLocalAddr, dwLocalPort,
                // dwRemoteAddr, dwRemotePort, dwOwningPid } start at byte 4, 24 bytes each.
                int rows = Marshal.ReadInt32(buffer, 0);
                int offset = 4;
                for (int i = 0; i < rows; i++)
                {
                    int pid = Marshal.ReadInt32(buffer, offset + 20);
                    if (pids.Contains(pid))
                    {
                        int raw = Marshal.ReadInt32(buffer, offset + 8) & 0xFFFF;
                        int port = ((raw & 0xFF) << 8) | ((raw >> 8) & 0xFF); // network byte order
                        if (!ports.Contains(port)) ports.Add(port);
                    }
                    offset += 24;
                }
            }
            finally { Marshal.FreeHGlobal(buffer); }
            return ports;
        }

        // Full executable path of the process owning the given window ("" on failure).
        public static string ProcessPathOfWindow(IntPtr hwnd)
        {
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid == 0) return "";
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (int)pid);
            if (h == IntPtr.Zero) return "";
            try
            {
                var sb = new StringBuilder(1024);
                uint size = 1024;
                if (!QueryFullProcessImageName(h, 0, sb, ref size)) return "";
                return sb.ToString();
            }
            finally { CloseHandle(h); }
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT { public uint type; public KEYBDINPUT ki; public long padding; }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        // Send one key press (down + up) to whatever currently has keyboard focus.
        public static void SendKey(uint vk)
        {
            var down = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = (ushort)vk, dwFlags = 0 } };
            var up = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = (ushort)vk, dwFlags = 2 } };
            SendInput(2, new INPUT[] { down, up }, Marshal.SizeOf(typeof(INPUT)));
        }

        // Press and hold / release a modifier alone (used for the Alt-setforeground trick).
        public static void SendModifier(uint vk, bool down)
        {
            var input = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = (ushort)vk, dwFlags = down ? 0u : 2u } };
            SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
        }
    }

    internal static class Trigger
    {
        public static void Run(Config cfg, string source)
        {
            try
            {
                RunInternal(cfg, source);
            }
            catch (Exception ex)
            {
                Log.Write("trigger[" + source + "] FAILED: " + ex);
            }
        }

        private static void RunInternal(Config cfg, string source)
        {
            IntPtr hwnd = FindDshWindow(cfg);
            if (hwnd == IntPtr.Zero)
            {
                // No visible DSH window: either closed-to-tray, or not running.
                // dsh://open makes the existing instance show/focus its window, or cold-starts the app.
                Log.Write("trigger[" + source + "] no visible DSH window; launching dsh://open");
                try
                {
                    Process.Start(new ProcessStartInfo { FileName = "dsh://open", UseShellExecute = true });
                }
                catch (Exception ex)
                {
                    Log.Write("trigger[" + source + "] dsh://open failed: " + ex.Message);
                    return;
                }
                // Wait for a window to appear (cold start can take a while; bail out quietly).
                int waited = 0;
                while (waited < cfg.ColdStartWaitMs)
                {
                    Thread.Sleep(400); waited += 400;
                    hwnd = FindDshWindow(cfg);
                    if (hwnd != IntPtr.Zero) break;
                }
                if (hwnd == IntPtr.Zero)
                {
                    Log.Write("trigger[" + source + "] no DSH window appeared within " + cfg.ColdStartWaitMs + "ms (cold start?)");
                    return;
                }
            }

            var titleSb = new StringBuilder(256);
            Win32.GetWindowText(hwnd, titleSb, 256);
            Log.Write("trigger[" + source + "] target hwnd=0x" + hwnd.ToString("X") + " title=" + titleSb.ToString());

            if (Win32.IsIconic(hwnd))
            {
                Win32.ShowWindow(hwnd, Win32.SW_RESTORE);
                Thread.Sleep(120);
            }

            bool focused = FocusWindow(hwnd, cfg.FocusTimeoutMs);
            Log.Write("trigger[" + source + "] foreground=" + (focused ? "OK" : "FAILED"));

            // Primary channel: write the intent file the task-hub backend reads
            // (process/port discovery turned out unreliable from this sandboxed context).
            WriteIntent(cfg);

            if (!focused) return; // the intent file still opens the drawer in the panel

            Thread.Sleep(cfg.SettleMs);
            Win32.SendKey(Config.VkOf(cfg.SignalKey));
            Log.Write("trigger[" + source + "] signal key sent: " + cfg.SignalKey);
        }

        // Write a fresh epoch-ms timestamp into the intent file; the /quickadd route
        // reads it and the panel polls that route. Plain local file, no HTTP needed.
        private static void WriteIntent(Config cfg)
        {
            try
            {
                if (string.IsNullOrEmpty(cfg.IntentFile)) return;
                long ms = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
                File.WriteAllText(cfg.IntentFile, ms.ToString());
                Log.Write("quickadd: intent file written (" + ms + ") → " + cfg.IntentFile);
            }
            catch (Exception ex)
            {
                Log.Write("quickadd: intent file failed: " + ex.Message);
            }
        }

        // POST {"{}"} to /api/local/task-hub/quickadd on one of the DSH process's
        // loopback listeners. The route is guarded by the x-task-hub header.
        private static void PostQuickAddIntent(Config cfg)
        {
            try
            {
                string exeName = Path.GetFileName(cfg.ExePath ?? "");
                var pids = Win32.ProcessIdsByName(exeName);
                var ports = Win32.ListeningPorts(pids);
                Log.Write("quickadd: dsh pids=" + pids.Count + " listener ports=" + string.Join(",", ports));
                foreach (int port in ports)
                {
                    if (PostQuickAddOnce(port))
                    {
                        Log.Write("quickadd: intent posted via port " + port);
                        return;
                    }
                }
                Log.Write("quickadd: no port accepted the intent");
            }
            catch (Exception ex)
            {
                Log.Write("quickadd: error " + ex.Message);
            }
        }

        private static bool PostQuickAddOnce(int port)
        {
            try
            {
                var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/local/task-hub/quickadd");
                request.Method = "POST";
                request.Timeout = 2000;
                request.ReadWriteTimeout = 2000;
                request.Proxy = null;
                request.ContentType = "application/json";
                request.Headers.Add("x-task-hub", "1");
                byte[] bytes = Encoding.UTF8.GetBytes("{}");
                request.ContentLength = bytes.Length;
                using (var stream = request.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
                using (var response = request.GetResponse())
                using (var reader = new System.IO.StreamReader(response.GetResponseStream()))
                {
                    return reader.ReadToEnd().Contains("\"ok\":true");
                }
            }
            catch (Exception ex)
            {
                Log.Write("quickadd: port " + port + " failed: " + ex.Message);
                return false;
            }
        }

        // First visible, titled window in top-down Z order that belongs to the DSH exe
        // (matched by full exe path, falling back to the window title).
        private static IntPtr FindDshWindow(Config cfg)
        {
            IntPtr found = IntPtr.Zero;
            string wantPath = cfg.ExePath == null ? "" : cfg.ExePath.Trim();
            Win32.EnumWindows((h, l) =>
            {
                if (!Win32.IsWindowVisible(h)) return true;
                var sb = new StringBuilder(256);
                if (Win32.GetWindowText(h, sb, 256) == 0) return true;
                string title = sb.ToString();
                string path = Win32.ProcessPathOfWindow(h);
                bool match = false;
                if (wantPath.Length > 0 && string.Equals(path, wantPath, StringComparison.OrdinalIgnoreCase)) match = true;
                if (!match && cfg.TitleMatch != null && cfg.TitleMatch.Length > 0 && title.IndexOf(cfg.TitleMatch, StringComparison.OrdinalIgnoreCase) >= 0) match = true;
                if (!match) return true;
                found = h;
                return false;
            }, IntPtr.Zero);
            return found;
        }

        // Diagnostics: dump every visible titled window (pid / exe / title) and every
        // process whose name matches the configured process name, for troubleshooting.
        public static void Diag(Config cfg)
        {
            Log.Write("diag: --- visible titled windows (top-down Z order) ---");
            Win32.EnumWindows((h, l) =>
            {
                if (!Win32.IsWindowVisible(h)) return true;
                var sb = new StringBuilder(256);
                if (Win32.GetWindowText(h, sb, 256) == 0) return true;
                uint pid; Win32.GetWindowThreadProcessId(h, out pid);
                Log.Write("diag: window pid=" + pid + " exe=" + Win32.ProcessPathOfWindow(h) + " title=" + sb.ToString());
                return true;
            }, IntPtr.Zero);
            Log.Write("diag: --- processes named '" + cfg.ProcessName + "' ---");
            try
            {
                foreach (var p in Process.GetProcessesByName(cfg.ProcessName))
                {
                    Log.Write("diag: process pid=" + p.Id);
                }
            }
            catch (Exception ex) { Log.Write("diag: GetProcessesByName failed: " + ex.Message); }
            // Full self-check of the intent channel: toolhelp pid enumeration
            // (kept for the record), then the intent-file write the trigger uses.
            Log.Write("diag: --- intent channel self-check ---");
            try
            {
                string exeName = Path.GetFileName(cfg.ExePath ?? "");
                var pids = Win32.ProcessIdsByName(exeName);
                Log.Write("diag: toolhelp pids(" + exeName + ")=" + pids.Count + " [" + string.Join(",", pids) + "]");
                var snapshot = Win32.SnapshotProcesses();
                Log.Write("diag: toolhelp total processes=" + snapshot.Count);
                Log.Write("diag: self bitness=" + (IntPtr.Size == 8 ? "x64" : "x86")
                    + " arch=" + Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE")
                    + " user=" + Environment.GetEnvironmentVariable("USERNAME")
                    + " session=" + Environment.GetEnvironmentVariable("SESSIONNAME")
                    + " pid=" + Process.GetCurrentProcess().Id);
                WriteIntent(cfg);
                Log.Write("diag: intent file write " + (File.Exists(cfg.IntentFile) ? "OK" : "FAILED"));
            }
            catch (Exception ex) { Log.Write("diag: intent channel error: " + ex.Message); }
            Log.Write("diag: --- end ---");
        }

        private static bool IsForeground(IntPtr hwnd)
        {
            return Win32.GetForegroundWindow() == hwnd;
        }

        // Bring the window to the foreground with escalating fallbacks.
        private static bool FocusWindow(IntPtr hwnd, int timeoutMs)
        {
            if (IsForeground(hwnd)) return true;

            // Plain call — works when this process just received user input (hotkey, tray click).
            Win32.SetForegroundWindow(hwnd);
            if (Wait(hwnd, 250)) return true;

            // Attach to the current foreground thread and retry.
            IntPtr fg = Win32.GetForegroundWindow();
            uint fgPid; uint fgThread = Win32.GetWindowThreadProcessId(fg, out fgPid);
            uint myThread = Win32.GetCurrentThreadId();
            if (fgThread != 0 && fgThread != myThread)
            {
                Win32.AttachThreadInput(myThread, fgThread, true);
                Win32.SetForegroundWindow(hwnd);
                Win32.AttachThreadInput(myThread, fgThread, false);
                if (Wait(hwnd, 250)) return true;
            }

            // Alt-key trick: a synthetic Alt press makes Windows grant activation.
            Win32.SendModifier(Win32.VK_MENU, true);
            Win32.SetForegroundWindow(hwnd);
            Win32.SendModifier(Win32.VK_MENU, false);
            if (Wait(hwnd, 350)) return true;

            // Last resort: minimize + restore forces the window to the foreground (visible flicker).
            Win32.ShowWindow(hwnd, Win32.SW_MINIMIZE);
            Thread.Sleep(60);
            Win32.ShowWindow(hwnd, Win32.SW_RESTORE);
            return Wait(hwnd, Math.Max(timeoutMs, 500));
        }

        private static bool Wait(IntPtr hwnd, int timeoutMs)
        {
            int slept = 0;
            while (slept < timeoutMs)
            {
                if (IsForeground(hwnd)) return true;
                Thread.Sleep(40);
                slept += 40;
            }
            return IsForeground(hwnd);
        }
    }

    internal sealed class HotkeyForm : Form
    {
        private const int HOTKEY_ID = 1;
        private Config cfg;
        private NotifyIcon tray;
        private bool registered;

        public HotkeyForm()
        {
            // Hidden message window: the tray icon is the entire UI.
            ShowInTaskbar = false;
            WindowState = FormWindowState.Minimized;
            Visible = false;
            FormBorderStyle = FormBorderStyle.None;

            cfg = Config.Load();
            BuildTray();
            Register();
        }

        private void BuildTray()
        {
            Icon icon = null;
            try { if (File.Exists(cfg.IconPath)) icon = new Icon(cfg.IconPath); } catch { }
            if (icon == null) icon = SystemIcons.Application;

            var menu = new ContextMenu();
            var itemTrigger = new MenuItem("触发一次（测试）", delegate { RunTrigger("tray"); });
            var itemReload = new MenuItem("重载配置", delegate { ReloadConfig(); });
            var itemStatus = new MenuItem { Enabled = false };
            var itemQuit = new MenuItem("退出", delegate { Unregister(); tray.Visible = false; Application.Exit(); });
            menu.MenuItems.AddRange(new MenuItem[] { itemTrigger, itemReload, itemStatus, new MenuItem("-"), itemQuit });

            tray = new NotifyIcon
            {
                Icon = icon,
                Text = "任务中枢快捷添加",
                ContextMenu = menu,
                Visible = true,
            };
            tray.DoubleClick += delegate { RunTrigger("tray-dblclick"); };
            UpdateStatus(itemStatus);
            statusItem = itemStatus;
        }

        private MenuItem statusItem;

        private void UpdateStatus(MenuItem item)
        {
            item.Text = registered ? ("热键 " + cfg.HotkeyDisplay() + " 已注册") : ("热键注册失败：" + cfg.HotkeyDisplay());
        }

        private void Register()
        {
            registered = Win32.RegisterHotKey(Handle, HOTKEY_ID, cfg.ModFlags(), Config.VkOf(cfg.Key));
            Log.Write("startup: hotkey " + cfg.HotkeyDisplay() + " registered=" + registered);
            if (statusItem != null) UpdateStatus(statusItem);
        }

        private void Unregister()
        {
            if (registered) Win32.UnregisterHotKey(Handle, HOTKEY_ID);
            registered = false;
        }

        private void ReloadConfig()
        {
            Unregister();
            cfg = Config.Load();
            Register();
            tray.Text = "任务中枢快捷添加";
            Log.Write("config reloaded: " + cfg.HotkeyDisplay());
        }

        private static int lastTriggerTick;

        private void RunTrigger(string source)
        {
            // Debounce: holding the hotkey auto-repeats WM_HOTKEY; one wake per press.
            int now = Environment.TickCount;
            int last = Interlocked.CompareExchange(ref lastTriggerTick, 0, 0);
            if (last != 0 && now > last && now - last < 600) return;
            Interlocked.Exchange(ref lastTriggerTick, now);
            // Run on a worker thread so the UI thread keeps pumping messages.
            ThreadPool.QueueUserWorkItem(delegate { Trigger.Run(cfg, source); });
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == Win32.WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID)
            {
                RunTrigger("hotkey");
                return;
            }
            base.WndProc(ref m);
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            Unregister();
            base.OnHandleDestroyed(e);
        }
    }

    internal static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            if (args != null && args.Contains("--diag"))
            {
                Trigger.Diag(Config.Load());
                return 0;
            }
            if (args != null && args.Contains("--test"))
            {
                Trigger.Run(Config.Load(), "--test");
                return 0;
            }

            bool created;
            var mutex = new Mutex(true, "QuickAddHotkey_DSH_SingleInstance", out created);
            if (!created) return 0; // already running

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try
            {
                Application.Run(new HotkeyForm());
            }
            catch (Exception ex)
            {
                Log.Write("fatal: " + ex);
                throw;
            }
            finally
            {
                GC.KeepAlive(mutex);
            }
            return 0;
        }
    }
}
