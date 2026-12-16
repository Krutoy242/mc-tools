package com.e2ee.agent;

import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.function.Consumer;

/**
 * Pure-reflection bridge to Baritone (baritone-standalone-forge-1.2.15).
 * Zero compile-time Baritone dependencies so e2ee-agent compiles without Baritone
 * on the classpath and degrades cleanly when Baritone is absent in reduced boots.
 *
 * All ProGuard-overloaded lookups are disambiguated strictly by parameter types,
 * return/field type, modifiers, and (where identical signatures collide) verified names.
 */
final class BaritoneBridge {
    private BaritoneBridge() {
    }

    private static final Set<String> KNOWN_VERBS = Collections.unmodifiableSet(new HashSet<String>(Arrays.asList(
        "goto", "mine", "farm", "build", "follow", "tunnel", "explore", "explorefilter",
        "axis", "highway", "invert", "cancel", "stop", "forcecancel", "pause", "resume",
        "paused", "path", "repack", "reloadall", "saveall", "sel", "selection",
        "schematica", "litematica", "waypoints", "wp", "goal", "thisway", "surface",
        "top", "come", "eta", "proc", "find", "blacklist", "render", "set", "setting",
        "settings", "modified", "mod", "baritone", "modifiedsettings", "chests",
        "version", "help", "b"
    )));

    private static final Set<String> READ_ONLY_VERBS = Collections.unmodifiableSet(new HashSet<String>(Arrays.asList(
        "help", "?", "eta", "proc", "find", "chests",
        "version", "paused", "modified", "mod", "baritone", "modifiedsettings",
        "set", "setting", "settings", "gc", "render"
    )));

    private static final Set<String> META_VERBS = Collections.unmodifiableSet(new HashSet<String>(Arrays.asList(
        "version", "help", "?", "set", "setting", "settings",
        "modified", "mod", "baritone", "modifiedsettings"
    )));

    private static volatile boolean resolved = false;
    private static volatile boolean available = false;
    private static volatile String initError = null;
    private static volatile boolean listenerRegistered = false;
    private static volatile String lastPathEvent = null;
    private static volatile long pathEventSeq = 0L;
    private static final Object EVENT_LOCK = new Object();
    private static volatile JsonObject cachedStatus = null;

    private static Method mGetProvider;
    private static Method mGetSettings;
    private static Method mGetPrimary;
    private static Method mGetCmdMgr;
    private static Method mGetPathingBehavior;
    private static Method mGetPathingCtrl;
    private static Method mGetEventHandler;
    private static Method mRegisterEventListener;
    private static Method mGetCommand;
    private static Method mExpandCmd;
    private static Method mTupleFirst;
    private static Method mTupleSecond;
    private static Constructor<?> ctorArgConsumer;
    private static Method mCmdExecute;
    private static Class<?> clsAy;
    private static Class<?> clsAx;
    private static Class<?> clsEventListener;
    private static Class<?> clsPathEvent;
    private static Method mIsPathing;
    private static Method mMostRecentInControl;
    private static Method mMostRecentCommand;
    private static Field fCtrlProcesses;
    private static Method mProcIsActive;
    private static Method mProcDisplayName;
    private static Field fCmdGoal;
    private static Field fSettingsLogger;
    private static Field fSettingsByLower;
    private static Field fSettingValue;
    private static Field fSettingName;

    private static Class<?> clsNoInit(String name) throws ClassNotFoundException {
        return Class.forName(name, false, BaritoneBridge.class.getClassLoader());
    }

