package com.e2ee.agent;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.File;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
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

/**
 * Boot-time world auto-join & ephemeral flat test world generator.
 * Reads <gameDir>/e2ee-world.json (fallback: E2EE_FORCE_WORLD env, e2ee-world.txt).
 * Default test world: TEST_E2EE_FLAT, recreated from scratch (WorldType.FLAT,
 * SURVIVAL, NORMAL difficulty, gamerule doMobSpawning=false) unless disabled.
 */
final class AutoJoin {
    private static final int ST_IDLE = 0;
    private static final int ST_JOINING = 1;
    private static final int ST_LOADED = 2;
    private static final int ST_FAILED = 3;
    private static final int ST_PENDING = 4;

    static final String DEFAULT_TEST_WORLD = "TEST_E2EE_FLAT";
    private static final String FLAT_PRESET = "3;minecraft:bedrock,2*minecraft:dirt,minecraft:grass;1;";
    private static final long MENU_DELAY_NANOS = 3_000_000_000L;
    private static final int MENU_MIN_TICKS = 20;
    private static final String MC = "net.minecraft.client.Minecraft";

    static final class LaunchSpec {
        String world = DEFAULT_TEST_WORLD;
        boolean recreate = true;
        boolean flat = true;
        String gameMode = "SURVIVAL";
        String difficulty = "NORMAL";
        boolean doMobSpawning = false;
        boolean menu = false;
    }

    private static volatile int state = ST_IDLE;
    private static volatile String targetWorld = null;
    private static volatile LaunchSpec queuedSpec = null;
    private static volatile LaunchSpec activeSpec = null;
    private static volatile boolean rulesApplied = false;
    private static volatile boolean rulesInFlight = false;
    private static volatile int rulesAttempts = 0;
    private static volatile long armedAtNanos = 0;
    private static volatile long armedAtTick = 0;
    private static volatile boolean bootAutoJoinDone = false;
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

    static String pendingWorld() {
        return state == ST_PENDING ? targetWorld : null;
    }

    static String joiningWorld() {
        return state == ST_JOINING ? targetWorld : null;
    }

    static boolean areTestRulesReady() {
        LaunchSpec spec = activeSpec;
        return spec == null || !isTestWorldName(spec.world) || rulesApplied;
    }

    private static void logTransition(String transition, String world, String detail) {
        JsonObject o = new JsonObject();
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
        LaunchSpec spec = resolveBootSpec();
        if (spec == null) {
            bootAutoJoinDone = true;
            return;
        }
        if (spec.menu) {
            bootAutoJoinDone = true;
            consumeWorldFiles();
            AgentMod.LOG.info("E2EE-AGENT menu-only boot requested; staying at main menu");
            logTransition("menu", null, "menu=true");
            return;
        }
        armPending(spec);
    }

    @SubscribeEvent
    public void onTick(TickEvent.ClientTickEvent e) {
        if (e.phase != TickEvent.Phase.START) {
            return;
        }
        clientTicks++;
        Mc.drainModalQueue();
        LaunchSpec next = queuedSpec;
        if (next != null) {
            queuedSpec = null;
            launchNow(next);
            return;
        }
        if (state == ST_PENDING) {
            pollPending();
        } else if (state == ST_JOINING) {
            pollJoining();
        } else if (state == ST_LOADED) {
            if (!isWorldLoadedNow() && !isIntegratedServerRunningNow()) {
                state = ST_IDLE;
                targetWorld = null;
                activeSpec = null;
                rulesApplied = false;
            } else if (!rulesApplied && activeSpec != null) {
                applyTestWorldRulesOnce(activeSpec);
            }
        }
    }

