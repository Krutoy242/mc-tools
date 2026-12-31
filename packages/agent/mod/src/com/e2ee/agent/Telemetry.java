package com.e2ee.agent;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.awt.image.BufferedImage;
import java.io.File;
import java.io.RandomAccessFile;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import javax.imageio.ImageIO;
import net.minecraftforge.client.event.GuiOpenEvent;
import net.minecraftforge.client.event.GuiScreenEvent;
import net.minecraftforge.fml.common.Loader;
import net.minecraftforge.fml.common.LoaderState;
import net.minecraftforge.fml.common.ObfuscationReflectionHelper;
import net.minecraftforge.fml.common.eventhandler.SubscribeEvent;
import net.minecraftforge.fml.common.gameevent.TickEvent;

/**
 * Lock-free client telemetry, 2-second world settle readiness tracking,
 * modal-safe GuiConfirmation handling, tick-stall watchdog, and render-hook
 * opt-in screenshot capture.
 */
final class Telemetry {
    private static final Pattern TEST_WORLD_RE = Pattern.compile("^TEST_.*", Pattern.CASE_INSENSITIVE);
    private static final long TICK_STALL_NANOS = 2_000_000_000L;
    private static final long RENDER_STALL_NANOS = 2_000_000_000L;
    static final long WORLD_SETTLE_NANOS = 2_000_000_000L;
    private static final long SHOT_CACHE_MS = 500L;
    private static final long SHOT_TIMEOUT_MS = 1500L;
    private static final int MAX_CONFIRM_NOTICES = 8;

    static volatile long clientTicks = 0L;
    static volatile long lastTickNanos = 0L;
    static volatile long lastRenderNanos = 0L;
    static volatile long worldReadySinceNanos = 0L;
    static volatile long lastScreenSinceNanos = System.nanoTime();
    static volatile String lastScreen = "none";
    static volatile List<String> lastButtons = new ArrayList<String>();
    static volatile boolean lastVisible = true;
    static volatile boolean lastActive = false;
    static volatile boolean lastIconified = false;
    static volatile boolean lastGrabbed = false;
    static volatile String lastModalNotice = null;
    static volatile Object dismissedModalScreen = null;
    static volatile long lastShotAtMs = 0L;
    static volatile String lastShotPath = null;

    private static final List<String> AUTO_CONFIRM_NOTICES = new ArrayList<String>();
    private static final Object SCREEN_LOCK = new Object();
    private static final Object SHOT_IO_LOCK = new Object();

    private static final AtomicReference<CompletableFuture<BufferedImage>> PENDING_SHOT =
        new AtomicReference<CompletableFuture<BufferedImage>>(null);

    private static volatile boolean tickStalled = false;
    private static volatile boolean clientStallLogged = false;
    private static volatile boolean watchdogStarted = false;
    private static volatile long lastPerfLogNanos = 0L;
    private static volatile long cachedCtLogOffset = -1L;
    private static volatile long cachedCtLogFileLen = -1L;
    private static volatile long cachedCtLogMtime = -1L;
    private static volatile long cachedCtLogHeadHash = 0L;
    private static volatile int cachedCtLogErrors = 0;
    private static volatile int cachedCtLogWarnings = 0;

    // Cached reflection handles (resolved once on Client thread).
    private static Method dispIsCreated;
    private static Method dispIsVisible;
    private static Method dispIsActive;
    private static Method dispGetWidth;
    private static Method dispGetHeight;
    private static Method dispGetWindow;
    private static Method glfwGetWindowAttrib;
    private static Field dispWindowHandleField;
    private static Method mouseIsGrabbed;
    private static Method createScreenshotMethod;
    private static boolean lwjglMethodsResolved = false;
    private static boolean glfwWarned = false;

