// ChessReview.cs - native Windows shell (WinForms + WebView2) for the local Stockfish chess review app.
// Compiled with the .NET Framework 4.8 csc.exe (C# 5) - see tools\build-app.ps1.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Разбор партии — Stockfish")]
[assembly: AssemblyDescription("Локальный анализатор шахматных партий на Stockfish")]
[assembly: AssemblyProduct("Chess Review")]
[assembly: AssemblyCompany("Chess Review")]
[assembly: AssemblyCopyright("Stockfish — GPLv3")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace ChessReviewApp
{
    internal static class Theme
    {
        public static readonly Color Bg = Color.FromArgb(22, 21, 18);
        public static readonly Color Panel = Color.FromArgb(38, 36, 33);
        public static readonly Color Panel2 = Color.FromArgb(47, 44, 41);
        public static readonly Color Text = Color.FromArgb(233, 231, 226);
        public static readonly Color Muted = Color.FromArgb(162, 159, 153);
        public static readonly Color Dim = Color.FromArgb(124, 121, 116);
        public static readonly Color Accent = Color.FromArgb(129, 182, 76);
        public static readonly Color AccentHover = Color.FromArgb(149, 204, 90);
        public static readonly Color Border = Color.FromArgb(59, 56, 52);
        public static readonly Color Error = Color.FromArgb(255, 138, 118);
    }

    internal static class AppPaths
    {
        public static string DataDir
        {
            get
            {
                return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ChessReview");
            }
        }

        public static string WindowStateFile
        {
            get { return Path.Combine(DataDir, "window.txt"); }
        }

        public static string LogFile
        {
            get { return Path.Combine(DataDir, "app.log"); }
        }

        public static string WebViewDataDir
        {
            get { return Path.Combine(DataDir, "WebView2"); }
        }
    }

    internal static class AppLog
    {
        private static readonly object Sync = new object();

        public static void Write(string message)
        {
            try
            {
                lock (Sync)
                {
                    Directory.CreateDirectory(AppPaths.DataDir);
                    string path = AppPaths.LogFile;
                    FileInfo fi = new FileInfo(path);
                    if (fi.Exists && fi.Length > 512 * 1024)
                    {
                        try { fi.Delete(); } catch { }
                    }
                    string line = "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + message + Environment.NewLine;
                    File.AppendAllText(path, line, new UTF8Encoding(false));
                }
            }
            catch { }
        }
    }

    // Large application icon (for the splash screen) and the window icon, read from the embedded favicon.ico.
    internal static class AppAssets
    {
        public static readonly Bitmap Logo;
        public static readonly Icon AppIcon;
        private static MemoryStream _iconStream;
        private static MemoryStream _logoStream;

        static AppAssets()
        {
            try
            {
                using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("ChessReview.favicon.ico"))
                {
                    if (s != null)
                    {
                        byte[] bytes = ReadAll(s);
                        _iconStream = new MemoryStream(bytes);
                        AppIcon = new Icon(_iconStream);
                        _logoStream = new MemoryStream(bytes);
                        using (Icon big = new Icon(_logoStream, new Size(128, 128)))
                        {
                            Logo = big.ToBitmap();
                        }
                    }
                }
            }
            catch { }
        }

        private static byte[] ReadAll(Stream s)
        {
            using (MemoryStream ms = new MemoryStream())
            {
                s.CopyTo(ms);
                return ms.ToArray();
            }
        }
    }

    internal static class DrawUtil
    {
        public static int Px(float v, float scale)
        {
            return (int)Math.Round(v * scale);
        }

        public static GraphicsPath RoundRect(RectangleF r, float radius)
        {
            GraphicsPath p = new GraphicsPath();
            if (radius <= 0.01f)
            {
                p.AddRectangle(r);
                return p;
            }
            float d = radius * 2f;
            if (d > r.Width) d = r.Width;
            if (d > r.Height) d = r.Height;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }
    }

    // Dark startup / error screen with the app icon, an indeterminate progress line and a retry button.
    internal sealed class SplashPanel : Panel
    {
        private readonly Bitmap _logo;
        private readonly System.Windows.Forms.Timer _timer;
        private int _phase;
        private string _status = "Запуск…";
        private string _details = "";
        private bool _error;
        private Rectangle _retryRect = Rectangle.Empty;
        private bool _hoverRetry;

        public event EventHandler RetryClicked;

        public SplashPanel(Bitmap logo)
        {
            _logo = logo;
            BackColor = Theme.Bg;
            DoubleBuffered = true;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            _timer = new System.Windows.Forms.Timer();
            _timer.Interval = 33;
            _timer.Tick += delegate
            {
                _phase += 4;
                if (_phase >= 240) _phase = 0;
                Invalidate();
            };
            _timer.Start();
            MouseMove += OnMouseMoveHandler;
            MouseLeave += OnMouseLeaveHandler;
            MouseDown += OnMouseDownHandler;
        }

        public void SetBusy(string status)
        {
            _error = false;
            _details = "";
            _status = status ?? "";
            _hoverRetry = false;
            _retryRect = Rectangle.Empty;
            Cursor = Cursors.Default;
            if (!_timer.Enabled) _timer.Start();
            Invalidate();
        }

        public void Fail(string status, string details)
        {
            _error = true;
            _status = status ?? "";
            _details = details ?? "";
            _hoverRetry = false;
            _retryRect = Rectangle.Empty;
            Cursor = Cursors.Default;
            _timer.Stop();
            Invalidate();
        }

        public void StopAnimation()
        {
            try { _timer.Stop(); } catch { }
        }

        private void OnMouseMoveHandler(object sender, MouseEventArgs e)
        {
            bool hit = _error && _retryRect.Contains(e.Location);
            if (hit != _hoverRetry)
            {
                _hoverRetry = hit;
                Cursor = hit ? Cursors.Hand : Cursors.Default;
                Invalidate();
            }
        }

        private void OnMouseLeaveHandler(object sender, EventArgs e)
        {
            if (_hoverRetry)
            {
                _hoverRetry = false;
                Cursor = Cursors.Default;
                Invalidate();
            }
        }

        private void OnMouseDownHandler(object sender, MouseEventArgs e)
        {
            if (_error && e.Button == MouseButtons.Left && _retryRect.Contains(e.Location))
            {
                EventHandler h = RetryClicked;
                if (h != null) h(this, EventArgs.Empty);
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { _timer.Stop(); _timer.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;

            float s = g.DpiX / 96f;
            int W = ClientSize.Width;
            int H = ClientSize.Height;
            using (SolidBrush bg = new SolidBrush(Theme.Bg)) g.FillRectangle(bg, ClientRectangle);

            using (Font fTitle = new Font("Segoe UI", 27f, FontStyle.Bold, GraphicsUnit.Point))
            using (Font fSub = new Font("Segoe UI", 11f, FontStyle.Regular, GraphicsUnit.Point))
            using (Font fStatus = new Font("Segoe UI", 10.5f, FontStyle.Regular, GraphicsUnit.Point))
            using (Font fDetails = new Font("Segoe UI", 9.75f, FontStyle.Regular, GraphicsUnit.Point))
            using (Font fBtn = new Font("Segoe UI", 10f, FontStyle.Bold, GraphicsUnit.Point))
            {
                string title = "Разбор партии";
                string sub = "Локальный анализатор шахматных партий на Stockfish";
                int logo = DrawUtil.Px(104, s);
                int gapLogo = DrawUtil.Px(22, s);
                int gapSmall = DrawUtil.Px(4, s);
                int gapBlock = DrawUtil.Px(32, s);
                int gapBar = DrawUtil.Px(16, s);
                int gapDetails = DrawUtil.Px(18, s);
                int gapBtn = DrawUtil.Px(22, s);

                SizeF titleSz = g.MeasureString(title, fTitle);
                SizeF subSz = g.MeasureString(sub, fSub);
                SizeF statusSz = g.MeasureString(_status, fStatus);
                int maxTextW = Math.Max(DrawUtil.Px(220, s), Math.Min(DrawUtil.Px(620, s), W - DrawUtil.Px(56, s)));
                SizeF detailsSz = SizeF.Empty;
                if (_error && _details.Length > 0)
                {
                    detailsSz = g.MeasureString(_details, fDetails, maxTextW);
                }
                int barW = Math.Min(DrawUtil.Px(260, s), Math.Max(DrawUtil.Px(140, s), W - DrawUtil.Px(64, s)));
                int barH = DrawUtil.Px(4, s);
                int btnW = DrawUtil.Px(168, s);
                int btnH = DrawUtil.Px(40, s);

                float total = logo + gapLogo + titleSz.Height + gapSmall + subSz.Height + gapBlock + statusSz.Height;
                if (!_error)
                {
                    total += gapBar + barH;
                }
                else
                {
                    if (detailsSz.Height > 0) total += gapDetails + detailsSz.Height;
                    total += gapBtn + btnH;
                }

                float y = (H - total) / 2f;
                if (y < DrawUtil.Px(16, s)) y = DrawUtil.Px(16, s);

                Rectangle logoRect = new Rectangle((W - logo) / 2, (int)Math.Round(y), logo, logo);
                if (_logo != null)
                {
                    g.DrawImage(_logo, logoRect);
                }
                else
                {
                    using (GraphicsPath gp = DrawUtil.RoundRect(new RectangleF(logoRect.X, logoRect.Y, logo, logo), DrawUtil.Px(22, s)))
                    using (SolidBrush br = new SolidBrush(Theme.Accent))
                    {
                        g.FillPath(br, gp);
                    }
                    using (Font fk = new Font("Segoe UI Symbol", 44f, FontStyle.Regular, GraphicsUnit.Point))
                    using (StringFormat sf = new StringFormat())
                    using (SolidBrush wb = new SolidBrush(Color.White))
                    {
                        sf.Alignment = StringAlignment.Center;
                        sf.LineAlignment = StringAlignment.Center;
                        g.DrawString("♞", fk, wb, new RectangleF(logoRect.X, logoRect.Y, logo, logo), sf);
                    }
                }
                y += logo + gapLogo;

                using (SolidBrush tb = new SolidBrush(Theme.Text))
                {
                    g.DrawString(title, fTitle, tb, (W - titleSz.Width) / 2f, y);
                }
                y += titleSz.Height + gapSmall;

                using (SolidBrush mb = new SolidBrush(Theme.Muted))
                {
                    g.DrawString(sub, fSub, mb, (W - subSz.Width) / 2f, y);
                }
                y += subSz.Height + gapBlock;

                Color statusColor = _error ? Theme.Error : Color.FromArgb(214, 211, 205);
                using (SolidBrush sb = new SolidBrush(statusColor))
                {
                    g.DrawString(_status, fStatus, sb, (W - statusSz.Width) / 2f, y);
                }
                y += statusSz.Height;

                if (!_error)
                {
                    y += gapBar;
                    RectangleF track = new RectangleF((W - barW) / 2f, y, barW, barH);
                    using (GraphicsPath tp = DrawUtil.RoundRect(track, barH / 2f))
                    {
                        using (SolidBrush trb = new SolidBrush(Theme.Panel2)) g.FillPath(trb, tp);
                        int indW = Math.Max(DrawUtil.Px(56, s), barW / 4);
                        float t = (_phase % 240) / 240f;
                        float k = t < 0.5f ? t * 2f : (1f - t) * 2f;
                        k = k * k * (3f - 2f * k);
                        RectangleF ind = new RectangleF(track.X + (barW - indW) * k, track.Y, indW, barH);
                        GraphicsState state = g.Save();
                        g.SetClip(tp);
                        using (SolidBrush ib = new SolidBrush(Theme.Accent)) g.FillRectangle(ib, ind);
                        g.Restore(state);
                    }
                }
                else
                {
                    _retryRect = Rectangle.Empty;
                    if (detailsSz.Height > 0)
                    {
                        y += gapDetails;
                        using (StringFormat sf = new StringFormat())
                        using (SolidBrush db = new SolidBrush(Theme.Muted))
                        {
                            sf.Alignment = StringAlignment.Center;
                            sf.LineAlignment = StringAlignment.Near;
                            g.DrawString(_details, fDetails, db, new RectangleF((W - maxTextW) / 2f, y, maxTextW, detailsSz.Height + 4), sf);
                        }
                        y += detailsSz.Height;
                    }
                    y += gapBtn;
                    RectangleF br = new RectangleF((W - btnW) / 2f, y, btnW, btnH);
                    _retryRect = Rectangle.Round(br);
                    using (GraphicsPath bp = DrawUtil.RoundRect(br, DrawUtil.Px(8, s)))
                    using (SolidBrush bb = new SolidBrush(_hoverRetry ? Theme.AccentHover : Theme.Accent))
                    {
                        g.FillPath(bb, bp);
                    }
                    using (StringFormat sf = new StringFormat())
                    using (SolidBrush fb = new SolidBrush(Color.White))
                    {
                        sf.Alignment = StringAlignment.Center;
                        sf.LineAlignment = StringAlignment.Center;
                        g.DrawString("Повторить", fBtn, fb, br, sf);
                    }
                }
            }
        }
    }

    internal sealed class ServerSession
    {
        public int Port;
        public int Pid;
        public bool StartedByUs;
        public Process Process;
        public string EngineName;
    }

    internal sealed class StatusInfo
    {
        public string EngineName;
        public bool EngineFound;
    }

    // Talks to the local PowerShell server: finds a running one or starts it hidden, and stops it on exit.
    internal static class LocalServer
    {
        public static ServerSession EnsureRunning(string root, Action<Process, int> onSpawned)
        {
            List<int> candidates = CandidatePorts(root);
            foreach (int port in candidates)
            {
                StatusInfo st = TryGetStatus(port, 500);
                if (st != null)
                {
                    ServerSession existing = new ServerSession();
                    existing.Port = port;
                    existing.EngineName = st.EngineName;
                    existing.StartedByUs = false;
                    existing.Pid = ReadRuntimePid(root, port);
                    if (existing.Pid > 0)
                    {
                        try { existing.Process = Process.GetProcessById(existing.Pid); } catch { existing.Process = null; }
                    }
                    return existing;
                }
            }

            string script = Path.Combine(root, "server.ps1");
            if (!File.Exists(script))
            {
                throw new InvalidOperationException("Не найден файл server.ps1 рядом с приложением (" + root + "). Запустите ChessReview.exe из папки программы.");
            }
            if (!File.Exists(Path.Combine(root, "web", "index.html")))
            {
                throw new InvalidOperationException("Не найдена папка web рядом с приложением. Запустите ChessReview.exe из папки программы.");
            }

            string ps = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), @"WindowsPowerShell\v1.0\powershell.exe");
            if (!File.Exists(ps)) ps = "powershell.exe";

            int basePort = ReadConfigPort(root);
            int chosen = -1;
            for (int i = 0; i < 25; i++)
            {
                int cand = basePort + i;
                if (IsPortFree(cand))
                {
                    chosen = cand;
                    break;
                }
            }
            if (chosen < 0)
            {
                throw new InvalidOperationException("Не удалось найти свободный локальный порт (начиная с " + basePort + ").");
            }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = ps;
            psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + script + "\" -Port " + chosen;
            psi.WorkingDirectory = root;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;

            Process proc = Process.Start(psi);
            if (proc == null)
            {
                throw new InvalidOperationException("Не удалось запустить локальный сервер.");
            }
            if (onSpawned != null) onSpawned(proc, chosen);

            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < 30000)
            {
                if (proc.HasExited)
                {
                    StatusInfo st = TryGetStatus(chosen, 400);
                    if (st != null)
                    {
                        ServerSession s = new ServerSession();
                        s.Port = chosen;
                        s.EngineName = st.EngineName;
                        s.StartedByUs = true;
                        return s;
                    }
                    throw new InvalidOperationException("Локальный сервер завершился при запуске (код " + proc.ExitCode + "). Подробности в папке logs.");
                }
                StatusInfo info = TryGetStatus(chosen, 400);
                if (info != null)
                {
                    ServerSession s = new ServerSession();
                    s.Port = chosen;
                    s.Pid = proc.Id;
                    s.StartedByUs = true;
                    s.Process = proc;
                    s.EngineName = info.EngineName;
                    return s;
                }
                Thread.Sleep(140);
            }

            try { if (!proc.HasExited) proc.Kill(); } catch { }
            throw new InvalidOperationException("Локальный сервер не ответил за 30 секунд. Подробности в папке logs.");
        }

        public static void Shutdown(ServerSession session)
        {
            if (session == null) return;
            try
            {
                HttpRequest("POST", "http://127.0.0.1:" + session.Port + "/api/shutdown", "{}", "application/json", 1800);
            }
            catch { }

            if (session.Process != null)
            {
                try
                {
                    Process p = session.Process;
                    if (!p.HasExited) p.WaitForExit(4500);
                    if (!p.HasExited && IsServerProcess(p, session.StartedByUs))
                    {
                        p.Kill();
                    }
                }
                catch { }
            }
            else
            {
                Stopwatch sw = Stopwatch.StartNew();
                while (sw.ElapsedMilliseconds < 2500)
                {
                    if (TryGetStatus(session.Port, 200) == null) break;
                    Thread.Sleep(80);
                }
            }
        }

        private static bool IsServerProcess(Process p, bool startedByUs)
        {
            if (startedByUs) return true;
            try
            {
                string name = p.ProcessName.ToLowerInvariant();
                return name.IndexOf("powershell") >= 0 || name.IndexOf("pwsh") >= 0;
            }
            catch { return false; }
        }

        private static List<int> CandidatePorts(string root)
        {
            List<int> list = new List<int>();
            string rt = Path.Combine(root, "runtime.json");
            string cfg = Path.Combine(root, "config.json");
            int p;
            if (TryReadJsonInt(rt, "port", out p) && p >= 1 && p <= 65535 && !list.Contains(p)) list.Add(p);
            if (TryReadJsonInt(cfg, "port", out p) && p >= 1 && p <= 65535 && !list.Contains(p)) list.Add(p);
            if (list.Count == 0) list.Add(8765);
            return list;
        }

        private static int ReadConfigPort(string root)
        {
            int p;
            if (TryReadJsonInt(Path.Combine(root, "config.json"), "port", out p) && p >= 1 && p <= 65535) return p;
            return 8765;
        }

        private static int ReadRuntimePid(string root, int port)
        {
            string rt = Path.Combine(root, "runtime.json");
            int rp;
            if (!TryReadJsonInt(rt, "port", out rp) || rp != port) return 0;
            int pid;
            if (TryReadJsonInt(rt, "pid", out pid) && pid > 0) return pid;
            return 0;
        }

        private static bool TryReadJsonInt(string path, string key, out int value)
        {
            value = 0;
            try
            {
                if (!File.Exists(path)) return false;
                string text = File.ReadAllText(path, Encoding.UTF8);
                Match m = Regex.Match(text, "\"" + key + "\"\\s*:\\s*(\\d+)");
                if (!m.Success) return false;
                return int.TryParse(m.Groups[1].Value, out value);
            }
            catch { return false; }
        }

        private static bool IsPortFree(int port)
        {
            TcpListener listener = null;
            try
            {
                listener = new TcpListener(IPAddress.Loopback, port);
                listener.ExclusiveAddressUse = true;
                listener.Start();
                return true;
            }
            catch { return false; }
            finally
            {
                try { if (listener != null) listener.Stop(); } catch { }
            }
        }

        public static StatusInfo TryGetStatus(int port, int timeoutMs)
        {
            try
            {
                string body = HttpRequest("GET", "http://127.0.0.1:" + port + "/api/status", null, null, timeoutMs);
                if (body == null) return null;
                if (!Regex.IsMatch(body, "\"app\"\\s*:\\s*\"chess-review\"")) return null;
                StatusInfo st = new StatusInfo();
                st.EngineName = "Stockfish";
                st.EngineFound = !Regex.IsMatch(body, "\"engineFound\"\\s*:\\s*false");
                Match m = Regex.Match(body, "\"engine\"\\s*:\\s*\\{[^}]*\"name\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
                if (m.Success)
                {
                    string name = m.Groups[1].Value;
                    name = name.Replace("\\\"", "\"").Replace("\\\\", "\\").Replace("\\/", "/");
                    if (name.Length > 0) st.EngineName = name;
                }
                return st;
            }
            catch { return null; }
        }

        private static string HttpRequest(string method, string url, string body, string contentType, int timeoutMs)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = method;
            req.Proxy = null;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.KeepAlive = false;
            req.AllowAutoRedirect = false;
            req.Accept = "application/json";
            if (method == "POST")
            {
                req.Headers["X-Chess-Review"] = "1";
                if (contentType != null) req.ContentType = contentType;
                byte[] data = Encoding.UTF8.GetBytes(body ?? "");
                req.ContentLength = data.Length;
                using (Stream rs = req.GetRequestStream())
                {
                    rs.Write(data, 0, data.Length);
                }
            }
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (Stream s = resp.GetResponseStream())
            using (StreamReader sr = new StreamReader(s, Encoding.UTF8))
            {
                return sr.ReadToEnd();
            }
        }
    }

    internal static class NativeMethods
    {
        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);
    }

    internal sealed class MainForm : Form
    {
        private readonly bool _dev;
        private readonly int _debugPort;
        private SplashPanel _splash;
        private WebView2 _web;
        private bool _starting;
        private bool _loaded;
        private bool _closing;
        private string _root;
        private string _url;
        private int _port;
        private ServerSession _session;
        private volatile Process _spawnProc;
        private volatile int _spawnPort;

        public MainForm(bool dev, int debugPort)
        {
            _dev = dev;
            _debugPort = debugPort;
            Text = "Разбор партии — Stockfish";
            AutoScaleMode = AutoScaleMode.None;
            BackColor = Theme.Bg;
            MinimumSize = new Size(900, 620);
            if (AppAssets.AppIcon != null) Icon = AppAssets.AppIcon;
            LoadWindowBounds();
            _splash = new SplashPanel(AppAssets.Logo);
            _splash.Dock = DockStyle.Fill;
            _splash.RetryClicked += OnRetryClicked;
            Controls.Add(_splash);
        }

        private void LoadWindowBounds()
        {
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            int w = Math.Min(1520, (int)(wa.Width * 0.94));
            int h = Math.Min(980, (int)(wa.Height * 0.94));
            if (w < MinimumSize.Width && wa.Width >= MinimumSize.Width) w = MinimumSize.Width;
            if (h < MinimumSize.Height && wa.Height >= MinimumSize.Height) h = MinimumSize.Height;
            Rectangle def = new Rectangle(wa.Left + Math.Max(0, (wa.Width - w) / 2), wa.Top + Math.Max(0, (wa.Height - h) / 2), w, h);
            Rectangle bounds = def;
            bool maximized = false;
            try
            {
                if (File.Exists(AppPaths.WindowStateFile))
                {
                    string[] p = File.ReadAllText(AppPaths.WindowStateFile, Encoding.UTF8).Trim().Split(',');
                    if (p.Length >= 5)
                    {
                        int l, t, ww, hh;
                        if (int.TryParse(p[0], out l) && int.TryParse(p[1], out t) && int.TryParse(p[2], out ww) && int.TryParse(p[3], out hh))
                        {
                            if (ww >= MinimumSize.Width && hh >= MinimumSize.Height)
                            {
                                Rectangle cand = new Rectangle(l, t, ww, hh);
                                if (IsVisibleOnAnyScreen(cand))
                                {
                                    bounds = cand;
                                    maximized = p[4].Trim() == "1";
                                }
                            }
                        }
                    }
                }
            }
            catch { }
            StartPosition = FormStartPosition.Manual;
            Bounds = bounds;
            if (maximized) WindowState = FormWindowState.Maximized;
        }

        private static bool IsVisibleOnAnyScreen(Rectangle rect)
        {
            foreach (Screen s in Screen.AllScreens)
            {
                Rectangle i = Rectangle.Intersect(rect, s.WorkingArea);
                if (i.Width >= 120 && i.Height >= 80) return true;
            }
            return false;
        }

        private void SaveWindowBounds()
        {
            try
            {
                Rectangle b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                string state = WindowState == FormWindowState.Maximized ? "1" : "0";
                Directory.CreateDirectory(AppPaths.DataDir);
                File.WriteAllText(AppPaths.WindowStateFile, b.Left + "," + b.Top + "," + b.Width + "," + b.Height + "," + state, new UTF8Encoding(false));
            }
            catch { }
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            await StartAsync();
        }

        private async void OnRetryClicked(object sender, EventArgs e)
        {
            if (_starting || _closing) return;
            await StartAsync();
        }

        private void OnServerSpawned(Process p, int port)
        {
            _spawnProc = p;
            _spawnPort = port;
            if (_closing)
            {
                try { if (!p.HasExited) p.Kill(); } catch { }
            }
        }

        private async Task StartAsync()
        {
            if (_starting || _closing) return;
            _starting = true;
            _loaded = false;
            CleanupWeb();
            CleanupSession();
            _root = AppDomain.CurrentDomain.BaseDirectory;
            _splash.Visible = true;
            _splash.BringToFront();
            _splash.SetBusy("Запуск локального сервера…");
            ServerSession session = null;
            try
            {
                session = await Task.Run<ServerSession>(delegate { return LocalServer.EnsureRunning(_root, OnServerSpawned); });
                if (_closing)
                {
                    if (session != null) LocalServer.Shutdown(session);
                    return;
                }
                _session = session;
                _spawnProc = null;
                _spawnPort = 0;
                _port = _session.Port;
                _url = "http://127.0.0.1:" + _port + "/";
                AppLog.Write("Server ready: port=" + _port + " pid=" + _session.Pid + " startedByUs=" + _session.StartedByUs + " engine=" + _session.EngineName);
                _splash.SetBusy("Подготовка интерфейса…");

                Directory.CreateDirectory(AppPaths.WebViewDataDir);
                CoreWebView2EnvironmentOptions opts = null;
                if (_debugPort > 0)
                {
                    opts = new CoreWebView2EnvironmentOptions();
                    opts.AdditionalBrowserArguments = "--remote-debugging-port=" + _debugPort + " --remote-allow-origins=*";
                }
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, AppPaths.WebViewDataDir, opts);
                if (_closing) return;

                _web = new WebView2();
                _web.Dock = DockStyle.Fill;
                _web.DefaultBackgroundColor = Theme.Bg;
                _web.Visible = false;
                Controls.Add(_web);
                _splash.BringToFront();

                await _web.EnsureCoreWebView2Async(env);
                if (_closing) return;
                ConfigureWeb(_web.CoreWebView2);
                _splash.SetBusy("Открытие интерфейса…");
                _starting = false;
                _web.Source = new Uri(_url);
            }
            catch (Exception ex)
            {
                _starting = false;
                if (_closing)
                {
                    CleanupWeb();
                    CleanupSession();
                    return;
                }
                AppLog.Write("Startup error: " + ex);
                CleanupWeb();
                CleanupSession();
                ShowStartupError(ex);
            }
        }

        private void ConfigureWeb(CoreWebView2 core)
        {
            CoreWebView2Settings s = core.Settings;
            s.AreDevToolsEnabled = _dev;
            s.AreDefaultContextMenusEnabled = true;
            s.AreBrowserAcceleratorKeysEnabled = _dev;
            s.IsStatusBarEnabled = false;
            s.IsZoomControlEnabled = false;
            s.IsSwipeNavigationEnabled = false;
            s.IsPasswordAutosaveEnabled = false;
            s.IsGeneralAutofillEnabled = false;
            s.IsPinchZoomEnabled = false;
            s.IsBuiltInErrorPageEnabled = true;
            core.NavigationStarting += OnNavigationStarting;
            core.NavigationCompleted += OnNavigationCompleted;
            core.NewWindowRequested += OnNewWindowRequested;
            core.DocumentTitleChanged += OnDocumentTitleChanged;
            core.PermissionRequested += OnPermissionRequested;
            core.ProcessFailed += OnProcessFailed;
        }

        private void OnDocumentTitleChanged(object sender, object e)
        {
            try
            {
                if (_web == null || _web.CoreWebView2 == null) return;
                string t = _web.CoreWebView2.DocumentTitle;
                if (!string.IsNullOrEmpty(t)) Text = t;
            }
            catch { }
        }

        private void OnPermissionRequested(object sender, CoreWebView2PermissionRequestedEventArgs e)
        {
            e.State = CoreWebView2PermissionState.Deny;
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (e.Uri == null) return;
            if (e.Uri.StartsWith(_url, StringComparison.OrdinalIgnoreCase)) return;
            if (e.Uri.Equals("about:blank", StringComparison.OrdinalIgnoreCase)) return;
            e.Cancel = true;
            OpenExternal(e.Uri);
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            if (e.Uri != null && e.Uri.StartsWith(_url, StringComparison.OrdinalIgnoreCase))
            {
                if (_web != null && _web.CoreWebView2 != null) _web.CoreWebView2.Navigate(e.Uri);
                return;
            }
            OpenExternal(e.Uri);
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (_closing) return;
            if (e.IsSuccess)
            {
                if (!_loaded && _web != null)
                {
                    _loaded = true;
                    _splash.StopAnimation();
                    _web.Visible = true;
                    _splash.Visible = false;
                    _web.Focus();
                    BeginInvoke((Action)delegate
                    {
                        if (!_closing && _web != null) _web.Focus();
                    });
                    AppLog.Write("UI loaded: " + _url);
                }
                return;
            }

            if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
            AppLog.Write("Navigation failed: " + e.WebErrorStatus);
            if (_loaded)
            {
                _loaded = false;
                try { if (_web != null) _web.Visible = false; } catch { }
                _splash.Visible = true;
                _splash.BringToFront();
                _splash.Fail("Не удалось загрузить интерфейс", "Ошибка навигации: " + e.WebErrorStatus + ". Нажмите «Повторить», чтобы перезапустить приложение.");
            }
            else
            {
                _starting = false;
                CleanupWeb();
                CleanupSession();
                ShowStartupError(new InvalidOperationException("Не удалось открыть интерфейс (" + e.WebErrorStatus + ")."));
            }
        }

        private void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            if (_closing || _web == null) return;
            AppLog.Write("WebView2 process failed: " + e.ProcessFailedKind);
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
            {
                try { _web.Reload(); } catch { }
            }
        }

        private void OpenExternal(string uri)
        {
            try
            {
                Uri u;
                if (!Uri.TryCreate(uri, UriKind.Absolute, out u)) return;
                if (u.Scheme != Uri.UriSchemeHttp && u.Scheme != Uri.UriSchemeHttps) return;
                Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true });
            }
            catch { }
        }

        private void ShowStartupError(Exception ex)
        {
            string msg = ex != null ? ex.Message : "Неизвестная ошибка.";
            if (ex is WebView2RuntimeNotFoundException)
            {
                msg = "Не найден компонент Microsoft Edge WebView2 Runtime. Обычно он уже установлен вместе с Windows 11 и Microsoft Edge; если нет — установите «WebView2 Runtime» от Microsoft и повторите запуск.";
            }
            _splash.Visible = true;
            _splash.BringToFront();
            _splash.Fail("Не удалось запустить приложение", msg);
        }

        private void CleanupWeb()
        {
            _loaded = false;
            if (_web != null)
            {
                WebView2 w = _web;
                _web = null;
                try { w.Dispose(); } catch { }
            }
        }

        private void CleanupSession()
        {
            ServerSession s = _session;
            _session = null;
            if (s != null)
            {
                try { LocalServer.Shutdown(s); } catch { }
            }
            Process p = _spawnProc;
            int sp = _spawnPort;
            _spawnProc = null;
            _spawnPort = 0;
            if (p != null)
            {
                try
                {
                    ServerSession pending = new ServerSession();
                    pending.Port = sp;
                    pending.Process = p;
                    pending.StartedByUs = true;
                    LocalServer.Shutdown(pending);
                }
                catch { }
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!_closing)
            {
                _closing = true;
                SaveWindowBounds();
                try { _splash.StopAnimation(); } catch { }
                CleanupWeb();
                CleanupSession();
                AppLog.Write("App exit");
            }
            base.OnFormClosing(e);
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            bool dev = false;
            int debugPort = 0;
            if (args != null)
            {
                foreach (string a in args)
                {
                    if (a == "--dev") dev = true;
                    if (a != null && a.StartsWith("--remote-debugging-port=", StringComparison.OrdinalIgnoreCase))
                    {
                        int p;
                        if (int.TryParse(a.Substring("--remote-debugging-port=".Length), out p)) debugPort = p;
                    }
                }
            }
            if (Environment.GetEnvironmentVariable("CHESSREVIEW_DEV") == "1") dev = true;

            bool createdNew;
            using (Mutex mutex = new Mutex(true, @"Local\ChessReview.DesktopApp", out createdNew))
            {
                if (!createdNew)
                {
                    ActivateExisting();
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += delegate(object s, ThreadExceptionEventArgs e)
                {
                    AppLog.Write("Unhandled UI exception: " + e.Exception);
                    try { MessageBox.Show("Произошла ошибка: " + e.Exception.Message, "Разбор партии", MessageBoxButtons.OK, MessageBoxIcon.Error); } catch { }
                };
                AppLog.Write("App start (dev=" + dev + ", debugPort=" + debugPort + ")");
                try
                {
                    Application.Run(new MainForm(dev, debugPort));
                }
                catch (Exception ex)
                {
                    AppLog.Write("Fatal: " + ex);
                    try { MessageBox.Show("Не удалось запустить приложение: " + ex.Message, "Разбор партии", MessageBoxButtons.OK, MessageBoxIcon.Error); } catch { }
                }
            }
        }

        private static void ActivateExisting()
        {
            try
            {
                string name = Process.GetCurrentProcess().ProcessName;
                int me = Process.GetCurrentProcess().Id;
                for (int i = 0; i < 25; i++)
                {
                    Process[] procs = Process.GetProcessesByName(name);
                    foreach (Process p in procs)
                    {
                        if (p.Id == me) continue;
                        try
                        {
                            p.Refresh();
                            IntPtr h = p.MainWindowHandle;
                            if (h != IntPtr.Zero)
                            {
                                NativeMethods.ShowWindow(h, NativeMethods.IsIconic(h) ? 9 : 5);
                                NativeMethods.SetForegroundWindow(h);
                                return;
                            }
                        }
                        catch { }
                    }
                    Thread.Sleep(120);
                }
            }
            catch { }
        }
    }
}