    private static void pollPending() {
        if (isWorldLoadedNow() || isIntegratedServerRunningNow()) {
            AgentMod.LOG.info("E2EE-AGENT auto-join cancelled (world already loading)");
            clearPending();
            return;
        }
        // A fatal screen means mod loading / world creation already failed: joining
        // a world now would only paint a loading screen over the actual error, and
        // it is not a retryable menu (GuiMainMenu) state.
        String screen = Mc.screenNameSafe();
        if (Telemetry.isFatalScreen(screen)) {
            LaunchSpec failed = activeSpec;
            clearPending();
            state = ST_FAILED;
            consumeWorldFiles();
            AgentMod.LOG.warn("E2EE-AGENT auto-join skipped: fatal screen " + screen);
            logTransition("failed", failed != null ? failed.world : null, "fatal screen: " + screen);
            return;
        }
        if (System.nanoTime() - armedAtNanos < MENU_DELAY_NANOS) {
            return;
        }
        if (clientTicks - armedAtTick < MENU_MIN_TICKS) {
            return;
        }
        LaunchSpec spec = activeSpec;
        clearPending();
        if (spec == null || spec.world == null) {
            return;
        }
        Result r = requestJoin(spec);
        if (!r.ok) {
            if (state == ST_FAILED) {
                consumeWorldFiles();
            }
            AgentMod.LOG.warn("E2EE-AGENT menu join deferred (" + r.err + ")");
        }
    }

    private static void pollJoining() {
        String fatal = Mc.screenNameSafe();
        if (Telemetry.isFatalScreen(fatal)) {
            String failedWorld = targetWorld;
            state = ST_FAILED;
            targetWorld = null;
            consumeWorldFiles();
            AgentMod.LOG.warn("E2EE-AGENT join aborted at fatal screen: " + fatal);
            logTransition("failed", failedWorld, "fatal screen: " + fatal);
            return;
        }
        if (!isWorldLoadedNow()) {
            if (!launchInProgress && queuedSpec == null && !isIntegratedServerRunningNow()) {
                String failedWorld = targetWorld;
                state = ST_FAILED;
                targetWorld = null;
                consumeWorldFiles();
                AgentMod.LOG.warn("E2EE-AGENT join aborted/stopped before world loaded: " + failedWorld);
                logTransition("failed", failedWorld, "aborted");
            }
            return;
        }
        state = ST_LOADED;
        AgentMod.LOG.info("E2EE-AGENT world loaded: " + targetWorld);
        logTransition("loaded", targetWorld, null);
        if (activeSpec != null) {
            applyTestWorldRulesOnce(activeSpec);
        }
        consumeWorldFiles();
    }

