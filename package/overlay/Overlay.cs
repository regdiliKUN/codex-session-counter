using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class OverlayProgram
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    // Launch directly from the installed shortcut, even on PCs without a
    // VBScript host. The watcher's own mutex makes relaunch idempotent.
    private static bool StartWatcher(string directory)
    {
        string file = Path.Combine(directory, "CodexCounterWatcher.exe");
        if (!File.Exists(file)) return false;
        try
        {
            using (Process watcher = Process.Start(new ProcessStartInfo(file) {
                WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true
            })) { return watcher != null; }
        }
        catch (System.ComponentModel.Win32Exception) { return false; }
        catch (InvalidOperationException) { return false; }
    }

    [STAThread]
    private static void Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--with-watcher" && !StartWatcher(AppDomain.CurrentDomain.BaseDirectory))
        {
            MessageBox.Show("无法启动同目录的 CodexCounterWatcher.exe。请检查安装包是否完整。", "Codex 会话计数");
            return;
        }
        string identity = WindowsIdentity.GetCurrent().User.Value;
        bool created;
        using (Mutex singleton = new Mutex(true, "Local\\CodexSessionCounterOverlay_" + identity, out created))
        {
            if (!created) return;
            try
            {
                try
                {
                    if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
                }
                catch (EntryPointNotFoundException) { SetProcessDPIAware(); }

                string displayFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime", "display.json");
                if (args.Length == 2 && args[0] == "--display-file") displayFile = Path.GetFullPath(args[1]);
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new CounterOverlay(displayFile));
            }
            finally { singleton.ReleaseMutex(); }
        }
    }
}

