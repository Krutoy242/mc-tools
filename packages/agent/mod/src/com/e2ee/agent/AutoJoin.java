package com.e2ee.agent;

import java.io.File;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.List;

import net.minecraftforge.client.event.GuiOpenEvent;
import net.minecraftforge.fml.common.Loader;
import net.minecraftforge.fml.common.LoaderState;
import net.minecraftforge.fml.common.ObfuscationReflectionHelper;
import net.minecraftforge.fml.common.eventhandler.SubscribeEvent;
import net.minecraftforge.fml.common.gameevent.TickEvent;

// Boot-time world auto-join, owned by the mod. Triggered two ways:
// explicit socket `join` or the first menu screen (covers GUI launches).
// World resolution: join arg, then -De2ee.world (deprecated: Prism never
// delivers it — OverrideJavaArgs=false; kept for manual tooling), then
// E2EE_FORCE_WORLD env, then <gameDir>/e2ee-world.txt.
//
// State machine: IDLE -> PENDING -> JOINING -> LOADED, or FAILED (retryable).
// PENDING is a settle delay armed at the main menu: the join fires only
// after MENU_DELAY_NANOS wall-clock AND MENU_MIN_TICKS client ticks, so a
// stalled tick loop can never fire it early. Boot auto-join is one-shot
// (`bootAutoJoinDone`): returning to the menu after quitting a world never
// joins again. A manual join detected while PENDING cancels the countdown.
// join is idempotent: LOADED answers already-loaded, PENDING/joining answer
// as such, neither relaunching. The world file is consumed (deleted) on the
// JOINING -> LOADED transition so a stale file can never hijack a later boot.
final class AutoJoin {
    private static final int ST_IDLE = 0;
    private static final int ST_JOINING = 1;
    private static final int ST_LOADED = 2;
    private static final int ST_FAILED = 3;
    private static final int ST_PENDING = 4;

    private static final long MENU_DELAY_NANOS = 5_000_000_000L;
    private static final int MENU_MIN_TICKS = 20;
    private static final String MC = "net.minecraft.client.Minecraft";

    private static volatile int state = ST_IDLE;
    private static volatile String targetWorld = null;
    private static volatile long armedAtNanos = 0;
    private static volatile long armedAtTick = 0;
    private static volatile boolean bootAutoJoinDone = false;
    private static volatile String queuedLaunchWorld = null;
    private static volatile boolean launchInProgress = false;
    private static long clientTicks = 0;

    static String stateName() {
        switch (state) {
            case ST_PENDING: return "pending";
            case ST_JOINING: return "joining";
            case ST_LOADED: return "loaded";
            case ST_FAILED: return "failed";
            default: return "idle";
        }
    }

    // World the boot countdown will join, or null when no delay is armed.
    static String pendingWorld() {
        return state == ST_PENDING ? targetWorld : null;
    }

    static String joiningWorld() {
        return state == ST_JOINING ? targetWorld : null;
    }

    private static void logTransition(String transition, String world, String detail) {
        com.google.gson.JsonObject o = new com.google.gson.JsonObject();
        o.addProperty("state", transition);
        if (world != null) {
            o.addProperty("world", world);
        }
        if (detail != null) {
            o.addProperty("detail", detail);
        }
        AgentLog.log("auto_join", o);
    }

    @SubscribeEvent
    public void onGui(GuiOpenEvent e) {
        if (state == ST_PENDING || state == ST_JOINING || state == ST_LOADED) {
            return;
        }
        if (bootAutoJoinDone) {
            return;
        }
        if (!Loader.instance().hasReachedState(LoaderState.AVAILABLE)) {
            return;
        }
        Object gui;
        try {
            // Reflective: the return type is an obfuscated MC class that
            // javac cannot resolve; the Forge method name itself is stable.
            gui = e.getClass().getMethod("getGui").invoke(e);
        } catch (Exception ex) {
            return;
        }
        if (gui == null) {
            return;
        }
        if (isWorldLoadedNow() || isIntegratedServerRunningNow()) {
            bootAutoJoinDone = true;
            return;
        }
        String world = joinFolder();
        if (world == null) {
            return;
        }
        armPending(world);
    }