    private static synchronized void ensureResolved() {
        if (resolved) {
            return;
        }
        resolved = true;
        try {
            Class<?> clsProviderIf;
            try {
                clsProviderIf = clsNoInit("baritone.api.IBaritoneProvider");
            } catch (ClassNotFoundException ignored) {
                available = false;
                return;
            }
            Class<?> clsApi = clsNoInit("baritone.c");
            Class<?> clsSettings = clsNoInit("baritone.e");
            Class<?> clsBaritone = clsNoInit("baritone.d");
            Class<?> clsCmdMgrIf = clsNoInit("baritone.ba");
            Class<?> clsCmdMgrImpl = clsNoInit("baritone.hg");
            Class<?> clsCmd = clsNoInit("baritone.u");
            Class<?> clsArgConsumer = clsNoInit("baritone.x");
            Class<?> clsFk = clsNoInit("baritone.fk");
            Class<?> clsPathBehavior = clsNoInit("baritone.h");
            Class<?> clsPathCtrlIf = clsNoInit("baritone.bv");
            Class<?> clsPathCtrlImpl = clsNoInit("baritone.la");
            Class<?> clsEventBus = clsNoInit("baritone.bs");
            Class<?> clsListenerBase = clsNoInit("baritone.bt");
            Class<?> clsProcess = clsNoInit("baritone.cm");
            Class<?> clsPathCmd = clsNoInit("baritone.cu");
            Class<?> clsGoal = clsNoInit("baritone.bw");
            Class<?> clsSetting = clsNoInit("baritone.f");
            Class<?> clsTuple = clsNoInit("net.minecraft.util.Tuple");
            clsAy = clsNoInit("baritone.ay");
            clsAx = clsNoInit("baritone.ax");
            clsEventListener = clsNoInit("baritone.br");
            clsPathEvent = clsNoInit("baritone.bg");

            mGetProvider = findStatic0(clsApi, clsProviderIf);
            mGetSettings = findStatic0(clsApi, clsSettings);
            mGetPrimary = findMethod0(clsProviderIf, clsBaritone, null);
            mGetCmdMgr = findMethod0(clsBaritone, clsCmdMgrIf, null);
            mGetPathingBehavior = findMethod0(clsBaritone, clsPathBehavior, null);
            mGetPathingCtrl = findMethod0(clsBaritone, clsPathCtrlIf, null);
            mGetEventHandler = findMethod0(clsBaritone, clsEventBus, null);
            mRegisterEventListener = findMethod1(clsEventBus, clsListenerBase, void.class);
            mGetCommand = findMethod1(clsCmdMgrIf, String.class, clsCmd);

            for (Method m : clsCmdMgrImpl.getDeclaredMethods()) {
                if (Modifier.isStatic(m.getModifiers())
                    && m.getParameterTypes().length == 1
                    && m.getParameterTypes()[0] == String.class
                    && clsTuple.isAssignableFrom(m.getReturnType())) {
                    m.setAccessible(true);
                    mExpandCmd = m;
                    break;
                }
            }
            mTupleFirst = clsTuple.getMethod("func_76341_a");
            mTupleSecond = clsTuple.getMethod("func_76340_b");
            ctorArgConsumer = clsFk.getConstructor(clsCmdMgrIf, List.class);
            mCmdExecute = findMethod2(clsCmd, String.class, clsArgConsumer, void.class);

            // baritone.h has boolean a() (isPathing), b() (hasPath), c() (cancelEverything! NEVER call).
            mIsPathing = findMethod0(clsPathBehavior, boolean.class, "a");
            // baritone.bv has Optional a() (mostRecentInControl) and Optional b() (mostRecentCommand).
            mMostRecentInControl = findMethod0(clsPathCtrlIf, Optional.class, "a");
            mMostRecentCommand = findMethod0(clsPathCtrlIf, Optional.class, "b");
            fCtrlProcesses = findFieldByType(clsPathCtrlImpl, HashSet.class, false);

            // baritone.cm has boolean a() (isActive), void a() (onLostControl), String a() (displayName).
            mProcIsActive = findMethod0(clsProcess, boolean.class, "a");
            mProcDisplayName = findMethod0(clsProcess, String.class, "a");
            fCmdGoal = findFieldByType(clsPathCmd, clsGoal, false);

            fSettingsLogger = clsSettings.getField("logger");
            fSettingsByLower = clsSettings.getField("byLowerName");
            fSettingValue = findNonFinalObjectField(clsSetting);
            fSettingName = findFieldByType(clsSetting, String.class, false);

            if (mGetProvider == null || mGetSettings == null || mGetPrimary == null
                || mGetCmdMgr == null || mGetPathingBehavior == null || mGetPathingCtrl == null
                || mGetEventHandler == null || mRegisterEventListener == null
                || mGetCommand == null || mExpandCmd == null || mCmdExecute == null
                || mIsPathing == null || mMostRecentInControl == null || mMostRecentCommand == null
                || fCtrlProcesses == null || mProcIsActive == null || mProcDisplayName == null
                || fCmdGoal == null || fSettingValue == null || fSettingName == null) {
                initError = "Baritone reflection signature mismatch";
                AgentMod.LOG.warn("E2EE-AGENT BaritoneBridge: " + initError);
                available = false;
                return;
            }
            available = true;
        } catch (Throwable t) {
            initError = String.valueOf(t);
            AgentMod.LOG.warn("E2EE-AGENT BaritoneBridge init failed: " + t);
            available = false;
        }
    }

