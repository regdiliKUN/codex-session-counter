using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

internal static class WatcherProgram
{
    [StructLayout(LayoutKind.Sequential)] private struct Rect { internal int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
    private static readonly string BaseDirectory = AppDomain.CurrentDomain.BaseDirectory;
    private static readonly string RuntimeDirectory = Path.Combine(BaseDirectory, "runtime");
    private static readonly Dictionary<string, object> RuntimeConfiguration = LoadRuntimeConfiguration(Path.Combine(BaseDirectory, "provider-runtime.json"));
    private static readonly string CodexDirectory = ResolveCodexDirectory(RuntimeConfiguration, Environment.GetEnvironmentVariable("CODEX_HOME"));
    private static readonly string CounterDataDirectory = ResolveCounterDirectory(RuntimeConfiguration, CodexDirectory);
    private static IntPtr lastCodexWindow;

    private sealed class UiSummary
    {
        internal readonly List<string> DocumentNames = new List<string>();
        internal bool HasShallowEdit;
        internal bool HasDraftMarker;
        internal bool HasChatToolbar;
        internal bool Truncated;
    }

    private static Dictionary<string, object> LoadRuntimeConfiguration(string runtimePath)
    {
        try { return ReadObject(runtimePath); }
        catch (Exception) { return null; }
    }

    private static string AbsoluteDirectory(object value)
    {
        string directory = value as string;
        if (String.IsNullOrWhiteSpace(directory)) return null;
        try
        {
            if (!Path.IsPathRooted(directory)) return null;
            string absolute = Path.GetFullPath(directory);
            // Reject drive-relative (C:folder) and root-relative (\folder) paths.
            if (!String.Equals(Path.GetPathRoot(directory), Path.GetPathRoot(absolute), StringComparison.OrdinalIgnoreCase)) return null;
            return absolute;
        }
        catch (Exception) { return null; }
    }

    private static string ConfiguredDirectory(Dictionary<string, object> runtime, string key)
    {
        object value;
        return runtime != null && runtime.TryGetValue(key, out value) ? AbsoluteDirectory(value) : null;
    }

    private static string ResolveCodexDirectory(Dictionary<string, object> runtime, string environmentHome)
    {
        return ConfiguredDirectory(runtime, "codexHome") ?? AbsoluteDirectory(environmentHome) ??
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex");
    }

    private static string ResolveCounterDirectory(Dictionary<string, object> runtime, string codexDirectory)
    {
        return ConfiguredDirectory(runtime, "counterDataDir") ?? Path.Combine(codexDirectory, "session-counter-data");
    }

    [STAThread]
    private static void Main(string[] args)
    {
        bool once = args.Length == 1 && args[0] == "--once";
        if (args.Length != 0 && !once) return;
        try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
        catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
        Directory.CreateDirectory(RuntimeDirectory);
        if (once) { Tick(true); return; }
        bool created;
        string identity = WindowsIdentity.GetCurrent().User.Value;
        using (Mutex mutex = new Mutex(true, "Local\\CodexCounterWatcher_" + identity, out created))
        {
            if (!created) return;
            try
            {
                Application.EnableVisualStyles();
                using (System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer())
                {
                    timer.Interval = 1000;
                    timer.Tick += delegate { Tick(false); };
                    Tick(false);
                    timer.Start();
                    Application.Run();
                }
            }
            finally { mutex.ReleaseMutex(); }
        }
    }

    private static Dictionary<string, object> NewSnapshot()
    {
        return new Dictionary<string, object> {
            { "visible", false }, { "x", 0 }, { "y", 0 },
            { "label", "聊天未确认" }, { "detail", "等待 Codex 前台窗口" },
            { "sessionId", null }, { "status", "hidden" },
            { "updatedAt", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }
        };
    }

    private static void Tick(bool diagnostic)
    {
        Dictionary<string, object> snapshot = NewSnapshot();
        Dictionary<string, object> diagnostics = new Dictionary<string, object>();
        try
        {
            IntPtr window = GetForegroundWindow();
            uint processId;
            GetWindowThreadProcessId(window, out processId);
            string name;
            string executable = null;
            using (Process process = Process.GetProcessById((int)processId))
            {
                name = process.ProcessName;
                try { executable = process.MainModule.FileName; } catch (System.ComponentModel.Win32Exception) { }
            }
            diagnostics["foregroundProcess"] = name;
            diagnostics["foregroundExecutable"] = executable;
            bool codex = String.Equals(name, "ChatGPT", StringComparison.OrdinalIgnoreCase) &&
                (executable == null || executable.IndexOf("OpenAI.Codex_", StringComparison.OrdinalIgnoreCase) >= 0 ||
                 String.Equals(Path.GetFileName(executable), "ChatGPT.exe", StringComparison.OrdinalIgnoreCase));
            bool ownOverlay = String.Equals(name, "CodexCounterOverlay", StringComparison.OrdinalIgnoreCase) && executable != null &&
                String.Equals(Path.GetDirectoryName(executable).TrimEnd(Path.DirectorySeparatorChar), BaseDirectory.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase);
            if (ownOverlay && lastCodexWindow != IntPtr.Zero && IsWindow(lastCodexWindow)) window = lastCodexWindow;
            else if (codex) lastCodexWindow = window;
            else { WriteSnapshot(snapshot, diagnostics, diagnostic); return; }
            if (!IsWindowVisible(window) || IsIconic(window)) { WriteSnapshot(snapshot, diagnostics, diagnostic); return; }
            snapshot["visible"] = true;
            snapshot["status"] = "unconfirmed";
            snapshot["detail"] = "当前聊天身份尚未确认";
            Position(snapshot, window);
            UiSummary ui = InspectShallow(window);
            diagnostics["documentNames"] = ui.DocumentNames;
            diagnostics["hasShallowEdit"] = ui.HasShallowEdit;
            diagnostics["hasDraftMarker"] = ui.HasDraftMarker;
            diagnostics["hasChatToolbar"] = ui.HasChatToolbar;
            diagnostics["uiaTruncated"] = ui.Truncated;
            Resolve(snapshot, ui);
            ApplyProviderScope(snapshot, Path.Combine(BaseDirectory, "provider-runtime.json"));
        }
        catch (Exception error)
        {
            snapshot["visible"] = false;
            snapshot["sessionId"] = null;
            snapshot["status"] = "unconfirmed";
            snapshot["label"] = "聊天未确认";
            snapshot["detail"] = "无法只读确认当前聊天";
            diagnostics["errorType"] = error.GetType().Name;
        }
        WriteSnapshot(snapshot, diagnostics, diagnostic);
    }

    private static void ApplyProviderScope(Dictionary<string, object> snapshot, string runtimePath)
    {
        // Use the hook's own policy, so aliases, official mode and old chats
        // cannot disagree between the counter and the native overlay.
        object session;
        snapshot.TryGetValue("sessionId", out session);
        string sessionId = session as string;
        if ((sessionId == null && !String.Equals(snapshot["status"] as string, "draft", StringComparison.Ordinal)) ||
            !ProviderAllowed(runtimePath, sessionId))
        {
            snapshot["visible"] = false;
            snapshot["status"] = "provider_inactive";
            snapshot["detail"] = "仅在已确认的星池聊天中显示";
        }
    }

    private static bool ProviderAllowed(string runtimePath, string sessionId)
    {
        try
        {
            Dictionary<string, object> runtime = ReadObject(runtimePath);
            object node, counter;
            if (runtime == null || !runtime.TryGetValue("nodePath", out node) || !(node is string) ||
                !runtime.TryGetValue("counterPath", out counter) || !(counter is string) ||
                !File.Exists((string)node) || !File.Exists((string)counter)) return false;
            if (sessionId != null && !Regex.IsMatch(sessionId, "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$")) return false;
            string arguments = "\"" + (string)counter + "\" scope";
            if (sessionId != null) arguments += " --session \"" + sessionId + "\"";
            ProcessStartInfo start = new ProcessStartInfo((string)node, arguments) {
                UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true
            };
            start.EnvironmentVariables["CODEX_HOME"] = CodexDirectory;
            using (Process process = Process.Start(start))
            {
                if (!process.WaitForExit(2000)) { process.Kill(); return false; }
                if (process.ExitCode != 0) return false;
                Dictionary<string, object> result = Json.DeserializeObject(process.StandardOutput.ReadToEnd()) as Dictionary<string, object>;
                object active;
                return result != null && result.TryGetValue("active", out active) && active is bool && (bool)active;
            }
        }
        catch (Exception) { return false; }
    }

    private static void Position(Dictionary<string, object> snapshot, IntPtr window)
    {
        Rect rect;
        if (!GetWindowRect(window, out rect)) throw new InvalidOperationException("WindowBoundsUnavailable");
        uint dpi = 96;
        try { dpi = GetDpiForWindow(window); } catch (EntryPointNotFoundException) { }
        if (dpi < 72 || dpi > 768) dpi = 96;
        int width = (int)Math.Round(210 * dpi / 96.0), height = (int)Math.Round(52 * dpi / 96.0);
        int margin = (int)Math.Round(12 * dpi / 96.0);
        Rectangle area = Screen.FromHandle(window).WorkingArea;
        snapshot["x"] = Math.Max(area.Left, Math.Min(rect.Right - width - margin, area.Right - width));
        snapshot["y"] = Math.Max(area.Top, Math.Min(rect.Bottom - height - margin, area.Bottom - height));
        snapshot["dpi"] = dpi;
    }

    private static UiSummary InspectShallow(IntPtr window)
    {
        UiSummary result = new UiSummary();
        AutomationElement root = AutomationElement.FromHandle(window);
        Queue<KeyValuePair<AutomationElement, int>> queue = new Queue<KeyValuePair<AutomationElement, int>>();
        queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
        int inspected = 0;
        TreeWalker walker = TreeWalker.ControlViewWalker;
        while (queue.Count > 0 && inspected < 256)
        {
            KeyValuePair<AutomationElement, int> item = queue.Dequeue();
            AutomationElement element = item.Key;
            ControlType type = element.Current.ControlType;
            inspected++;
            if (type == ControlType.Edit) { result.HasShallowEdit = true; continue; }
            if (type == ControlType.Document)
            {
                // Read only top-level document names. Never walk a document's message content.
                string title = (element.Current.Name ?? "").Trim();
                if (title.Length > 0 && !result.DocumentNames.Contains(title)) result.DocumentNames.Add(title);
                // An editor alone never identifies a draft. Its type is diagnostic only.
                AutomationElement editor = element.FindFirst(TreeScope.Children, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
                if (editor != null) result.HasShallowEdit = true;
                // Ask only whether these exact, observed UI labels exist. Do not enumerate
                // document descendants or retrieve arbitrary text, editor values, or messages.
                if (HasNamedControl(element, ControlType.Text, "我们要构建什么？") &&
                    HasNamedControl(element, ControlType.Button, "选择项目")) result.HasDraftMarker = true;
                if (HasNamedControl(element, ControlType.ToolBar, "聊天工具栏")) result.HasChatToolbar = true;
                continue;
            }
            if (type == ControlType.Text || item.Value >= 10) continue;
            AutomationElement child = walker.GetFirstChild(element);
            int siblings = 0;
            while (child != null && siblings < 64 && queue.Count + inspected < 256)
            {
                queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, item.Value + 1));
                child = walker.GetNextSibling(child);
                siblings++;
            }
            if (child != null) result.Truncated = true;
        }
        if (queue.Count > 0) result.Truncated = true;
        return result;
    }