    @SubscribeEvent
    public void onTick(TickEvent.ClientTickEvent e) {
        if (e.phase != TickEvent.Phase.START) {
            return;
        }
        clientTicks++;
        String queued = queuedLaunchWorld;
        if (queued != null) {
            queuedLaunchWorld = null;
            launchNow(queued);
            return;
        }
        if (state == ST_PENDING) {
            pollPending();
        } else if (state == ST_JOINING) {
            pollJoining();
        } else if (state == ST_LOADED && !isWorldLoadedNow() && !isIntegratedServerRunningNow()) {
            state = ST_IDLE;
            targetWorld = null;
        }
    }

    private static void pollPending() {
        if (isWorldLoadedNow() || isIntegratedServerRunningNow()) {
            AgentMod.LOG.info("E2EE-AGENT auto-join cancelled (world already loading)");
            clearPending();
            return;
        }
        if (System.nanoTime() - armedAtNanos < MENU_DELAY_NANOS) {
            return;
        }
        if (clientTicks - armedAtTick < MENU_MIN_TICKS) {
            return;
        }
        String world = targetWorld;
        clearPending();
        if (world == null) {
            return;
        }
        Result r = requestJoin(world);
        if (!r.ok) {
            AgentMod.LOG.warn("E2EE-AGENT menu join deferred (" + r.err + ")");
        }
    }

    private static void pollJoining() {
        if (!isWorldLoadedNow()) {
            if (!launchInProgress && queuedLaunchWorld == null && !isIntegratedServerRunningNow()) {
                String failedWorld = targetWorld;
                state = ST_FAILED;
                targetWorld = null;
                AgentMod.LOG.warn("E2EE-AGENT join aborted/stopped before world loaded: " + failedWorld);
                logTransition("failed", failedWorld, "aborted");
            }
            return;
        }
        state = ST_LOADED;
        AgentMod.LOG.info("E2EE-AGENT world loaded: " + targetWorld);
        logTransition("loaded", targetWorld, null);
        consumeWorldFile();
    }

    private static synchronized void armPending(String world) {
        targetWorld = world;
        armedAtNanos = System.nanoTime();
        armedAtTick = clientTicks;
        state = ST_PENDING;
        bootAutoJoinDone = true;
        AgentMod.LOG.info("E2EE-AGENT delaying auto-join of " + world
            + " (" + (MENU_DELAY_NANOS / 1_000_000_000L) + "s)");
        logTransition("pending", world, null);
    }

    private static synchronized void clearPending() {
        if (state == ST_PENDING) {
            state = ST_IDLE;
        }
        targetWorld = null;
    }

    static final class Result {
        final boolean ok;
        final String state;
        final String err;

        Result(boolean ok, String state, String err) {
            this.ok = ok;
            this.state = state;
            this.err = err;
        }
    }

    // Resolve the world: -De2ee.world (deprecated, see class note),
    // E2EE_FORCE_WORLD env, then reducer-written e2ee-world.txt.
    // The winning source is logged (debug) so a wrong world is traceable.
    static String joinFolder() {
        return joinFolder(true);
    }