    private static synchronized void armPending(LaunchSpec spec) {
        activeSpec = spec;
        targetWorld = spec.world;
        armedAtNanos = System.nanoTime();
        armedAtTick = clientTicks;
        state = ST_PENDING;
        bootAutoJoinDone = true;
        AgentMod.LOG.info("E2EE-AGENT delaying auto-join of " + spec.world
            + " (recreate=" + spec.recreate + ", " + (MENU_DELAY_NANOS / 1_000_000_000L) + "s)");
        logTransition("pending", spec.world, "recreate=" + spec.recreate);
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

    static LaunchSpec defaultTestSpec(String worldName, Boolean recreateOverride) {
        LaunchSpec spec = new LaunchSpec();
        String w = worldName != null && !worldName.trim().isEmpty() ? worldName.trim() : DEFAULT_TEST_WORLD;
        spec.world = w;
        boolean isTest = isTestWorldName(w);
        spec.flat = isTest;
        boolean noRecreate = "1".equals(System.getenv("E2EE_NO_RECREATE"));
        spec.recreate = recreateOverride != null ? (recreateOverride.booleanValue() && isTest) : (isTest && !noRecreate);
        spec.gameMode = "SURVIVAL";
        spec.difficulty = "NORMAL";
        spec.doMobSpawning = false;
        spec.menu = false;
        return spec;
    }

    static boolean isTestWorldName(String name) {
        return name != null && name.regionMatches(true, 0, "TEST_", 0, 5);
    }

    static boolean hasAutomationBootSignal() {
        if ("1".equals(System.getenv("E2EE_MENU"))
            || "1".equals(System.getenv("E2EE_AGENT_AUTOMATION"))) {
            return true;
        }
        String envWorld = System.getenv("E2EE_FORCE_WORLD");
        if (envWorld != null && !envWorld.trim().isEmpty()) {
            return true;
        }
        File dir = Mc.gameDirSafe();
        return new File(dir, "e2ee-world.json").isFile()
            || new File(dir, "e2ee-world.txt").isFile();
    }

    static LaunchSpec resolveBootSpec() {
        if ("1".equals(System.getenv("E2EE_MENU"))) {
            LaunchSpec m = new LaunchSpec();
            m.menu = true;
            m.world = null;
            m.recreate = false;
            return m;
        }
        File dir = Mc.gameDirSafe();
        File jsonFile = new File(dir, "e2ee-world.json");
        if (jsonFile.isFile()) {
            try {
                String raw = new String(Files.readAllBytes(jsonFile.toPath()), StandardCharsets.UTF_8);
                JsonObject obj = new JsonParser().parse(raw).getAsJsonObject();
                LaunchSpec spec = new LaunchSpec();
                spec.menu = obj.has("menu") && obj.get("menu").getAsBoolean();
                if (spec.menu) {
                    spec.world = null;
                    spec.recreate = false;
                    return spec;
                }
                String w = obj.has("world") && !obj.get("world").isJsonNull() ? obj.get("world").getAsString().trim() : "";
                spec.world = w.isEmpty() ? DEFAULT_TEST_WORLD : w;
                boolean isTest = isTestWorldName(spec.world);
                boolean noRecreate = "1".equals(System.getenv("E2EE_NO_RECREATE"));
                spec.recreate = !noRecreate && (obj.has("recreate") ? (obj.get("recreate").getAsBoolean() && isTest) : isTest);
                spec.flat = obj.has("flat") ? obj.get("flat").getAsBoolean() : isTest;
                spec.gameMode = obj.has("gameMode") ? obj.get("gameMode").getAsString() : "SURVIVAL";
                spec.difficulty = obj.has("difficulty") ? obj.get("difficulty").getAsString() : "NORMAL";
                spec.doMobSpawning = obj.has("doMobSpawning") && obj.get("doMobSpawning").getAsBoolean();
                return spec;
            } catch (Exception e) {
                AgentMod.LOG.warn("E2EE-AGENT e2ee-world.json unreadable: " + e);
            }
        }
        String envWorld = System.getenv("E2EE_FORCE_WORLD");
        if (envWorld != null && !envWorld.trim().isEmpty()) {
            return defaultTestSpec(envWorld.trim(), null);
        }
        File txtFile = new File(dir, "e2ee-world.txt");
        if (txtFile.isFile()) {
            try {
                List<String> lines = Files.readAllLines(txtFile.toPath(), StandardCharsets.UTF_8);
                String line = lines.isEmpty() ? "" : lines.get(0).trim();
                if (!line.isEmpty()) {
                    return defaultTestSpec(line, null);
                }
            } catch (Exception e) {
                AgentMod.LOG.warn("E2EE-AGENT e2ee-world.txt unreadable: " + e);
            }
        }
        return null;
    }

    static void unloadCurrentWorldAndWait(long timeoutMs) throws Exception {
        LookHold.unlock();
        try {
            Mc.sync(new java.util.concurrent.Callable<Void>() {
                @Override
                public Void call() throws Exception {
                    Object mc = Mc.minecraft();
                    Object world = ObfuscationReflectionHelper.getPrivateValue(
                        (Class) Class.forName(MC), mc, "field_71441_e");
                    if (world != null) {
                        try {
                            world.getClass().getMethod("func_72882_A").invoke(world); // sendQuittingDisconnectingPacket
                        } catch (Throwable ignored) {
                        }
                        mc.getClass().getMethod("func_71403_a",
                            Class.forName("net.minecraft.client.multiplayer.WorldClient"))
                            .invoke(mc, new Object[] {null});
                    }
                    try {
                        Class<?> guiScreenCls = Class.forName("net.minecraft.client.gui.GuiScreen");
                        Object mainMenu = Class.forName("net.minecraft.client.gui.GuiMainMenu")
                            .getConstructor().newInstance();
                        mc.getClass().getMethod("func_147108_a", guiScreenCls).invoke(mc, mainMenu);
                    } catch (Throwable ignored) {
                    }
                    return null;
                }
            }, 25_000L);
            Object srv = Mc.integratedServerSafe();
            if (srv != null) {
                try {
                    srv.getClass().getMethod("func_71263_m").invoke(srv); // initiateShutdown
                } catch (Throwable ignored) {
                }
            }
            long deadline = System.currentTimeMillis() + Math.max(2000L, timeoutMs);
            while (System.currentTimeMillis() < deadline && (Mc.integratedServerSafe() != null || isWorldLoadedNow())) {
                Thread.sleep(200L);
            }
            if (Mc.integratedServerSafe() != null || isWorldLoadedNow()) {
                throw new IllegalStateException("timed out unloading current world after " + timeoutMs + "ms");
            }
        } finally {
            resetStateForRecreate();
        }
    }

    static boolean worldExistsSafe(String folder) {
        try {
            return worldExists(Mc.minecraft(), folder);
        } catch (Throwable ignored) {
            return false;
        }
    }

    static LaunchSpec resolveJoinSpec(String folderName, Boolean recreateOverride) {
        LaunchSpec spec = resolveBootSpec();
        String trimmed = folderName != null ? folderName.trim() : "";
        if (spec == null || spec.menu || (!trimmed.isEmpty() && !trimmed.equals(spec.world))) {
            return defaultTestSpec(trimmed, recreateOverride);
        }
        if (recreateOverride != null) {
            spec.recreate = recreateOverride.booleanValue() && isTestWorldName(spec.world);
        }
        return spec;
    }

    static synchronized Result requestJoin(String folderName, Boolean recreateOverride) {
        return requestJoin(resolveJoinSpec(folderName, recreateOverride));
    }

    static synchronized Result requestJoin(LaunchSpec spec) {
        if (spec == null || spec.world == null || spec.world.trim().isEmpty()) {
            return new Result(false, "failed", "empty world name");
        }
        String folderName = spec.world.trim();
        if (folderName.contains("..") || folderName.contains("/") || folderName.contains("\\") || folderName.contains(":")) {
            return new Result(false, "failed", "invalid world name: " + folderName);
        }
        if (state == ST_PENDING) {
            if (folderName.equals(targetWorld) && activeSpec != null && activeSpec.recreate == spec.recreate) {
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
            if (!launchInProgress && queuedSpec == null && !isIntegratedServerRunningNow()) {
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
                consumeWorldFiles();
                return new Result(true, "already-loaded", null);
            }
            if (isIntegratedServerRunningNow()) {
                targetWorld = Mc.activeWorldFolderSafe();
                state = ST_JOINING;
                return new Result(true, "joining", null);
            }
            boolean canCreate = isTestWorldName(folderName);
            if (!canCreate && !worldExists(mc, folderName)) {
                state = ST_FAILED;
                return new Result(false, "failed", "no such world: " + folderName);
            }
            if (findLaunchMethod(mc) == null) {
                state = ST_FAILED;
                return new Result(false, "failed", "no launch method");
            }
            activeSpec = spec;
            rulesApplied = false;
            rulesAttempts = 0;
            targetWorld = folderName;
            state = ST_JOINING;
            queuedSpec = spec;
            boolean willRecreate = spec.recreate && canCreate;
            AgentMod.LOG.info("E2EE-AGENT auto-joining " + folderName + " (recreate=" + willRecreate + ")");
            logTransition("joining", folderName, "recreate=" + willRecreate);
            return new Result(true, "joining", null);
        } catch (Exception e) {
            state = ST_FAILED;
            targetWorld = null;
            queuedSpec = null;
            return new Result(false, "failed", "join failed: " + e);
        }
    }

    // Must run on the Client thread without holding AutoJoin.class monitor.
    private static void launchNow(LaunchSpec spec) {
        String folderName = spec.world;
        launchInProgress = true;
        try {
            Object mc = Mc.minecraft();
            if (isWorldLoadedNow()) {
                state = ST_LOADED;
                targetWorld = Mc.activeWorldFolderSafe();
                consumeWorldFiles();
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
                consumeWorldFiles();
                logTransition("failed", folderName, "no launch method");
                return;
            }
            Object settings = null;
            boolean shouldRecreate = spec.recreate && isTestWorldName(folderName);
            if (shouldRecreate) {
                File saveDir = new File(new File(Mc.gameDirSafe(), "saves"), folderName);
                for (int attempt = 0; attempt < 5 && saveDir.exists(); attempt++) {
                    deleteRecursive(saveDir);
                    if (saveDir.exists()) {
                        try {
                            Thread.sleep(100L);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            break;
                        }
                    }
                }
                if (saveDir.exists()) {
                    state = ST_FAILED;
                    targetWorld = null;
                    consumeWorldFiles();
                    logTransition("failed", folderName, "could not delete existing save dir");
                    return;
                }
                settings = buildFlatWorldSettings(spec);
            } else if (!worldExists(mc, folderName) && isTestWorldName(folderName)) {
                settings = buildFlatWorldSettings(spec);
            }
            consumeWorldFiles();
            try {
                target.invoke(mc, folderName, folderName, settings);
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

    @SuppressWarnings({"unchecked", "rawtypes"})
    static Object buildFlatWorldSettings(LaunchSpec spec) throws Exception {
        Class<?> wsClass = Class.forName("net.minecraft.world.WorldSettings");
        Class<?> gtClass = Class.forName("net.minecraft.world.GameType");
        Class<?> wtClass = Class.forName("net.minecraft.world.WorldType");
        Object gameType = Enum.valueOf((Class) gtClass,
            "CREATIVE".equalsIgnoreCase(spec.gameMode) ? "CREATIVE" : "SURVIVAL");
        Object worldType = null;
        if (spec.flat) {
            try {
                Field flatF = wtClass.getField("field_77138_c");
                worldType = flatF.get(null);
            } catch (Throwable ignored) {
                worldType = wtClass.getMethod("func_77130_a", String.class).invoke(null, "flat");
            }
        } else {
            worldType = wtClass.getMethod("func_77130_a", String.class).invoke(null, "default");
        }
        Constructor<?> ctor = wsClass.getConstructor(long.class, gtClass, boolean.class, boolean.class, wtClass);
        Object settings = ctor.newInstance(Long.valueOf(0L), gameType, Boolean.FALSE, Boolean.FALSE, worldType);
        try {
            wsClass.getMethod("func_77166_b").invoke(settings); // enableCommands
        } catch (Throwable ignored) {
        }
        if (spec.flat) {
            try {
                wsClass.getMethod("func_82750_a", String.class).invoke(settings, FLAT_PRESET); // setGeneratorOptions
            } catch (Throwable ignored) {
            }
        }
        return settings;
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static void applyTestWorldRulesOnce(final LaunchSpec spec) {
        if (rulesApplied || rulesInFlight) {
            return;
        }
        final Object server = Mc.integratedServerSafe();
        if (server == null) {
            return;
        }
        if (Mc.serverPlayer(server) == null) {
            return;
        }
        if (!isTestWorldName(spec.world)) {
            rulesApplied = true;
            return;
        }
        rulesInFlight = true;
        try {
            if (!spec.menu) {
                try {
                    Actions.nopause();
                    if ("GuiIngameMenu".equals(Mc.screenNameSafe())) {
                        Actions.close();
                    }
                } catch (Throwable ignored) {
                }
            }
            Mc.postServer(server, new Runnable() {
                @Override
                public void run() {
                    try {
                        Object w = Mc.worldServerForPlayer(server);
                        if (w == null) {
                            return;
                        }
                        boolean diffOk = false;
                        try {
                            Class<?> diffCls = Class.forName("net.minecraft.world.EnumDifficulty");
                            Object diff = Enum.valueOf((Class) diffCls,
                                spec.difficulty != null ? spec.difficulty.toUpperCase() : "NORMAL");
                            server.getClass().getMethod("func_147139_a", diffCls).invoke(server, diff);
                            diffOk = true;
                        } catch (Throwable t) {
                            AgentMod.LOG.warn("E2EE-AGENT failed setting difficulty: " + t);
                        }
                        boolean mobOk = false;
                        try {
                            Object gr = w.getClass().getMethod("func_82736_K").invoke(w);
                            gr.getClass().getMethod("func_82764_b", String.class, String.class)
                                .invoke(gr, "doMobSpawning", spec.doMobSpawning ? "true" : "false");
                            mobOk = true;
                        } catch (Throwable t) {
                            AgentMod.LOG.warn("E2EE-AGENT failed setting doMobSpawning: " + t);
                        }
                        if (spec.recreate && isTestWorldName(spec.world)) {
                            try {
                                w.getClass().getMethod("func_72877_b", long.class).invoke(w, Long.valueOf(1000L));
                                Object wi = w.getClass().getMethod("func_72912_H").invoke(w);
                                wi.getClass().getMethod("func_76084_b", boolean.class).invoke(wi, Boolean.FALSE);
                                wi.getClass().getMethod("func_76069_a", boolean.class).invoke(wi, Boolean.FALSE);
                            } catch (Throwable ignored) {
                            }
                        }
                        if (diffOk && mobOk) {
                            rulesApplied = true;
                            AgentMod.LOG.info("E2EE-AGENT configured world rules (difficulty=" + spec.difficulty
                                + ", doMobSpawning=" + spec.doMobSpawning + ")");
                        } else if (++rulesAttempts >= 5) {
                            rulesApplied = true;
                            AgentMod.LOG.warn("E2EE-AGENT gave up applying world rules after " + rulesAttempts + " attempts");
                        }
                    } finally {
                        rulesInFlight = false;
                    }
                }
            });
        } catch (Throwable t) {
            rulesInFlight = false;
            AgentMod.LOG.warn("E2EE-AGENT failed scheduling test-world rules: " + t);
        }
    }

    static boolean deleteRecursive(File f) {
        if (f == null || !f.exists()) {
            return true;
        }
        File[] children = f.listFiles();
        if (children != null) {
            for (int i = 0; i < children.length; i++) {
                deleteRecursive(children[i]);
            }
        }
        return f.delete();
    }

    static void resetStateForRecreate() {
        state = ST_IDLE;
        targetWorld = null;
        queuedSpec = null;
        rulesApplied = false;
        rulesInFlight = false;
        rulesAttempts = 0;
    }

    private static Method findLaunchMethod(Object mc) {
        try {
            Method m = mc.getClass().getMethod("func_71371_a", String.class,
                String.class,
                Class.forName("net.minecraft.world.WorldSettings"));
            return m;
        } catch (Exception e) {
            for (Method m : mc.getClass().getMethods()) {
                Class<?>[] p = m.getParameterTypes();
                if (p.length == 3 && p[0] == String.class && p[1] == String.class) {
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
        return Mc.integratedServerSafe() != null;
    }

    private static boolean isMenuOrDisconnectedScreen() {
        String s = Mc.screenNameSafe();
        return "GuiMainMenu".equals(s)
            || "GuiCustom".equals(s)
            || "GuiWorldSelection".equals(s)
            || "GuiMultiplayer".equals(s)
            || "GuiDisconnected".equals(s)
            || Telemetry.isFatalScreen(s);
    }

    private static boolean worldExists(Object mc, String folder) {
        try {
            File dir = (File) ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName(MC), mc, "field_71412_D");
            return new File(new File(new File(dir, "saves"), folder), "level.dat").isFile();
        } catch (Exception e) {
            return true;
        }
    }

    private static void consumeWorldFiles() {
        try {
            File dir = Mc.gameDirSafe();
            for (String name : new String[] {"e2ee-world.json", "e2ee-world.txt"}) {
                File f = new File(dir, name);
                if (f.isFile() && f.delete()) {
                    AgentMod.LOG.info("E2EE-AGENT consumed " + name);
                }
            }
        } catch (Exception e) {
            AgentMod.LOG.warn("E2EE-AGENT world file not consumed: " + e);
        }
    }
}