    static synchronized void startWatchdog() {
        if (watchdogStarted) {
            return;
        }
        watchdogStarted = true;
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                watchLoop();
            }
        }, "e2ee-agent-watchdog");
        t.setDaemon(true);
        t.start();
    }

    private static void watchLoop() {
        for (;;) {
            try {
                Thread.sleep(1000L);
                String cur = Mc.screenNameSafe();
                if (!cur.equals(lastScreen)) {
                    onScreenChanged(cur, null);
                }
                boolean inWorld = Mc.isInWorldSafe();
                boolean paused = Mc.isGamePausedSafe();
                long last = lastTickNanos;
                long tickAgeMs = lastTickAgeMs();
                long renderAgeMs = lastRenderAgeMs();
                boolean clientFrozenNow = isFmlLoaded() && tickAgeMs >= 30_000L && renderAgeMs >= 30_000L;
                if (clientFrozenNow && !clientStallLogged) {
                    clientStallLogged = true;
                    if (AgentMod.isAutomationActive()) {
                        JsonObject o = new JsonObject();
                        o.addProperty("screen", cur);
                        o.addProperty("lastTickAgeMs", tickAgeMs);
                        o.addProperty("lastRenderAgeMs", renderAgeMs);
                        o.addProperty("screenAgeMs", screenAgeMs());
                        String[] ct = clientThreadSnapshot();
                        if (ct != null) {
                            o.addProperty("clientThreadState", ct[0]);
                            o.addProperty("clientThreadStack", ct[1]);
                        }
                        addPerf(o);
                        AgentLog.log("client_thread_stall", o);
                    }
                } else if (!clientFrozenNow && clientStallLogged) {
                    clientStallLogged = false;
                }
                boolean stalledNow = inWorld && !paused && last > 0 && (System.nanoTime() - last) > TICK_STALL_NANOS;
                if (stalledNow && !tickStalled) {
                    tickStalled = true;
                    worldReadySinceNanos = 0L;
                    if (AgentMod.isAutomationActive()) {
                        JsonObject o = new JsonObject();
                        o.addProperty("screen", cur);
                        o.addProperty("silentMs", (System.nanoTime() - last) / 1_000_000L);
                        addPerf(o);
                        AgentLog.log("tick_stall", o);
                        lastPerfLogNanos = System.nanoTime();
                    }
                } else if (!stalledNow && tickStalled) {
                    tickStalled = false;
                    if (AgentMod.isAutomationActive()) {
                        JsonObject o = new JsonObject();
                        o.addProperty("screen", cur);
                        addPerf(o);
                        AgentLog.log("tick_resume", o);
                        lastPerfLogNanos = System.nanoTime();
                    }
                } else if (AgentMod.isAutomationActive()
                    && (lastPerfLogNanos == 0L || System.nanoTime() - lastPerfLogNanos >= 30_000_000_000L)) {
                    lastPerfLogNanos = System.nanoTime();
                    JsonObject o = new JsonObject();
                    o.addProperty("screen", cur);
                    if (tickStalled) {
                        o.addProperty("stalled", true);
                    }
                    addPerf(o);
                    AgentLog.log("perf", o);
                }
            } catch (InterruptedException ie) {
                return;
            } catch (Throwable ignored) {
            }
        }
    }

    private static void addPerf(JsonObject o) {
        try {
            o.add("perf", PerfMonitor.heartbeatSnapshot());
        } catch (Throwable ignored) {
        }
    }

    @SubscribeEvent
    public void onClientTick(TickEvent.ClientTickEvent e) {
        if (e.phase != TickEvent.Phase.START) {
            return;
        }
        clientTicks++;
        long now = System.nanoTime();
        lastTickNanos = now;
        Mc.drainModalQueue();
        if (!AgentMod.isAutomationActive()) {
            updateWorldSettleTimer(now, Mc.screenNameSafe());
            return;
        }
        refreshWindowFlags();
        Object screenObj = Mc.currentScreenSafe();
        String cur = simpleClassName(screenObj);
        if (!cur.equals(lastScreen)) {
            onScreenChanged(cur, readButtonsSafe(screenObj));
        }
        if ("none".equals(cur)) {
            lastModalNotice = null;
        }
        updateWorldSettleTimer(now, cur);
    }

    private static boolean isClientPlayerAliveSafe() {
        try {
            Object p = Mc.player();
            if (p == null) {
                return false;
            }
            float hp = ((Number) p.getClass().getMethod("func_110143_aJ").invoke(p)).floatValue();
            return hp > 0.0f;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean isIntegratedServerAlive(Object srv) {
        if (srv == null) {
            return true;
        }
        try {
            Boolean stopped = (Boolean) srv.getClass().getMethod("func_71241_aa").invoke(srv); // isServerStopped
            return !Boolean.TRUE.equals(stopped);
        } catch (Throwable ignored) {
            return true;
        }
    }

    private static void updateWorldSettleTimer(long now, String screen) {
        boolean inWorld = Mc.isInWorldSafe();
        boolean paused = Mc.isGamePausedSafe();
        boolean loading = "GuiDownloadTerrain".equals(screen)
            || "GuiScreenWorking".equals(screen)
            || "GuiConnecting".equals(screen)
            || "GuiConfirmation".equals(screen)
            || "GuiNotification".equals(screen)
            || "GuiDisconnected".equals(screen)
            || "GuiGameOver".equals(screen)
            || isFatalScreen(screen);
        Object srv = Mc.integratedServerSafe();
        if (inWorld && !paused && !loading && isClientPlayerAliveSafe()
            && isIntegratedServerAlive(srv) && AutoJoin.areTestRulesReady()) {
            if (worldReadySinceNanos == 0L) {
                worldReadySinceNanos = now;
            }
        } else {
            worldReadySinceNanos = 0L;
        }
    }

    static long worldSettleMs() {
        long since = worldReadySinceNanos;
        if (since <= 0L) {
            return 0L;
        }
        return Math.max(0L, (System.nanoTime() - since) / 1_000_000L);
    }

    static long lastTickAgeMs() {
        long last = lastTickNanos;
        if (last <= 0L) {
            return -1L;
        }
        return Math.max(0L, (System.nanoTime() - last) / 1_000_000L);
    }

    static long lastRenderAgeMs() {
        long last = lastRenderNanos;
        if (last <= 0L) {
            return -1L;
        }
        return Math.max(0L, (System.nanoTime() - last) / 1_000_000L);
    }

    static long screenAgeMs() {
        return Math.max(0L, (System.nanoTime() - lastScreenSinceNanos) / 1_000_000L);
    }

    /**
     * Best-effort state and top 20 frames of the Client thread when both tick and
     * render have been silent for >= 15s post-FML. Returns null during normal play.
     */
    static String[] clientThreadSnapshot() {
        long tickAge = lastTickAgeMs();
        long renderAge = lastRenderAgeMs();
        if (!isFmlLoaded() || tickAge < 15_000L || renderAge < 15_000L) {
            return null;
        }
        try {
            Thread t = Mc.clientThreadSafe();
            if (t == null) {
                return null;
            }
            String state = t.getState().name();
            StackTraceElement[] frames = t.getStackTrace();
            StringBuilder sb = new StringBuilder();
            sb.append('"').append(t.getName()).append("\" state=").append(state);
            int limit = Math.min(20, frames.length);
            for (int i = 0; i < limit; i++) {
                sb.append("\n\tat ").append(frames[i]);
            }
            return new String[] {state, sb.toString()};
        } catch (Throwable ignored) {
            return null;
        }
    }

    static String serverThreadStateSafe() {
        try {
            ThreadGroup g = Thread.currentThread().getThreadGroup();
            while (g != null && g.getParent() != null) {
                g = g.getParent();
            }
            if (g == null) {
                return null;
            }
            Thread[] threads = new Thread[Math.max(16, g.activeCount() * 2)];
            int n = g.enumerate(threads, true);
            for (int i = 0; i < n; i++) {
                Thread t = threads[i];
                if (t != null && "Server thread".equals(t.getName()) && t.isAlive()) {
                    return t.getState().name();
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    static boolean isFatalScreen(String screen) {
        if (screen == null) {
            return false;
        }
        // Same vocabulary as the reducer's FATAL_SCREEN_RE (monitor.ts): fatal
        // *screens* only. A bare "Error" substring also matched benign GUIs such
        // as a config-error notification, which must not veto auto-join. Matching
        // is case-insensitive so it agrees with the reducer's regex.
        String s = screen.toLowerCase();
        return s.contains("initerror")
            || s.contains("memoryerror")
            || s.contains("fatalerror")
            || s.contains("errorscreen")
            || s.contains("crashscreen")
            || s.contains("custommodloadingerror")
            || s.contains("modsmissing")
            || s.contains("missingmods")
            || s.contains("wrongminecraft")
            || s.contains("dupesfound")
            || s.contains("duplicatemods")
            || s.contains("sortingproblem")
            || s.contains("sortingexception");
    }

    static boolean isPlayerReadyNow(String screen, boolean inWorld, boolean paused, boolean ticking) {
        if (!inWorld || paused || !ticking || isFatalScreen(screen)) {
            return false;
        }
        if ("GuiGameOver".equals(screen)
            || "GuiDownloadTerrain".equals(screen)
            || "GuiScreenWorking".equals(screen)
            || "GuiConnecting".equals(screen)
            || "GuiConfirmation".equals(screen)
            || "GuiNotification".equals(screen)
            || "GuiDisconnected".equals(screen)) {
            return false;
        }
        if (!isClientPlayerAliveSafe() || !isIntegratedServerAlive(Mc.integratedServerSafe())
            || !AutoJoin.areTestRulesReady()) {
            return false;
        }
        return worldSettleMs() >= (WORLD_SETTLE_NANOS / 1_000_000L);
    }

    @SubscribeEvent
    public void onGuiOpen(GuiOpenEvent e) {
        if (!AgentMod.isAutomationActive()) {
            return;
        }
        Object gui;
        try {
            gui = e.getClass().getMethod("getGui").invoke(e);
        } catch (Exception ex) {
            return;
        }
        refreshWindowFlags();
        if (gui == null) {
            lastModalNotice = null;
            onScreenChanged("none", new ArrayList<String>());
            return;
        }
        String nextName = simpleClassName(gui);
        if (handleStartupQueryGui(e, gui)) {
            return;
        }
        if (!nextName.equals(lastScreen)) {
            onScreenChanged(nextName, null);
        }
    }

    @SubscribeEvent
    public void onInitGui(GuiScreenEvent.InitGuiEvent.Post e) {
        if (!AgentMod.isAutomationActive()) {
            return;
        }
        try {
            Object gui = e.getClass().getMethod("getGui").invoke(e);
            if (gui == null) {
                return;
            }
            String name = simpleClassName(gui);
            List<String> buttons = readButtonsSafe(gui);
            synchronized (SCREEN_LOCK) {
                lastButtons = buttons;
                if (!name.equals(lastScreen)) {
                    onScreenChangedLocked(name, buttons);
                } else if (!buttons.isEmpty()) {
                    JsonObject o = new JsonObject();
                    o.addProperty("screen", name);
                    JsonArray arr = new JsonArray();
                    for (int i = 0; i < buttons.size(); i++) {
                        arr.add(buttons.get(i));
                    }
                    o.add("buttons", arr);
                    AgentLog.log("screen_buttons", o);
                }
            }
        } catch (Throwable ignored) {
        }
    }

    @SubscribeEvent
    public void onDrawScreen(GuiScreenEvent.DrawScreenEvent.Post e) {
        Mc.drainModalQueue();
        lastRenderNanos = System.nanoTime();
        if (PENDING_SHOT.get() != null) {
            refreshWindowFlags();
            fulfillPendingShot();
        }
        if (!AgentMod.isAutomationActive()) {
            return;
        }
        refreshWindowFlags();
    }

    @SubscribeEvent
    public void onRenderTick(TickEvent.RenderTickEvent e) {
        if (e.phase != TickEvent.Phase.END) {
            return;
        }
        Mc.drainModalQueue();
        lastRenderNanos = System.nanoTime();
        if (PENDING_SHOT.get() != null) {
            refreshWindowFlags();
            fulfillPendingShot();
        }
        if (!AgentMod.isAutomationActive()) {
            return;
        }
        refreshWindowFlags();
    }

    private static void onScreenChanged(String to, List<String> buttons) {
        synchronized (SCREEN_LOCK) {
            onScreenChangedLocked(to, buttons);
        }
    }

    private static void onScreenChangedLocked(String to, List<String> buttons) {
        String from = lastScreen;
        if (to.equals(from)) {
            return;
        }
        lastScreen = to;
        lastScreenSinceNanos = System.nanoTime();
        lastButtons = buttons != null ? buttons : new ArrayList<String>();
        lastShotAtMs = 0L;
        if (!"GuiConfirmation".equals(to) && !"GuiNotification".equals(to)) {
            lastModalNotice = null;
        }
        if ("GuiMainMenu".equals(to) || "GuiCustom".equals(to) || "GuiWorldSelection".equals(to) || "GuiDisconnected".equals(to)) {
            worldReadySinceNanos = 0L;
            synchronized (AUTO_CONFIRM_NOTICES) {
                AUTO_CONFIRM_NOTICES.clear();
            }
        }
        JsonObject o = new JsonObject();
        o.addProperty("from", from);
        o.addProperty("to", to);
        if (!lastButtons.isEmpty()) {
            JsonArray arr = new JsonArray();
            for (int i = 0; i < lastButtons.size(); i++) {
                arr.add(lastButtons.get(i));
            }
            o.add("buttons", arr);
        }
        AgentLog.log("screen", o);
    }

    private static boolean handleStartupQueryGui(GuiOpenEvent e, Object gui) {
        if (!AgentMod.isAutomationActive()) {
            return false;
        }
        try {
            Class<?> notifCls = Class.forName("net.minecraftforge.fml.client.GuiNotification");
            if (!notifCls.isInstance(gui)) {
                return false;
            }
            Class<?> confirmCls = Class.forName("net.minecraftforge.fml.client.GuiConfirmation");
            boolean isConfirm = confirmCls.isInstance(gui);
            Object query = extractQuery(gui);
            String text = query != null ? String.valueOf(query.getClass().getMethod("getText").invoke(query)) : "";
            String summary = summarizeQuery(text);
            lastModalNotice = truncateNotice(text, 600);

            if (isConfirm && query != null) {
                String world = Mc.activeWorldFolderSafe();
                if (world == null) {
                    world = AutoJoin.joiningWorld();
                }
                if (world != null && TEST_WORLD_RE.matcher(world).matches()) {
                    query.getClass().getMethod("setResult", boolean.class).invoke(query, Boolean.TRUE);
                    query.getClass().getMethod("finish").invoke(query);
                    e.setCanceled(true);
                    lastModalNotice = null;
                    String note = "Auto-confirmed GuiConfirmation for test world '" + world + "': " + summary;
                    synchronized (AUTO_CONFIRM_NOTICES) {
                        if (AUTO_CONFIRM_NOTICES.size() >= MAX_CONFIRM_NOTICES) {
                            AUTO_CONFIRM_NOTICES.remove(0);
                        }
                        AUTO_CONFIRM_NOTICES.add(note);
                    }
                    AgentMod.LOG.info("E2EE-AGENT " + note);
                    JsonObject o = new JsonObject();
                    o.addProperty("world", world);
                    o.addProperty("summary", summary);
                    AgentLog.log("gui_confirm_auto", o);
                    return true;
                }
                JsonObject o = new JsonObject();
                o.addProperty("world", world == null ? "" : world);
                o.addProperty("summary", summary);
                AgentLog.log("gui_confirm_blocked", o);
                AgentMod.LOG.warn("E2EE-AGENT GuiConfirmation awaiting manual decision (world=" + world + ")");
                return false;
            }
        } catch (Throwable ignored) {
        }
        return false;
    }

    static String activeNotice() {
        if (lastModalNotice != null && !lastModalNotice.isEmpty()) {
            return lastModalNotice;
        }
        synchronized (AUTO_CONFIRM_NOTICES) {
            if (AUTO_CONFIRM_NOTICES.isEmpty()) {
                return null;
            }
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < AUTO_CONFIRM_NOTICES.size(); i++) {
                if (i > 0) {
                    sb.append("\n");
                }
                sb.append(AUTO_CONFIRM_NOTICES.get(i));
            }
            return sb.toString();
        }
    }

    static List<String> currentButtonsSnapshot() {
        synchronized (SCREEN_LOCK) {
            return new ArrayList<String>(lastButtons);
        }
    }

    static Object extractQuery(Object gui) {
        for (Class<?> c = gui.getClass(); c != null; c = c.getSuperclass()) {
            try {
                Field f = c.getDeclaredField("query");
                f.setAccessible(true);
                return f.get(gui);
            } catch (NoSuchFieldException ignored) {
            } catch (Exception ex) {
                return null;
            }
        }
        return null;
    }

    static String summarizeQuery(String text) {
        if (text == null) {
            return "";
        }
        String[] lines = text.split("\\r?\\n");
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < lines.length; i++) {
            String t = lines[i].trim();
            if (t.isEmpty()) {
                continue;
            }
            if (sb.length() > 0) {
                sb.append(" | ");
            }
            sb.append(t);
            if (sb.length() >= 240) {
                break;
            }
        }
        String s = sb.toString();
        return s.length() > 260 ? s.substring(0, 257) + "..." : s;
    }

    static String truncateNotice(String text, int maxLen) {
        if (text == null || text.length() <= maxLen) {
            return text;
        }
        int cut = text.lastIndexOf('\n', maxLen);
        if (cut < maxLen / 2) {
            cut = maxLen;
        }
        return text.substring(0, cut).trim() + "\n... (" + (text.length() - cut) + " chars truncated; see logs/debug.log)";
    }

    private static void resolveLwjglMethods() {
        if (lwjglMethodsResolved) {
            return;
        }
        lwjglMethodsResolved = true;
        try {
            Class<?> disp = Actions.inputClass("org.lwjgl.opengl.Display", "org.lwjglx.opengl.Display");
            dispIsCreated = disp.getMethod("isCreated");
            dispIsVisible = disp.getMethod("isVisible");
            dispIsActive = disp.getMethod("isActive");
            try {
                dispGetWidth = disp.getMethod("getWidth");
                dispGetHeight = disp.getMethod("getHeight");
            } catch (Throwable ignored) {
            }
            try {
                Class<?> glfw = Class.forName("org.lwjgl.glfw.GLFW");
                glfwGetWindowAttrib = glfw.getMethod("glfwGetWindowAttrib", long.class, int.class);
                String[] candidates = new String[] {
                    disp.getName(),
                    "org.lwjglx.opengl.Display",
                    "org.lwjgl.opengl.Display",
                };
                for (int i = 0; i < candidates.length && dispGetWindow == null && dispWindowHandleField == null; i++) {
                    try {
                        Class<?> c = Class.forName(candidates[i]);
                        try {
                            dispGetWindow = c.getMethod("getWindow");
                        } catch (NoSuchMethodException ignored) {
                            Class<?> winCls = Class.forName(candidates[i] + "$Window");
                            Field hf = winCls.getDeclaredField("handle");
                            hf.setAccessible(true);
                            dispWindowHandleField = hf;
                        }
                    } catch (Throwable ignored) {
                    }
                }
                if (dispGetWindow == null && dispWindowHandleField == null && AgentMod.LOG != null) {
                    AgentMod.LOG.warn("E2EE-AGENT could not resolve GLFW window handle getter; iconify detection will rely on display size");
                }
            } catch (Throwable t) {
                dispGetWindow = null;
                dispWindowHandleField = null;
                glfwGetWindowAttrib = null;
                if (AgentMod.LOG != null) {
                    AgentMod.LOG.warn("E2EE-AGENT GLFW iconify probe unavailable: " + t);
                }
            }
        } catch (Throwable ignored) {
        }
        try {
            Class<?> mouse = Actions.inputClass("org.lwjgl.input.Mouse", "org.lwjglx.input.Mouse");
            mouseIsGrabbed = mouse.getMethod("isGrabbed");
        } catch (Throwable ignored) {
        }
    }

    // MUST be called only on Client thread (GL/GLFW main thread).
    static void refreshWindowFlags() {
        resolveLwjglMethods();
        try {
            if (dispIsCreated != null && ((Boolean) dispIsCreated.invoke(null)).booleanValue()) {
                lastVisible = ((Boolean) dispIsVisible.invoke(null)).booleanValue();
                lastActive = ((Boolean) dispIsActive.invoke(null)).booleanValue();
                boolean iconified = false;
                if (glfwGetWindowAttrib != null && (dispGetWindow != null || dispWindowHandleField != null)) {
                    try {
                        long win = dispGetWindow != null
                            ? ((Number) dispGetWindow.invoke(null)).longValue()
                            : dispWindowHandleField.getLong(null);
                        if (win != 0L) {
                            // GLFW_ICONIFIED = 0x00020002
                            iconified = ((Number) glfwGetWindowAttrib.invoke(null, win, 0x00020002)).intValue() != 0;
                        }
                    } catch (Throwable t) {
                        if (!glfwWarned && AgentMod.LOG != null) {
                            glfwWarned = true;
                            AgentMod.LOG.warn("E2EE-AGENT glfwGetWindowAttrib failed: " + t);
                        }
                    }
                }
                if (!iconified && dispGetWidth != null && dispGetHeight != null) {
                    int dw = ((Number) dispGetWidth.invoke(null)).intValue();
                    int dh = ((Number) dispGetHeight.invoke(null)).intValue();
                    iconified = dw <= 0 || dh <= 0;
                }
                lastIconified = iconified;
            }
        } catch (Throwable ignored) {
        }
        try {
            if (mouseIsGrabbed != null) {
                lastGrabbed = ((Boolean) mouseIsGrabbed.invoke(null)).booleanValue();
            }
        } catch (Throwable ignored) {
        }
    }

    static void refreshWindowFlagsIfDormant(String curScreen) {
        if (!AgentMod.isAutomationActive() && lastRenderNanos > 0L
            && !"GuiConfirmation".equals(curScreen) && !"GuiNotification".equals(curScreen)) {
            try {
                Mc.sync(new java.util.concurrent.Callable<Void>() {
                    @Override
                    public Void call() {
                        refreshWindowFlags();
                        return null;
                    }
                }, 100L);
            } catch (Throwable ignored) {
            }
        }
    }

    static boolean isMinimized() {
        int[] wh = Mc.displaySizeSafe();
        return !lastVisible || lastIconified || (wh[0] <= 1 && wh[1] <= 1);
    }

    static boolean isFocused() {
        return lastActive;
    }

    static boolean isMouseGrabbed() {
        return lastGrabbed;
    }

    static boolean isTickingNow() {
        if (!Mc.isInWorldSafe() || Mc.isGamePausedSafe()) {
            return false;
        }
        long last = lastTickNanos;
        return last > 0 && (System.nanoTime() - last) < 1_500_000_000L;
    }

    static boolean isFmlLoaded() {
        try {
            return Loader.instance().hasReachedState(LoaderState.AVAILABLE);
        } catch (Throwable t) {
            return false;
        }
    }

    static synchronized JsonObject craftTweakerStatusJson() {
        JsonObject o = new JsonObject();
        boolean ct = false;
        boolean zu = false;
        boolean pzs = false;
        try {
            ct = Loader.isModLoaded("crafttweaker");
            zu = Loader.isModLoaded("zenutils");
            pzs = Loader.isModLoaded("probezs");
        } catch (Throwable ignored) {
        }
        o.addProperty("crafttweakerLoaded", ct);
        o.addProperty("zenutilsLoaded", zu);
        o.addProperty("probezsLoaded", pzs);
        File ctLog = new File(Mc.gameDirSafe(), "crafttweaker.log");
        if (ctLog.isFile()) {
            long len = ctLog.length();
            long mtime = ctLog.lastModified();
            if (len != cachedCtLogFileLen || mtime != cachedCtLogMtime) {
                if (refreshCtLogCounts(ctLog, len, mtime)) {
                    cachedCtLogFileLen = len;
                    cachedCtLogMtime = mtime;
                }
            }
            o.addProperty("logErrors", cachedCtLogErrors);
            o.addProperty("logWarnings", cachedCtLogWarnings);
        }
        return o;
    }

    /** Count new CT log lines without materializing the whole (tens of MB) file. */
    private static boolean refreshCtLogCounts(File ctLog, long len, long mtime) {
        try (RandomAccessFile raf = new RandomAccessFile(ctLog, "r")) {
            byte[] head = new byte[(int) Math.min(256L, len)];
            int headRead = head.length > 0 ? raf.read(head) : 0;
            long headHash = 1125899906842597L;
            for (int i = 0; i < headRead; i++) {
                headHash = headHash * 31L + (head[i] & 0xFF);
            }
            boolean reset = cachedCtLogOffset < 0L || len < cachedCtLogOffset
                || (cachedCtLogMtime >= 0L && mtime < cachedCtLogMtime)
                || (cachedCtLogFileLen >= 256L && headRead == 256 && headHash != cachedCtLogHeadHash);
            long start = reset ? 0L : cachedCtLogOffset;
            int errors = reset ? 0 : cachedCtLogErrors;
            int warnings = reset ? 0 : cachedCtLogWarnings;
            long lastNewlinePos = start;
            raf.seek(start);
            byte[] buf = new byte[65536];
            byte[] line = new byte[65536];
            int lineLen = 0;
            boolean overflow = false;
            long pos = start;
            int n;
            while ((n = raf.read(buf)) > 0) {
                for (int i = 0; i < n; i++) {
                    byte b = buf[i];
                    pos++;
                    if (b == '\n') {
                        lastNewlinePos = pos;
                        if (!overflow) {
                            if (containsAscii(line, lineLen, "[ERROR]") || containsAscii(line, lineLen, "[FATAL]")) {
                                errors++;
                            } else if (containsAscii(line, lineLen, "[WARNING]")) {
                                warnings++;
                            }
                        }
                        lineLen = 0;
                        overflow = false;
                    } else if (!overflow) {
                        if (lineLen < line.length) {
                            line[lineLen++] = b;
                        } else {
                            overflow = true;
                        }
                    }
                }
            }
            // Leave a trailing partial line for the next poll so markers split
            // across flush boundaries are still counted once complete.
            cachedCtLogErrors = errors;
            cachedCtLogWarnings = warnings;
            cachedCtLogOffset = lastNewlinePos;
            cachedCtLogHeadHash = headHash;
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean containsAscii(byte[] hay, int len, String needle) {
        int m = needle.length();
        for (int i = 0; i <= len - m; i++) {
            int j = 0;
            while (j < m && hay[i + j] == (byte) needle.charAt(j)) {
                j++;
            }
            if (j == m) {
                return true;
            }
        }
        return false;
    }

    static String gameplayState(String screen, boolean inWorld, boolean paused, boolean minimized, boolean ticking) {
        if (isFatalScreen(screen)) {
            return "error";
        }
        if ("GuiConfirmation".equals(screen) || "GuiNotification".equals(screen)) {
            return "modal";
        }
        if ("GuiDisconnected".equals(screen)) {
            return "disconnected";
        }
        if ("GuiDownloadTerrain".equals(screen) || "GuiScreenWorking".equals(screen) || "GuiConnecting".equals(screen)) {
            return "loading";
        }
        if (minimized) {
            return inWorld ? (paused ? "minimized-paused" : "minimized") : "minimized-menu";
        }
        if (!inWorld) {
            return isFmlLoaded() ? "menu" : "loading";
        }
        if (paused) {
            return "paused";
        }
        if (!ticking) {
            return "stalled";
        }
        if (!"none".equals(screen)) {
            return "screen";
        }
        return "ticking";
    }

    static File screenshotTargetFile() {
        File gameDir = Mc.gameDirSafe();
        File base = new File(new File(gameDir, ".cache"), "e2ee-agent");
        return new File(base, "screen.png");
    }

    static String requestScreenshot(boolean force) {
        String cur = Mc.screenNameSafe();
        if ("GuiConfirmation".equals(cur) || "GuiNotification".equals(cur)) {
            return null;
        }
        refreshWindowFlagsIfDormant(cur);
        if (isMinimized()) {
            return null;
        }
        long lastR = lastRenderNanos;
        if (lastR == 0L || (System.nanoTime() - lastR) > RENDER_STALL_NANOS) {
            AgentMod.LOG.warn("E2EE-AGENT screenshot skipped: render stall ("
                + (lastR == 0L ? "no render" : ((System.nanoTime() - lastR) / 1_000_000L) + "ms") + ")");
            return null;
        }
        if (!force && lastShotPath != null && (System.currentTimeMillis() - lastShotAtMs) < SHOT_CACHE_MS) {
            File f = new File(lastShotPath);
            if (f.isFile()) {
                return lastShotPath;
            }
        }
        BufferedImage img = captureRawImage(SHOT_TIMEOUT_MS);
        if (img == null) {
            return null;
        }
        return writeScreenshotPng(img);
    }

    static BufferedImage captureRawImage(long timeoutMs) {
        if (isMinimized()) {
            return null;
        }
        CompletableFuture<BufferedImage> fut = new CompletableFuture<BufferedImage>();
        CompletableFuture<BufferedImage> prev = PENDING_SHOT.getAndSet(fut);
        if (prev != null && !prev.isDone()) {
            prev.cancel(false);
        }
        try {
            return fut.get(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (Throwable t) {
            AgentMod.LOG.warn("E2EE-AGENT screenshot capture failed: " + t);
            PENDING_SHOT.compareAndSet(fut, null);
            return null;
        }
    }

    private static String writeScreenshotPng(BufferedImage img) {
        synchronized (SHOT_IO_LOCK) {
            File dst = screenshotTargetFile();
            File parent = dst.getParentFile();
            if (parent != null && !parent.exists()) {
                parent.mkdirs();
            }
            File tmp = new File(parent, dst.getName() + "." + Thread.currentThread().getId() + ".tmp");
            try {
                ImageIO.write(img, "png", tmp);
                try {
                    Files.move(tmp.toPath(), dst.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
                } catch (Exception ignored) {
                    Files.move(tmp.toPath(), dst.toPath(), StandardCopyOption.REPLACE_EXISTING);
                }
                String normalized = dst.getAbsolutePath().replace('\\', '/');
                lastShotPath = normalized;
                lastShotAtMs = System.currentTimeMillis();
                return normalized;
            } catch (Throwable t) {
                AgentMod.LOG.warn("E2EE-AGENT screenshot write failed: " + t);
                return null;
            } finally {
                try {
                    if (tmp.exists()) {
                        tmp.delete();
                    }
                } catch (Throwable ignored) {
                }
            }
        }
    }

    private static void fulfillPendingShot() {
        CompletableFuture<BufferedImage> fut = PENDING_SHOT.getAndSet(null);
        if (fut == null || fut.isDone()) {
            return;
        }
        try {
            fut.complete(captureImageOnRenderThread());
        } catch (Throwable t) {
            fut.complete(null);
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static BufferedImage captureImageOnRenderThread() {
        try {
            if (isMinimized()) {
                return null;
            }
            Object mc = Mc.minecraft();
            Class<?> mcClass = Class.forName("net.minecraft.client.Minecraft");
            int w = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                (Class) mcClass, mc, "field_71443_c")).intValue();
            int h = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                (Class) mcClass, mc, "field_71440_d")).intValue();
            Object fb = ObfuscationReflectionHelper.getPrivateValue(
                (Class) mcClass, mc, "field_147124_at");
            if (w <= 0 || h <= 0 || fb == null) {
                return null;
            }
            if (createScreenshotMethod == null) {
                Class<?> ssh = Class.forName("net.minecraft.util.ScreenShotHelper");
                for (Method m : ssh.getMethods()) {
                    if (m.getName().equals("func_186719_a") && m.getParameterTypes().length == 3) {
                        createScreenshotMethod = m;
                        break;
                    }
                }
            }
            if (createScreenshotMethod == null) {
                return null;
            }
            return (BufferedImage) createScreenshotMethod.invoke(null, w, h, fb);
        } catch (Throwable t) {
            AgentMod.LOG.warn("E2EE-AGENT screenshot readback failed: " + t);
            return null;
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static List<String> readButtonsSafe(Object screen) {
        List<String> out = new ArrayList<String>();
        if (screen == null) {
            return out;
        }
        try {
            Class<?> guiScreen = Class.forName("net.minecraft.client.gui.GuiScreen");
            Class<?> guiButton = Class.forName("net.minecraft.client.gui.GuiButton");
            List<Object> buttons = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
                (Class) guiScreen, screen, "field_146292_n");
            if (buttons == null) {
                return out;
            }
            for (int i = 0; i < buttons.size(); i++) {
                Object b = buttons.get(i);
                String text = (String) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) guiButton, b, "field_146126_j");
                if (text != null && !text.trim().isEmpty()) {
                    out.add(text);
                }
            }
        } catch (Throwable ignored) {
        }
        return out;
    }

    static String simpleClassName(Object obj) {
        if (obj == null) {
            return "none";
        }
        String name = obj.getClass().getName();
        int dot = name.lastIndexOf('.');
        return dot >= 0 ? name.substring(dot + 1) : name;
    }
}
