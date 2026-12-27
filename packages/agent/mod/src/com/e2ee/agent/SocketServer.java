package com.e2ee.agent;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.net.InetAddress;
import java.net.ServerSocket;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ThreadFactory;

// Localhost line-JSON bridge. One command per connection, then close.
// Protocol v1: {"cmd":"ping"} -> {"ok":true}
//              {"cmd":"pos"}  -> {"ok":true,"x":..,"y":..,"z":..,
//                                 "yaw":..,"pitch":..,"health":..}
public class SocketServer {
    private final int port;

    public SocketServer(int port) {
        this.port = port;
    }

    public void start() {
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                serve();
            }
        }, "e2ee-agent-socket");
        t.setDaemon(true);
        t.start();
    }

    private void serve() {
        try {
            ServerSocket ss = new ServerSocket(port, 8, InetAddress.getByName("127.0.0.1"));
            ss.setReuseAddress(true);
            AgentMod.LOG.info("E2EE-AGENT serving on 127.0.0.1:" + port);
            // Bounded pool (daemon): a slow command (cmd waits up to 10s
            // on the server thread) must not head-of-line-block ping/pos
            // polling behind it — but a wedged client thread must fail
            // fast ("bridge overloaded"), not park unbounded threads.
            // Mc.sync hops every job onto the client thread, so concurrent
            // handlers are safe. Localhost only, ~1-2 concurrent live.
            java.util.concurrent.ThreadPoolExecutor pool =
                new java.util.concurrent.ThreadPoolExecutor(4, 8, 60,
                    java.util.concurrent.TimeUnit.SECONDS,
                    new ArrayBlockingQueue<Runnable>(16), new ThreadFactory() {
                        private int n;
                        @Override
                        public Thread newThread(Runnable r) {
                            Thread t = new Thread(r, "e2ee-agent-conn-" + (++n));
                            t.setDaemon(true);
                            return t;
                        }
                    }, new java.util.concurrent.ThreadPoolExecutor.AbortPolicy());
            while (true) {
                final Socket s = ss.accept();
                try {
                    pool.execute(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            handle(s);
                        } catch (Throwable e) {
                            // Throwable, not Exception: a
                            // NoClassDefFoundError-class failure once
                            // killed this thread and wedged the bridge.
                            AgentMod.LOG.warn("E2EE-AGENT conn failed: " + e);
                        } finally {
                            try {
                                s.close();
                            } catch (Exception ignored) {
                            }
                        }
                    }
                });
                } catch (java.util.concurrent.RejectedExecutionException full) {
                    // Pool + queue saturated: fail fast, keep the loop alive.
                    try {
                        Writer out = new OutputStreamWriter(s.getOutputStream(),
                            StandardCharsets.UTF_8);
                        out.write(GSON.toJson(err("bridge overloaded")) + "\n");
                        out.flush();
                    } catch (Exception ignored) {
                    } finally {
                        try {
                            s.close();
                        } catch (Exception ignored) {
                        }
                    }
                }
            }
        } catch (Throwable e) {
            AgentMod.LOG.error("E2EE-AGENT socket died: " + e);
        }
    }

    private void handle(Socket s) throws Exception {
        s.setSoTimeout(15000);
        BufferedReader in = new BufferedReader(new InputStreamReader(
            s.getInputStream(), StandardCharsets.UTF_8));
        String line = in.readLine();
        String reply;
        try {
            reply = dispatch(line == null ? "" : line);
        } catch (Throwable e) {
            reply = GSON.toJson(err(String.valueOf(e)));
        }
        Writer out = new OutputStreamWriter(s.getOutputStream(), StandardCharsets.UTF_8);
        out.write(reply + "\n");
        out.flush();
    }

    private interface Handler {
        JsonElement run(JsonObject req) throws Exception;
    }

    static final Gson GSON = new com.google.gson.GsonBuilder().disableHtmlEscaping().create();

    static JsonObject ok() {
        JsonObject o = new JsonObject();
        o.addProperty("ok", true);
        return o;
    }

    static JsonObject err(String e) {
        JsonObject o = new JsonObject();
        o.addProperty("ok", false);
        o.addProperty("err", e);
        return o;
    }

    // Missing key -> default; present-but-not-a-scalar -> bad arg (never
    // a silent 0/""/false that drives the game somewhere unintended).
    // Explicit isJsonPrimitive: Gson coerces some non-scalars instead of
    // throwing (observed: [1] as double passed), so the type gate is ours.
    static String rs(JsonObject req, String key) {
        if (!req.has(key) || req.get(key).isJsonNull()) {
            return "";
        }
        if (!req.get(key).isJsonPrimitive()) {
            throw new IllegalArgumentException("bad arg: " + key);
        }
        try {
            return req.get(key).getAsString();
        } catch (RuntimeException e) {
            throw new IllegalArgumentException("bad arg: " + key);
        }
    }

    static double rn(JsonObject req, String key) {
        if (!req.has(key) || req.get(key).isJsonNull()) {
            return 0;
        }
        if (!req.get(key).isJsonPrimitive()) {
            throw new IllegalArgumentException("bad arg: " + key);
        }
        try {
            return req.get(key).getAsDouble();
        } catch (RuntimeException e) {
            throw new IllegalArgumentException("bad arg: " + key);
        }
    }

    static boolean rb(JsonObject req, String key) {
        if (!req.has(key) || req.get(key).isJsonNull()) {
            return false;
        }
        if (!req.get(key).isJsonPrimitive()) {
            throw new IllegalArgumentException("bad arg: " + key);
        }
        try {
            return req.get(key).getAsBoolean();
        } catch (RuntimeException e) {
            throw new IllegalArgumentException("bad arg: " + key);
        }
    }

    static boolean hasVal(JsonObject req, String key) {
        return req.has(key) && !req.get(key).isJsonNull();
    }

    private static final Map<String, Handler> HANDLERS = handlers();
    private static final java.util.Set<String> READ_ONLY_CMDS =
        java.util.Collections.unmodifiableSet(new java.util.HashSet<String>(
            java.util.Arrays.asList(
                "ping", "state", "perf", "pos", "block", "trace",
                "nbt", "inv", "winv", "fields", "methods", "regdump",
                "stackname", "cursorstate", "cursorslot", "shot", "ltverify"
            )));

    private static Map<String, Handler> handlers() {
        Map<String, Handler> m = new HashMap<String, Handler>();
        m.put("ping", req -> ok());
        m.put("pos", req -> Mc.posJson());
        m.put("block", req -> Actions.block(
            (int) rn(req, "x"), (int) rn(req, "y"), (int) rn(req, "z")));
        m.put("guibtn", req -> Actions.guibtn(rs(req, "label")));
        m.put("fields", req -> Actions.fields(rs(req, "class")));
        m.put("methods", req -> Actions.methods(rs(req, "class")));
        m.put("rawkey", req -> Actions.rawkey(
            (int) rn(req, "code"), rb(req, "down")));
        m.put("close", req -> Actions.close());
        m.put("keybd", req -> Actions.keybd(
            (int) rn(req, "code"), rb(req, "down")));
        m.put("trace", req -> Actions.trace());
        m.put("nopause", req -> Actions.nopause());
        m.put("cursor", req -> Actions.cursor(
            (int) rn(req, "x"), (int) rn(req, "y")));
        m.put("cursordelta", req -> Actions.cursordelta(
            (int) rn(req, "dx"), (int) rn(req, "dy")));
        m.put("cursoroff", req -> Actions.cursoroff());
        m.put("cursorhover", req -> Actions.cursorhover(
            (int) rn(req, "ticks")));
        m.put("cursorclick", req -> Actions.cursorclick(
            (int) rn(req, "button")));
        m.put("cursorstate", req -> Actions.cursorstate());
        m.put("cursorslot", req -> Actions.cursorslot());
        m.put("winv", req -> Actions.winv());
        m.put("shot", req -> Actions.shot(rb(req, "temp")));
        m.put("regdump", req -> Actions.regdump());
        m.put("stackname", req -> Actions.stackname(
            (int) rn(req, "slot")));
        m.put("cmd", req -> Actions.cmd(
            rs(req, "text"),
            hasVal(req, "timeoutMs") ? (long) rn(req, "timeoutMs") : 60_000L));
        m.put("state", req -> Actions.state(hasVal(req, "shot") && rb(req, "shot")));
        m.put("join", req -> Actions.join(
            rs(req, "world"),
            hasVal(req, "recreate") ? Boolean.valueOf(rb(req, "recreate")) : null));
        m.put("look", req -> Actions.look(req));
        m.put("lookunlock", req -> Actions.lookunlock());
        m.put("click", req -> Actions.click(req));
        m.put("nbt", req -> Actions.nbt(req));
        m.put("inv", req -> NbtOps.invSummary());
        m.put("give", req -> NbtOps.giveItem(
            rs(req, "item"),
            hasVal(req, "count") ? (int) rn(req, "count") : 1,
            (int) rn(req, "meta"),
            rs(req, "nbt")));
        m.put("take", req -> NbtOps.takeItem(
            rs(req, "item"),
            hasVal(req, "slot") ? (int) rn(req, "slot") : -1,
            hasVal(req, "count") ? (int) rn(req, "count") : -1,
            hasVal(req, "meta") ? (int) rn(req, "meta") : -1));
        m.put("reset", req -> hasVal(req, "recreate") && rb(req, "recreate")
            ? NbtOps.resetRecreate(rs(req, "world"))
            : NbtOps.resetInPlace((int) rn(req, "radius")));
        m.put("zscheck", req -> ZsCheck.run(
            rs(req, "loader"),
            !hasVal(req, "mixins") || rb(req, "mixins"),
            !hasVal(req, "modloaded") || rb(req, "modloaded")));
        m.put("perf", req -> PerfMonitor.handle(req));
        m.put("studio", req -> StudioOps.handle(req));
        m.put("ltdump", req -> LittleTilesOps.dump(req));
        m.put("ltverify", req -> LittleTilesOps.verify(req));
        return java.util.Collections.unmodifiableMap(m);
    }

    private String dispatch(String line) throws Exception {
        JsonObject req = new JsonParser().parse(line).getAsJsonObject();
        String cmd = rs(req, "cmd");
        Handler h = HANDLERS.get(cmd);
        if (h == null) {
            return GSON.toJson(err("unknown cmd"));
        }
        if (!READ_ONLY_CMDS.contains(cmd)) {
            AgentMod.activateAutomation("socket:" + cmd);
        }
        long t0 = System.nanoTime();
        boolean trackPerf = "cmd".equals(cmd) || "zscheck".equals(cmd)
            || "join".equals(cmd) || "reset".equals(cmd) || "regdump".equals(cmd)
            || "studio".equals(cmd) || "ltdump".equals(cmd) || "ltverify".equals(cmd);
        PerfMonitor.Snap perfBefore = trackPerf ? PerfMonitor.mark() : null;
        try {
            JsonElement res = h.run(req);
            long ms = (System.nanoTime() - t0) / 1_000_000L;
            JsonObject perf = perfDelta(perfBefore);
            if (perf != null && res instanceof JsonObject) {
                ((JsonObject) res).add("perf", perf);
            }
            boolean okRes = res != null && res.isJsonObject()
                && (!res.getAsJsonObject().has("ok") || res.getAsJsonObject().get("ok").getAsBoolean());
            if ((!"ping".equals(cmd) && !"state".equals(cmd)) || !okRes) {
                JsonObject entry = new JsonObject();
                entry.addProperty("cmd", cmd);
                entry.addProperty("ok", okRes);
                entry.addProperty("ms", ms);
                if (!"state".equals(cmd)) {
                    JsonObject argsCopy = new JsonObject();
                    for (Map.Entry<String, JsonElement> ev : req.entrySet()) {
                        String k = ev.getKey();
                        if ("cmd".equals(k)) {
                            continue;
                        }
                        if (("studio".equals(cmd) && ("structure".equals(k) || "blocks".equals(k) || "lt".equals(k)))
                            || ("ltverify".equals(cmd) && "snbt".equals(k))) {
                            argsCopy.addProperty(k, "<omitted>");
                            continue;
                        }
                        argsCopy.add(k, ev.getValue());
                    }
                    if (argsCopy.size() > 0) {
                        entry.add("args", argsCopy);
                    }
                }
                if (!okRes && res != null && res.isJsonObject() && res.getAsJsonObject().has("err")) {
                    entry.add("err", res.getAsJsonObject().get("err"));
                }
                if (perf != null) {
                    entry.add("perf", perf);
                }
                AgentLog.log("socket", entry);
            }
            return GSON.toJson(res);
        } catch (Throwable e) {
            long ms = (System.nanoTime() - t0) / 1_000_000L;
            String errMsg = e.getMessage() != null && !e.getMessage().isEmpty()
                ? e.getMessage()
                : String.valueOf(e);
            JsonObject entry = new JsonObject();
            entry.addProperty("cmd", cmd);
            entry.addProperty("ok", false);
            entry.addProperty("ms", ms);
            entry.addProperty("err", errMsg);
            JsonObject perf = perfDelta(perfBefore);
            if (perf != null) {
                entry.add("perf", perf);
            }
            AgentLog.log("socket", entry);
            return GSON.toJson(err(errMsg));
        }
    }

    private static JsonObject perfDelta(PerfMonitor.Snap before) {
        if (before == null) {
            return null;
        }
        try {
            return PerfMonitor.commandDelta(before, PerfMonitor.mark());
        } catch (Throwable ignored) {
            return null;
        }
    }
}