internal sealed class CounterOverlay : Form
{
    private const int BaseWidth = 210;
    private const int BaseHeight = 52;
    private const int NoActivate = 0x08000000;
    private const int ToolWindow = 0x00000080;
    private const uint NoActivateFlag = 0x0010;
    private const uint NoSizeFlag = 0x0001;
    private const uint NoMoveFlag = 0x0002;
    private static readonly IntPtr TopMostHandle = new IntPtr(-1);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr window);

    private readonly string displayFile;
    private readonly Label heading;
    private readonly Label detail;
    private readonly ToolTip identityTip;
    private readonly System.Windows.Forms.Timer refreshTimer;
    private readonly ToolStripMenuItem pauseItem;
    private readonly JavaScriptSerializer serializer = new JavaScriptSerializer();
    private readonly Dictionary<int, Font[]> dpiFonts = new Dictionary<int, Font[]>();
    private bool paused;
    private bool snapshotVisible;
    private int currentDpi;
    private string lastTooltip;

    internal CounterOverlay(string file)
    {
        displayFile = file;
        Text = "Codex 会话计数浮窗";
        Name = "CodexSessionCounterOverlay";
        AccessibleName = Text;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        TopMost = true;
        Opacity = 0.94;
        BackColor = Color.FromArgb(31, 35, 43);
        ForeColor = Color.FromArgb(235, 239, 245);
        AutoScaleMode = AutoScaleMode.None;
        DoubleBuffered = true;

        heading = new Label();
        heading.Name = "CounterLabel";
        heading.AutoEllipsis = true;
        heading.TextAlign = ContentAlignment.MiddleLeft;
        heading.UseMnemonic = false;
        detail = new Label();
        detail.Name = "CounterDetail";
        detail.AutoEllipsis = true;
        detail.ForeColor = Color.FromArgb(165, 181, 203);
        detail.TextAlign = ContentAlignment.MiddleLeft;
        detail.UseMnemonic = false;
        Controls.Add(heading);
        Controls.Add(detail);

        ContextMenuStrip menu = new ContextMenuStrip();
        pauseItem = new ToolStripMenuItem("暂停显示");
        pauseItem.Click += delegate
        {
            paused = !paused;
            pauseItem.Text = paused ? "继续显示" : "暂停显示";
            ReadSnapshot();
        };
        menu.Items.Add(pauseItem);
        ToolStripMenuItem exit = new ToolStripMenuItem("退出浮窗");
        exit.Click += delegate { Close(); };
        menu.Items.Add(exit);
        ContextMenuStrip = menu;
        heading.ContextMenuStrip = menu;
        detail.ContextMenuStrip = menu;

        // A paused overlay remains as a small notice so its own menu can resume it.
        identityTip = new ToolTip();
        identityTip.InitialDelay = 500;
        identityTip.AutoPopDelay = 10000;
        SetDpi(96);
        refreshTimer = new System.Windows.Forms.Timer();
        refreshTimer.Interval = 500;
        refreshTimer.Tick += delegate { ReadSnapshot(); };
        ReadSnapshot();
        refreshTimer.Start();
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        // .NET applies initial monitor scaling while creating the HWND, even
        // with AutoScaleMode.None. Our snapshot layout was set before Show,
        // so reapply it after that automatic startup pass has completed.
        int dpi = currentDpi;
        currentDpi = 0;
        SetDpi(dpi);
    }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams value = base.CreateParams;
            value.ExStyle |= NoActivate | ToolWindow;
            return value;
        }
    }

    protected override void SetVisibleCore(bool value)
    {
        base.SetVisibleCore(value && snapshotVisible);
    }

    protected override void WndProc(ref Message message)
    {
        const int MouseActivate = 0x0021;
        const int MouseNoActivate = 3;
        const int DpiChanged = 0x02E0;
        if (message.Msg == MouseActivate)
        {
            message.Result = new IntPtr(MouseNoActivate);
            return;
        }
        base.WndProc(ref message);
        if (message.Msg == DpiChanged)
        {
            // WinForms may have adjusted fonts while processing the message.
            // Reapply the same explicit pixel layout even if our DPI is unchanged.
            currentDpi = 0;
            SetDpi((int)(message.WParam.ToInt64() & 0xffff));
        }
    }

    private void SetDpi(int dpi)
    {
        if (dpi < 72 || dpi > 768 || dpi == currentDpi) return;
        currentDpi = dpi;
        float scale = dpi / 96f;
        Size = new Size((int)Math.Round(BaseWidth * scale), (int)Math.Round(BaseHeight * scale));
        heading.Bounds = new Rectangle(10 * dpi / 96, 5 * dpi / 96, 190 * dpi / 96, 22 * dpi / 96);
        detail.Bounds = new Rectangle(10 * dpi / 96, 27 * dpi / 96, 190 * dpi / 96, 18 * dpi / 96);
        // Point fonts can be converted with the primary display's DPI while
        // this window is on a different monitor. Keep text and bounds in the
        // same target-monitor pixels, with exactly one DPI conversion.
        Font[] fonts;
        if (!dpiFonts.TryGetValue(dpi, out fonts))
        {
            fonts = new Font[] {
                new Font("Microsoft YaHei UI", 10f * 96f / 72f * scale, FontStyle.Regular, GraphicsUnit.Pixel),
                new Font("Microsoft YaHei UI", 8.5f * 96f / 72f * scale, FontStyle.Regular, GraphicsUnit.Pixel)
            };
            dpiFonts.Add(dpi, fonts);
        }
        // WinForms can retain font references in its preferred-size and DPI
        // caches. Keep our fonts alive until all child controls are disposed.
        // Never dispose a control.Font: it may belong to WinForms itself.
        heading.Font = fonts[0];
        detail.Font = fonts[1];
    }

    private static string TextValue(IDictionary<string, object> snapshot, string key, string fallback)
    {
        object value;
        return snapshot.TryGetValue(key, out value) && value is string ? (string)value : fallback;
    }

    private static bool BooleanValue(IDictionary<string, object> snapshot, string key)
    {
        object value;
        return snapshot.TryGetValue(key, out value) && value is bool && (bool)value;
    }

    private static int CoordinateValue(IDictionary<string, object> snapshot, string key)
    {
        object value;
        if (!snapshot.TryGetValue(key, out value)) return 0;
        return Convert.ToInt32(value, System.Globalization.CultureInfo.InvariantCulture);
    }

    private void ReadSnapshot()
    {
        try
        {
            // Hide stale data rather than display an old chat after the detector stops.
            if (!File.Exists(displayFile) || DateTime.UtcNow - File.GetLastWriteTimeUtc(displayFile) > TimeSpan.FromSeconds(15))
            {
                snapshotVisible = false;
                Hide();
                return;
            }
            string json;
            using (FileStream stream = new FileStream(displayFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (StreamReader reader = new StreamReader(stream, System.Text.Encoding.UTF8, true)) json = reader.ReadToEnd();
            IDictionary<string, object> snapshot = serializer.DeserializeObject(json) as IDictionary<string, object>;
            if (snapshot == null) { HideSnapshot(); return; }
            snapshotVisible = BooleanValue(snapshot, "visible");
            if (!snapshotVisible) { Hide(); return; }

            int targetDpi = CoordinateValue(snapshot, "dpi");
            if (targetDpi >= 72 && targetDpi <= 768) SetDpi(targetDpi);
            else if (IsHandleCreated)
            {
                try { SetDpi((int)GetDpiForWindow(Handle)); }
                catch (EntryPointNotFoundException) { }
            }
            string status = TextValue(snapshot, "status", "unknown");
            heading.ForeColor = !paused && (status == "retrying" || status == "resumed")
                ? Color.FromArgb(255, 190, 122) : ForeColor;
            heading.Text = paused ? "计数显示已暂停" : TextValue(snapshot, "label", "聊天未确认");
            detail.Text = paused ? "右键可继续显示" : TextValue(snapshot, "detail", "等待本地计数");
            string tooltip = "聊天：" + TextValue(snapshot, "sessionId", "新聊天 / 身份未确认") + "\n状态：" + TextValue(snapshot, "status", "unknown");
            if (tooltip != lastTooltip)
            {
                lastTooltip = tooltip;
                identityTip.SetToolTip(this, tooltip);
                identityTip.SetToolTip(heading, tooltip);
                identityTip.SetToolTip(detail, tooltip);
            }
            int x = CoordinateValue(snapshot, "x");
            int y = CoordinateValue(snapshot, "y");
            // Preserve the detector's screen coordinates, including negative monitor origins.
            Location = new Point(x, y);
            if (!Visible) Show();
            SetWindowPos(Handle, TopMostHandle, 0, 0, 0, 0, NoActivateFlag | NoSizeFlag | NoMoveFlag);
        }
        catch (IOException) { HideSnapshot(); }
        catch (UnauthorizedAccessException) { HideSnapshot(); }
        catch (ArgumentException) { HideSnapshot(); }
        catch (InvalidOperationException) { HideSnapshot(); }
        catch (FormatException) { HideSnapshot(); }
        catch (OverflowException) { HideSnapshot(); }
    }

    private void HideSnapshot()
    {
        snapshotVisible = false;
        Hide();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        using (Pen border = new Pen(Color.FromArgb(68, 79, 96))) e.Graphics.DrawRectangle(border, 0, 0, Width - 1, Height - 1);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            refreshTimer.Dispose();
            identityTip.Dispose();
            if (ContextMenuStrip != null) ContextMenuStrip.Dispose();
        }
        base.Dispose(disposing);
        if (disposing)
        {
            foreach (Font[] fonts in dpiFonts.Values)
                foreach (Font font in fonts) font.Dispose();
            dpiFonts.Clear();
        }
    }
}