    private static synchronized void ensurePathListener(Object baritone) {
        if (listenerRegistered || !AgentMod.isAutomationActive()
            || mGetEventHandler == null || mRegisterEventListener == null
            || clsEventListener == null || clsPathEvent == null) {
            return;
        }
        try {
            Object bus = mGetEventHandler.invoke(baritone);
            if (bus == null) {
                return;
            }
            Object proxy = Proxy.newProxyInstance(
                BaritoneBridge.class.getClassLoader(),
                new Class<?>[] {clsEventListener},
                new InvocationHandler() {
                    @Override
                    public Object invoke(Object p, Method m, Object[] args) {
                        String name = m.getName();
                        Class<?> ret = m.getReturnType();
                        if ("equals".equals(name) && args != null && args.length == 1) {
                            return Boolean.valueOf(p == args[0]);
                        }
                        if ("hashCode".equals(name) && (args == null || args.length == 0)) {
                            return Integer.valueOf(System.identityHashCode(p));
                        }
                        if ("toString".equals(name) && (args == null || args.length == 0)) {
                            return "e2ee-agent-baritone-listener";
                        }
                        if (args != null && args.length == 1 && args[0] != null
                            && clsPathEvent.isInstance(args[0])) {
                            String ev = ((Enum<?>) args[0]).name();
                            synchronized (EVENT_LOCK) {
                                if ("CANCELED".equals(ev)
                                    && ("AT_GOAL".equals(lastPathEvent) || "CALC_FAILED".equals(lastPathEvent))) {
                                    return null;
                                }
                                lastPathEvent = ev;
                                pathEventSeq++;
                            }
                        }
                        if (ret == boolean.class) {
                            return Boolean.FALSE;
                        }
                        if (ret.isPrimitive() && ret != void.class) {
                            return ret == double.class ? Double.valueOf(0.0)
                                : ret == float.class ? Float.valueOf(0.0f) : Integer.valueOf(0);
                        }
                        return null;
                    }
                });
            mRegisterEventListener.invoke(bus, proxy);
            listenerRegistered = true;
        } catch (Throwable t) {
            AgentMod.LOG.warn("E2EE-AGENT BaritoneBridge listener failed: " + t);
        }
    }

    private static Method findStatic0(Class<?> owner, Class<?> ret) {
        for (Method m : owner.getDeclaredMethods()) {
            if (Modifier.isStatic(m.getModifiers())
                && m.getParameterTypes().length == 0
                && m.getReturnType() == ret) {
                m.setAccessible(true);
                return m;
            }
        }
        return null;
    }

    private static Method findMethod0(Class<?> owner, Class<?> ret, String exactName) {
        for (Method m : owner.getDeclaredMethods()) {
            if (!Modifier.isStatic(m.getModifiers())
                && m.getParameterTypes().length == 0
                && m.getReturnType() == ret
                && (exactName == null || exactName.equals(m.getName()))) {
                m.setAccessible(true);
                return m;
            }
        }
        return null;
    }

    private static Method findMethod1(Class<?> owner, Class<?> p0, Class<?> ret) {
        for (Method m : owner.getDeclaredMethods()) {
            Class<?>[] ps = m.getParameterTypes();
            if (!Modifier.isStatic(m.getModifiers())
                && ps.length == 1 && ps[0] == p0
                && m.getReturnType() == ret) {
                m.setAccessible(true);
                return m;
            }
        }
        return null;
    }