    private static bool HasNamedControl(AutomationElement document, ControlType type, string name)
    {
        Condition condition = new AndCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, type),
            new PropertyCondition(AutomationElement.NameProperty, name),
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
        return document.FindFirst(TreeScope.Descendants, condition) != null;
    }

    private static bool GenericTitle(string title)
    {
        return String.Equals(title, "ChatGPT", StringComparison.OrdinalIgnoreCase) ||
            String.Equals(title, "Codex", StringComparison.OrdinalIgnoreCase) ||
            String.Equals(title, "新聊天", StringComparison.Ordinal) ||
            String.Equals(title, "New chat", StringComparison.OrdinalIgnoreCase);
    }

    private static void Resolve(Dictionary<string, object> snapshot, UiSummary ui)
    {
        if (ui.Truncated) { snapshot["detail"] = "界面身份信息不完整"; return; }
        List<string> titles = ui.DocumentNames.FindAll(delegate(string title) { return !GenericTitle(title); });
        if (titles.Count == 0)
        {
            if (ui.DocumentNames.Count > 0 && ui.HasDraftMarker && !ui.HasChatToolbar)
            {
                snapshot["label"] = "新聊天 · 0";
                snapshot["detail"] = "模型 0 / " + ReadLimit().ToString(CultureInfo.InvariantCulture);
                snapshot["status"] = "draft";
                return;
            }
            // Existing chats may legitimately have a generic-looking title. An observed
            // chat toolbar permits exact index lookup, never the draft-zero fallback.
            if (ui.HasChatToolbar && ui.DocumentNames.Count == 1) titles.Add(ui.DocumentNames[0]);
            else { snapshot["detail"] = "尚未确认空白草稿或聊天标题"; return; }
        }
        if (titles.Count != 1) { snapshot["detail"] = "多个文档标题，未绑定计数"; return; }
        string index = Path.Combine(CodexDirectory, "session_index.jsonl");
        if (!File.Exists(index)) { snapshot["detail"] = "本地聊天索引尚无记录"; return; }
        Dictionary<string, string> currentTitles = ReadLatestIndexedTitles(index);
        List<string> ids = new List<string>();
        foreach (KeyValuePair<string, string> currentTitle in currentTitles)
            if (String.Equals(currentTitle.Value, titles[0], StringComparison.Ordinal)) ids.Add(currentTitle.Key);
        if (ids.Count != 1) { snapshot["detail"] = ids.Count == 0 ? "标题未匹配本地聊天索引" : "同名聊天不唯一，未绑定计数"; return; }
        string sessionId = ids[0];
        snapshot["sessionId"] = sessionId;
        snapshot["label"] = "当前聊天 · 尚无记录";
        snapshot["detail"] = "等待可信 hooks 记录";
        snapshot["status"] = "no_record";
        string sessions = Path.Combine(CounterDataDirectory, "sessions");
        if (!Directory.Exists(sessions)) return;
        string[] matches = Directory.GetFiles(sessions, sessionId + "-*.json", SearchOption.TopDirectoryOnly);
        if (matches.Length != 1) { if (matches.Length > 1) snapshot["detail"] = "计数文件不唯一"; return; }
        Dictionary<string, object> state = ReadObject(matches[0]);
        object stateId, prompts, attempts;
        long userPrompts, modelAttempts;
        if (state == null || !state.TryGetValue("sessionId", out stateId) || !String.Equals(stateId as string, sessionId, StringComparison.Ordinal) ||
            !state.TryGetValue("userPrompts", out prompts) || !NonnegativeInteger(prompts, out userPrompts) ||
            !state.TryGetValue("modelAttempts", out attempts) || !NonnegativeInteger(attempts, out modelAttempts)) return;
        snapshot["label"] = "对话 " + userPrompts.ToString(CultureInfo.InvariantCulture) + " 次";
        snapshot["detail"] = "模型 " + modelAttempts.ToString(CultureInfo.InvariantCulture) + " / " + ReadLimit().ToString(CultureInfo.InvariantCulture);
        snapshot["status"] = "bound";
        // Show failures even when the next model turn cannot run any tools.
        object value;
        long streak, code;
        if (state.TryGetValue("failureStreak", out value) && NonnegativeInteger(value, out streak) && streak >= 3)
        {
            string suffix = state.TryGetValue("failureHttpStatus", out value) && NonnegativeInteger(value, out code) &&
                (code == 413 || code == 429) ? " · HTTP " + code.ToString(CultureInfo.InvariantCulture) : "";
            snapshot["label"] = "连续失败 " + streak.ToString(CultureInfo.InvariantCulture) + suffix;
            snapshot["status"] = "retrying";
        }
        else if (state.TryGetValue("sourceResumedAt", out value) && value is string)
        {
            snapshot["label"] = "旧会话已唤醒 · 请核对交接";
            snapshot["status"] = "resumed";
        }
        else if (state.TryGetValue("handoffTargetSessionId", out value) && value is string)
            snapshot["label"] = "已登记交接 · 查看面板核实";
        else if (state.TryGetValue("handoffFiles", out value) && value != null)
            snapshot["label"] = "已准备交接文件";
    }

    private static Dictionary<string, string> ReadLatestIndexedTitles(string index)
    {
        // session_index.jsonl is append-only: a later record for the same id replaces
        // that chat's previous title before uniqueness is evaluated.
        Dictionary<string, string> currentTitles = new Dictionary<string, string>(StringComparer.Ordinal);
        using (FileStream stream = new FileStream(index, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (StreamReader reader = new StreamReader(stream, Encoding.UTF8, true))
        {
            string line;
            while ((line = reader.ReadLine()) != null)
            {
                try
                {
                    Dictionary<string, object> record = Json.DeserializeObject(line) as Dictionary<string, object>;
                    object title, id;
                    if (record != null && record.TryGetValue("thread_name", out title) && title is string &&
                        record.TryGetValue("id", out id) && id is string &&
                        Regex.IsMatch((string)id, "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$")) currentTitles[(string)id] = (string)title;
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
            }
        }
        return currentTitles;
    }

    private static bool NonnegativeInteger(object value, out long number)
    {
        number = 0;
        return value != null && !(value is bool) && Int64.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), NumberStyles.None, CultureInfo.InvariantCulture, out number) && number >= 0;
    }

    private static long ReadLimit()
    {
        Dictionary<string, object> settings = ReadObject(Path.Combine(CounterDataDirectory, "settings.json"));
        object value;
        long limit;
        return settings != null && settings.TryGetValue("limit", out value) && NonnegativeInteger(value, out limit) && limit > 0 ? limit : 100;
    }

    private static Dictionary<string, object> ReadObject(string path)
    {
        if (!File.Exists(path)) return null;
        using (FileStream stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (StreamReader reader = new StreamReader(stream, Encoding.UTF8, true)) return Json.DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
    }

    private static void WriteSnapshot(Dictionary<string, object> snapshot, Dictionary<string, object> diagnostics, bool diagnostic)
    {
        try
        {
            AtomicWrite(Path.Combine(RuntimeDirectory, "display.json"), Json.Serialize(snapshot));
            if (diagnostic)
            {
                diagnostics["snapshot"] = snapshot;
                diagnostics["privacy"] = "Only shallow Document.Name, control types, and exact known UI-marker existence queries; no chat bodies, transcripts, credentials, network, or counter writes.";
                AtomicWrite(Path.Combine(RuntimeDirectory, "watcher-snapshot.json"), Json.Serialize(diagnostics));
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private static void AtomicWrite(string path, string value)
    {
        string temporary = path + "." + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture) + ".tmp";
        File.WriteAllText(temporary, value, new UTF8Encoding(false));
        if (File.Exists(path)) File.Replace(temporary, path, null);
        else File.Move(temporary, path);
    }
}