    static String joinFolder(boolean logSource) {
        String world = System.getProperty("e2ee.world");
        if (world != null && !world.trim().isEmpty()) {
            if (logSource) {
                AgentMod.LOG.debug("E2EE-AGENT join source: -De2ee.world (deprecated)");
            }
            return world.trim();
        }
        world = System.getenv("E2EE_FORCE_WORLD");
        if (world != null && !world.trim().isEmpty()) {
            if (logSource) {
                AgentMod.LOG.debug("E2EE-AGENT join source: E2EE_FORCE_WORLD env");
            }
            return world.trim();
        }
        try {
            Object mc = Mc.minecraft();
            File dir = (File) ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName(MC),
                mc, "field_71412_D");
            File f = new File(dir, "e2ee-world.txt");
            if (!f.isFile()) {
                if (logSource) {
                    AgentMod.LOG.debug("E2EE-AGENT join source: none");
                }
                return null;
            }
            // readAllLines (not Scanner) so no FD survives on Windows and
            // blocks the later delete of the consumed world file.
            List<String> lines = Files.readAllLines(f.toPath(), StandardCharsets.UTF_8);
            String line = lines.isEmpty() ? "" : lines.get(0).trim();
            if (line.isEmpty()) {
                if (logSource) {
                    AgentMod.LOG.debug("E2EE-AGENT join source: none (empty file)");
                }
                return null;
            }
            if (logSource) {
                AgentMod.LOG.debug("E2EE-AGENT join source: e2ee-world.txt");
            }
            return line;
        } catch (Exception e) {
            if (logSource) {
                AgentMod.LOG.warn("E2EE-AGENT world file unreadable: " + e);
            }
            return null;
        }
    }

    // Validate and queue folderName to launch on the next client tick so
    // socket `join` returns immediately instead of blocking Mc.sync across
    // launchIntegratedServer and StartupQuery modals.
    static synchronized Result requestJoin(String folderName) {
        if (state == ST_PENDING) {
            if (folderName.equals(targetWorld)) {
                return new Result(true, "pending", null);
            }
            clearPending();
        }
        if (state == ST_LOADED) {
            if (isWorldLoadedNow()) {
                return new Result(true, "already-loaded", null);
            }
            state = ST_IDLE;
        }
        if (state == ST_JOINING && !isWorldLoadedNow()) {
            if (!launchInProgress && queuedLaunchWorld == null && !isIntegratedServerRunningNow()) {
                state = ST_FAILED;
                targetWorld = null;
            } else {
                return new Result(true, "joining", null);
            }
        }
        if (!Loader.instance().hasReachedState(LoaderState.AVAILABLE)) {
            return new Result(false, "idle", "mods not ready");
        }
        bootAutoJoinDone = true;
        try {
            Object mc = Mc.minecraft();
            if (isWorldLoadedNow()) {
                state = ST_LOADED;
                targetWorld = Mc.activeWorldFolderSafe();
                consumeWorldFile();
                return new Result(true, "already-loaded", null);
            }
            if (isIntegratedServerRunningNow()) {
                // Someone else started a world load; just watch it without overwriting its folder name.
                targetWorld = Mc.activeWorldFolderSafe();
                state = ST_JOINING;
                return new Result(true, "joining", null);
            }
            if (!worldExists(mc, folderName)) {
                state = ST_FAILED;
                return new Result(false, "failed", "no such world: " + folderName);
            }
            if (findLaunchMethod(mc) == null) {
                state = ST_FAILED;
                return new Result(false, "failed", "no launch method");
            }
            targetWorld = folderName;
            state = ST_JOINING;
            queuedLaunchWorld = folderName;
            AgentMod.LOG.info("E2EE-AGENT auto-joining " + folderName);
            logTransition("joining", folderName, null);
            return new Result(true, "joining", null);
        } catch (Exception e) {
            state = ST_FAILED;
            targetWorld = null;
            queuedLaunchWorld = null;
            return new Result(false, "failed", "join failed: " + e);
        }
    }

    // Must run on the Client thread without holding AutoJoin.class monitor.
    private static void launchNow(String folderName) {
        launchInProgress = true;
        try {
            Object mc = Mc.minecraft();
            if (isWorldLoadedNow()) {
                state = ST_LOADED;
                targetWorld = Mc.activeWorldFolderSafe();
                consumeWorldFile();
                return;
            }
            if (isIntegratedServerRunningNow()) {
                targetWorld = Mc.activeWorldFolderSafe();
                state = ST_JOINING;
                return;
            }
            Method target = findLaunchMethod(mc);
            if (target == null) {
                state = ST_FAILED;
                targetWorld = null;
                logTransition("failed", folderName, "no launch method");
                return;
            }
            try {
                target.invoke(mc, folderName, folderName, (Object) null);
            } catch (Exception e) {
                state = ST_FAILED;
                targetWorld = null;
                logTransition("failed", folderName, String.valueOf(e));
                return;
            }
            if (!isWorldLoadedNow() && !isIntegratedServerRunningNow()) {
                state = ST_FAILED;
                targetWorld = null;
                logTransition("failed", folderName, "aborted");
            }
        } catch (Exception e) {
            state = ST_FAILED;
            targetWorld = null;
            logTransition("failed", folderName, String.valueOf(e));
        } finally {
            launchInProgress = false;
        }
    }

    private static Method findLaunchMethod(Object mc) {
        try {
            Method m = mc.getClass().getMethod("func_71371_a", String.class,
                String.class,
                Class.forName("net.minecraft.world.WorldSettings"));
            AgentMod.LOG.debug("E2EE-AGENT launch via func_71371_a");
            return m;
        } catch (Exception e) {
            for (Method m : mc.getClass().getMethods()) {
                Class<?>[] p = m.getParameterTypes();
                if (p.length == 3 && p[0] == String.class && p[1] == String.class) {
                    AgentMod.LOG.debug("E2EE-AGENT launch via shape scan: " + m.getName());
                    return m;
                }
            }
            return null;
        }
    }

    private static boolean isWorldLoadedNow() {
        try {
            Object mc = Mc.minecraft();
            Object world = ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName(MC), mc, "field_71441_e");
            return world != null;
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean isIntegratedServerRunningNow() {
        if (isMenuOrDisconnectedScreen()) {
            return false;
        }
        try {
            Object mc = Mc.minecraft();
            Class<?> c = Class.forName(MC);
            Object server = ObfuscationReflectionHelper.getPrivateValue(
                (Class) c, mc, "field_71437_Z");
            if (server != null) {
                try {
                    Object stopped = server.getClass().getMethod("func_71241_aa").invoke(server);
                    if (Boolean.TRUE.equals(stopped)) {
                        return false;
                    }
                } catch (Throwable ignored) {
                }
                return true;
            }
            Object flag = ObfuscationReflectionHelper.getPrivateValue(
                (Class) c, mc, "field_71455_al");
            return flag instanceof Boolean && ((Boolean) flag).booleanValue();
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean isMenuOrDisconnectedScreen() {
        String s = Mc.screenNameSafe();
        return "GuiMainMenu".equals(s)
            || "GuiCustom".equals(s)
            || "GuiWorldSelection".equals(s)
            || "GuiMultiplayer".equals(s)
            || "GuiDisconnected".equals(s);
    }

    // Refuse a name with no save on disk: launchIntegratedServer would
    // silently create a fresh world from a typo or a stale world file.
    private static boolean worldExists(Object mc, String folder) {
        try {
            File dir = (File) ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName(MC), mc, "field_71412_D");
            return new File(new File(new File(dir, "saves"), folder), "level.dat").isFile();
        } catch (Exception e) {
            return true;
        }
    }

    private static void consumeWorldFile() {
        try {
            Object mc = Mc.minecraft();
            File dir = (File) ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName(MC),
                mc, "field_71412_D");
            File f = new File(dir, "e2ee-world.txt");
            if (f.isFile() && f.delete()) {
                AgentMod.LOG.info("E2EE-AGENT consumed e2ee-world.txt");
            }
        } catch (Exception e) {
            AgentMod.LOG.warn("E2EE-AGENT world file not consumed: " + e);
        }
    }
}