    private static Method findMethod2(Class<?> owner, Class<?> p0, Class<?> p1, Class<?> ret) {
        for (Method m : owner.getDeclaredMethods()) {
            Class<?>[] ps = m.getParameterTypes();
            if (!Modifier.isStatic(m.getModifiers())
                && ps.length == 2 && ps[0] == p0 && ps[1] == p1
                && m.getReturnType() == ret) {
                m.setAccessible(true);
                return m;
            }
        }
        return null;
    }

    private static Field findFieldByType(Class<?> owner, Class<?> type, boolean requireFinal) {
        for (Field f : owner.getDeclaredFields()) {
            if (f.getType() == type && (!requireFinal || Modifier.isFinal(f.getModifiers()))) {
                f.setAccessible(true);
                return f;
            }
        }
        return null;
    }

    private static Field findNonFinalObjectField(Class<?> owner) {
        for (Field f : owner.getDeclaredFields()) {
            if (f.getType() == Object.class && !Modifier.isFinal(f.getModifiers())) {
                f.setAccessible(true);
                return f;
            }
        }
        return null;
    }

    private static Object primaryBaritone() throws Exception {
        Object provider = mGetProvider.invoke(null);
        return provider != null ? mGetPrimary.invoke(provider) : null;
    }

    static boolean isLoaded() {
        // Never initialize baritone.c before Minecraft.init() finishes (MixinMinecraft.postInit).
        if (!Telemetry.isFmlLoaded() || (Telemetry.lastRenderNanos == 0L && !Mc.isInWorldSafe())) {
            return false;
        }
        ensureResolved();
        if (!available) {
            return false;
        }
        try {
            return primaryBaritone() != null;
        } catch (Throwable t) {
            return false;
        }
    }

    static boolean isKnownBaritoneVerb(String verb) {
        return verb != null && KNOWN_VERBS.contains(verb.toLowerCase(Locale.ROOT));
    }

    static boolean hasCommand(String verb) {
        if (!isLoaded() || verb == null) {
            return false;
        }
        String key = verb.trim().toLowerCase(Locale.ROOT);
        if (key.isEmpty()) {
            return false;
        }
        try {
            Object baritone = primaryBaritone();
            Object cmdMgr = mGetCmdMgr.invoke(baritone);
            if (mGetCommand.invoke(cmdMgr, key) != null) {
                return true;
            }
            Object settings = mGetSettings.invoke(null);
            Map<?, ?> byLower = (Map<?, ?>) fSettingsByLower.get(settings);
            return byLower != null && !"logger".equals(key) && byLower.containsKey(key);
        } catch (Throwable t) {
            return false;
        }
    }

    private static void appendEventFields(JsonObject o) {
        String ev;
        long seq;
        synchronized (EVENT_LOCK) {
            ev = lastPathEvent;
            seq = pathEventSeq;
        }
        if (ev != null) {
            o.addProperty("lastEvent", ev);
        } else {
            o.add("lastEvent", JsonNull.INSTANCE);
        }
        o.addProperty("eventSeq", seq);
    }

    private static JsonObject inertStatusJson() {
        JsonObject o = new JsonObject();
        o.addProperty("loaded", isLoaded());
        o.addProperty("active", false);
        o.addProperty("pathing", false);
        o.add("process", JsonNull.INSTANCE);
        o.add("goal", JsonNull.INSTANCE);
        appendEventFields(o);
        if (initError != null) {
            o.addProperty("initError", initError);
        }
        return o;
    }

    static JsonObject cachedOrInertStatusJson() {
        if (!Mc.isInWorldSafe()) {
            cachedStatus = null;
            return inertStatusJson();
        }
        JsonObject c = cachedStatus;
        if (c != null) {
            return c;
        }
        return inertStatusJson();
    }

