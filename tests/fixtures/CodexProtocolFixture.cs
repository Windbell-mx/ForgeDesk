// Test-only Windows CLI fixture. It never executes requests as commands or calls a network service.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

internal static class CodexProtocolFixture {
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly List<object> History = new List<object>();
    static string cwd;
    static string active;
    static string sentText;
    static int turns;
    static string file;
    const string ThreadId = "synthetic-thread";

    static Dictionary<string, object> Obj(params object[] entries) {
        var result = new Dictionary<string, object>();
        for (int i = 0; i < entries.Length; i += 2) result.Add((string)entries[i], entries[i+1]);
        return result;
    }
    static void Send(object payload) { Console.WriteLine(Json.Serialize(payload)); Console.Out.Flush(); }
    static void Reply(object id, object result) { Send(Obj("id", id, "result", result)); }
    static void Note(string method, object args) { Send(Obj("method", method, "params", args)); }
    static object ThreadView() { return Obj("id", ThreadId, "cwd", cwd, "status", Obj("type", "idle"), "historyMode", "paginated"); }
    static object Turn(string status) { return Obj("id", active, "status", status, "items", new object[0]); }
    static void Finish(string status, string text) {
        var assistant = Obj("type", "agentMessage", "id", "assistant", "text", text);
        Note("item/completed", Obj("threadId", ThreadId, "turnId", active, "item", assistant));
        History.Insert(0, Obj("turnId", active, "item", assistant));
        File.WriteAllText(file, Json.Serialize(History));
        Note("turn/completed", Obj("threadId", ThreadId, "turn", Turn(status)));
        active = null;
    }
    static int Main(string[] args) {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args.Length == 1 && args[0] == "--version") { Console.WriteLine("codex-cli 0.174.0"); return 0; }
        if (args.Length != 3 || args[0] != "app-server" || args[1] != "--listen" || args[2] != "stdio://") return 2;
        string home = Environment.GetEnvironmentVariable("FORGEDESK_FIXTURE_HOME");
        if (String.IsNullOrEmpty(home) || !Directory.Exists(home)) return 3;
        file = Path.Combine(home, "fixture-history.json");
        if (File.Exists(file)) History.AddRange(Json.Deserialize<object[]>(File.ReadAllText(file)));
        string line;
        bool initialized = false;
        bool sandboxReady = File.Exists(Path.Combine(home, "sandbox-ready"));
        while ((line = Console.ReadLine()) != null) {
            var frame = Json.Deserialize<Dictionary<string, object>>(line);
            object key, id;
            frame.TryGetValue("id", out id);
            if (!frame.TryGetValue("method", out key)) {
                if (active == null || !(id is string) || (string)id != "approval-" + active) return 4;
                var result = (Dictionary<string, object>)frame["result"];
                string decision = (string)result["decision"];
                if (decision != "accept" && decision != "decline" && decision != "cancel") return 5;
                if (decision == "accept") {
                    Note("item/started", Obj("threadId", ThreadId, "turnId", active, "item", Obj("type", "commandExecution",
                        "id", "command", "command", "echo FIXTURE_ONLY", "cwd", cwd, "status", "inProgress")));
                    Note("item/commandExecution/outputDelta", Obj("threadId", ThreadId, "turnId", active, "itemId", "command", "delta", "FIXTURE_COMMAND_OUTPUT"));
                    System.Threading.Thread.Sleep(900);
                    var command = Obj("type", "commandExecution", "id", "command", "command", "echo FIXTURE_ONLY", "cwd", cwd,
                        "status", "completed", "exitCode", 0, "aggregatedOutput", "FIXTURE_COMMAND_OUTPUT");
                    Note("item/completed", Obj("threadId", ThreadId, "turnId", active, "item", command));
                    History.Insert(0, Obj("turnId", active, "item", command));
                }
                string code = decision == "accept" ? "\n```ts\nif (ready) {\n  run();\n}\n```" : "";
                Finish("completed", "FIXTURE_DECISION_" + decision.ToUpperInvariant() + code);
                continue;
            }
            var p = frame.ContainsKey("params") ? (Dictionary<string, object>)frame["params"] : Obj();
            string method = (string)key;
            if (method == "initialize") { Reply(id, Obj("userAgent", "codex-fixture")); continue; }
            if (method == "initialized") { initialized = true; continue; }
            if (!initialized) return 6;
            switch (method) {
                case "model/list": Reply(id, Obj("data", new object[0])); break;
                case "windowsSandbox/readiness": Reply(id, Obj("status", sandboxReady ? "ready" : "updateRequired")); break;
                case "windowsSandbox/setupStart":
                    if ((string)p["mode"] != "elevated") return 10;
                    Reply(id, Obj("started", true));
                    File.WriteAllText(Path.Combine(home, "sandbox-ready"), "ready");
                    sandboxReady = true;
                    Note("windowsSandbox/setupCompleted", Obj("mode", "elevated", "success", true));
                    break;
                case "thread/start": case "thread/resume":
                    cwd = (string)p["cwd"];
                    Reply(id, Obj("thread", ThreadView()));
                    break;
                case "thread/items/list": Reply(id, Obj("data", History, "nextCursor", null)); break;
                case "turn/start":
                    if (active != null || !sandboxReady) return 7;
                    var input = (System.Collections.IList)p["input"];
                    sentText = (string)((Dictionary<string, object>)input[0])["text"];
                    active = "fixture-" + (++turns);
                    // Keep the first turn unacknowledged long enough to check the renderer's immediate feedback.
                    if (sentText == "approval sample") System.Threading.Thread.Sleep(2800);
                    Note("turn/started", Obj("threadId", ThreadId, "turn", Turn("inProgress")));
                    var user = Obj("type", "userMessage", "id", "user", "content", new object[] { Obj("type", "text", "text", sentText) });
                    History.Insert(0, Obj("turnId", active, "item", user));
                    Note("item/completed", Obj("threadId", ThreadId, "turnId", active, "item", user));
                    Reply(id, Obj("turn", Turn("inProgress")));
                    if (sentText.StartsWith("FEATURE_")) {
                        if (sentText.StartsWith("FEATURE_IMAGE") && (input.Count != 2 ||
                            (string)((Dictionary<string, object>)input[1])["type"] != "image")) return 15;
                        if (sentText.StartsWith("FEATURE_EDIT")) {
                            string target = Path.Combine(cwd, "example.txt");
                            File.WriteAllText(target, "agent change");
                            Note("item/completed", Obj("threadId", ThreadId, "turnId", active, "item",
                                Obj("type", "fileChange", "id", "edit", "status", "completed",
                                    "changes", new object[] { Obj("path", target, "diff", "-original\n+agent change") })));
                        }
                        if (sentText.StartsWith("FEATURE_LONG")) {
                            for (int n = 0; n < 65; n++) {
                                Note("item/completed", Obj("threadId", ThreadId, "turnId", active, "item",
                                    Obj("type", "agentMessage", "id", "row-" + n, "text", "Long row number " + n + ".")));
                            }
                        }
                        Note("thread/tokenUsage/updated", Obj("threadId", ThreadId, "turnId", active,
                            "tokenUsage", Obj("total", Obj("inputTokens", turns * 10, "outputTokens", turns * 5, "totalTokens", turns * 15))));
                        Finish("completed", "## Sample\n\n|A|B|\n|---|---|\n|1|2|\n\nOpen `example.txt`");
                        break;
                    }
                    if (sentText == "approval sample") {
                        Note("item/reasoning/summaryTextDelta", Obj("threadId", ThreadId, "turnId", active, "itemId", "reasoning", "summaryIndex", 0, "delta", "FIXTURE_SUMMARY"));
                        Note("item/completed", Obj("threadId", ThreadId, "turnId", active, "item", Obj("type", "reasoning", "id", "reasoning",
                            "summary", new string[] { "FIXTURE_SUMMARY" }, "content", new string[] { "FIXTURE_PRIVATE_REASONING" })));
                    }
                    Note("item/agentMessage/delta", Obj("threadId", ThreadId, "turnId", active, "itemId", "assistant", "delta", "FIXTURE_STREAMING"));
                    if (sentText != "interrupt sample") Send(Obj("id", "approval-" + active, "method", "item/commandExecution/requestApproval",
                        "params", Obj("threadId", ThreadId, "turnId", active, "itemId", "command", "command", "echo FIXTURE_ONLY", "cwd", cwd, "kind", "command")));
                    break;
                case "turn/interrupt":
                    if (active == null || (string)p["turnId"] != active) return 8;
                    Reply(id, Obj());
                    Finish("interrupted", "FIXTURE_INTERRUPTED");
                    break;
                default: return 9;
            }
        }
        return 0;
    }
}