    /** Must be called on the client thread (or when !Mc.isInWorldSafe()). */
    static JsonObject statusJson() {
        if (!isLoaded() || !Mc.isInWorldSafe()) {
            cachedStatus = null;
            return inertStatusJson();
        }
        JsonObject o = new JsonObject();
        o.addProperty("loaded", true);
        try {
            Object baritone = primaryBaritone();
            Object pb = mGetPathingBehavior.invoke(baritone);
            Object pcm = mGetPathingCtrl.invoke(baritone);
            boolean pathing = Boolean.TRUE.equals(mIsPathing.invoke(pb));
            boolean anyActive = pathing;
            if (!anyActive && fCtrlProcesses != null) {
                HashSet<?> procs = (HashSet<?>) fCtrlProcesses.get(pcm);
                if (procs != null) {
                    for (Object p : procs.toArray()) {
                        if (p != null && Boolean.TRUE.equals(mProcIsActive.invoke(p))) {
                            anyActive = true;
                            break;
                        }
                    }
                }
            }
            String processName = null;
            Optional<?> inControl = (Optional<?>) mMostRecentInControl.invoke(pcm);
            if (inControl != null && inControl.isPresent()) {
                Object proc = inControl.get();
                if (Boolean.TRUE.equals(mProcIsActive.invoke(proc))) {
                    processName = String.valueOf(mProcDisplayName.invoke(proc));
                    anyActive = true;
                }
            }
            String goalStr = null;
            if (anyActive) {
                Optional<?> lastCmd = (Optional<?>) mMostRecentCommand.invoke(pcm);
                if (lastCmd != null && lastCmd.isPresent()) {
                    Object goal = fCmdGoal.get(lastCmd.get());
                    if (goal != null) {
                        goalStr = String.valueOf(goal);
                    }
                }
            }
            o.addProperty("active", anyActive);
            o.addProperty("pathing", pathing);
            if (processName != null) {
                o.addProperty("process", processName);
            } else {
                o.add("process", JsonNull.INSTANCE);
            }
            if (goalStr != null) {
                o.addProperty("goal", goalStr);
            } else {
                o.add("goal", JsonNull.INSTANCE);
            }
            appendEventFields(o);
        } catch (Throwable t) {
            o.addProperty("active", false);
            o.addProperty("pathing", false);
            o.add("process", JsonNull.INSTANCE);
            o.add("goal", JsonNull.INSTANCE);
            appendEventFields(o);
        }
        cachedStatus = o;
        return o;
    }

    static boolean isActiveSafe() {
        try {
            JsonObject s = statusJson();
            return s.has("active") && s.get("active").getAsBoolean();
        } catch (Throwable t) {
            return false;
        }
    }

    @SuppressWarnings("unchecked")
    static JsonObject execute(final String rawCommand) throws Exception {
        if (!isLoaded()) {
            String errMsg = initError != null ? ("baritone init error: " + initError) : "baritone not loaded";
            JsonObject err = SocketServer.err(errMsg);
            err.addProperty("engine", "baritone");
            return err;
        }
        final String trimmed = rawCommand == null ? "" : rawCommand.trim();
        if (trimmed.isEmpty()) {
            JsonObject err = SocketServer.err("empty baritone command");
            err.addProperty("engine", "baritone");
            return err;
        }
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object baritone = primaryBaritone();
                if (baritone == null) {
                    JsonObject err = SocketServer.err("baritone not loaded");
                    err.addProperty("engine", "baritone");
                    return err;
                }
                ensurePathListener(baritone);
                Object cmdMgr = mGetCmdMgr.invoke(baritone);
                Object settings = mGetSettings.invoke(null);
                Object tuple = mExpandCmd.invoke(null, trimmed);
                String label = String.valueOf(mTupleFirst.invoke(tuple));
                List<?> argsList = (List<?>) mTupleSecond.invoke(tuple);
                String lowerLabel = label.toLowerCase(Locale.ROOT);
                Object cmdObj = mGetCommand.invoke(cmdMgr, lowerLabel);

                // Match baritone.fc bare-setting shortcut (e.g. `allowBreak false` -> `set allowBreak false`).
                if (cmdObj == null && !"logger".equals(lowerLabel)) {
                    Map<?, ?> byLower = (Map<?, ?>) fSettingsByLower.get(settings);
                    Object settingObj = byLower != null ? byLower.get(lowerLabel) : null;
                    if (settingObj != null) {
                        String canonical = String.valueOf(fSettingName.get(settingObj));
                        String rest = trimmed.length() > label.length()
                            ? trimmed.substring(label.length()).trim()
                            : "";
                        String rewritten = rest.isEmpty()
                            ? ("set " + canonical)
                            : ("set " + canonical + " " + rest);
                        tuple = mExpandCmd.invoke(null, rewritten);
                        label = String.valueOf(mTupleFirst.invoke(tuple));
                        argsList = (List<?>) mTupleSecond.invoke(tuple);
                        lowerLabel = label.toLowerCase(Locale.ROOT);
                        cmdObj = mGetCommand.invoke(cmdMgr, lowerLabel);
                    }
                }

                if (cmdObj == null) {
                    JsonObject err = SocketServer.err("unknown baritone command: " + label);
                    err.addProperty("engine", "baritone");
                    err.addProperty("output", "Unknown Baritone command: " + label);
                    return err;
                }

                if (!META_VERBS.contains(lowerLabel) && !Mc.isInWorldSafe()) {
                    JsonObject err = SocketServer.err("no world");
                    err.addProperty("engine", "baritone");
                    return err;
                }

                boolean isReadOnly = READ_ONLY_VERBS.contains(lowerLabel);
                if (!isReadOnly) {
                    LookHold.unlock();
                    RawHold.clearAll();
                    synchronized (EVENT_LOCK) {
                        lastPathEvent = null;
                    }
                }

                Object argConsumer = ctorArgConsumer.newInstance(cmdMgr, argsList);
                Object loggerSetting = fSettingsLogger.get(settings);
                final Consumer<Object> origLogger = (Consumer<Object>) fSettingValue.get(loggerSetting);
                final Thread execThread = Thread.currentThread();
                final List<String> lines = new ArrayList<String>();
                final boolean[] capturing = new boolean[] {true};
                Consumer<Object> capture = new Consumer<Object>() {
                    @Override
                    public void accept(Object component) {
                        if (component != null && Thread.currentThread() == execThread) {
                            String line = Actions.unformatted(component);
                            if (line != null && !line.isEmpty()) {
                                synchronized (lines) {
                                    if (capturing[0]) {
                                        lines.add(line);
                                    }
                                }
                            }
                        }
                        if (origLogger != null) {
                            origLogger.accept(component);
                        }
                    }
                };

                String errMessage = null;
                fSettingValue.set(loggerSetting, capture);
                try {
                    mCmdExecute.invoke(cmdObj, label, argConsumer);
                } catch (InvocationTargetException ite) {
                    Throwable cause = ite.getCause() != null ? ite.getCause() : ite;
                    if (clsAy != null && clsAy.isInstance(cause)) {
                        String msg = cause.getMessage();
                        if ((msg == null || msg.isEmpty()) && clsAx != null && clsAx.isInstance(cause) && cause.getCause() != null) {
                            msg = cause.getCause().toString();
                        }
                        errMessage = (msg != null && !msg.isEmpty()) ? msg : cause.toString();
                    } else {
                        errMessage = cause.toString();
                    }
                } finally {
                    synchronized (lines) {
                        capturing[0] = false;
                    }
                    fSettingValue.set(loggerSetting, origLogger);
                }

                String joined;
                synchronized (lines) {
                    joined = joinLines(lines);
                }
                if (errMessage != null) {
                    JsonObject err = SocketServer.err(errMessage);
                    err.addProperty("engine", "baritone");
                    err.addProperty("success", 0);
                    String fullOut = joined.isEmpty()
                        ? errMessage
                        : (joined.contains(errMessage) ? joined : joined + "\n" + errMessage);
                    err.addProperty("output", fullOut);
                    err.add("baritone", statusJson());
                    return err;
                }

                JsonObject ok = SocketServer.ok();
                ok.addProperty("engine", "baritone");
                ok.addProperty("success", 1);
                ok.addProperty("output", joined);
                ok.add("baritone", statusJson());
                return ok;
            }
        }, 15_000L);
    }

    private static String joinLines(List<String> lines) {
        if (lines.isEmpty()) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < lines.size(); i++) {
            if (i > 0) {
                sb.append('\n');
            }
            sb.append(lines.get(i));
        }
        return sb.toString();
    }
}
