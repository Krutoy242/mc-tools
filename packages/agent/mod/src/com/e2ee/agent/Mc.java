package com.e2ee.agent;

import java.io.File;
import java.lang.reflect.Method;
import java.util.List;
import java.util.Queue;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import com.google.gson.JsonObject;
import net.minecraftforge.fml.common.ObfuscationReflectionHelper;

// All net.minecraft access: prod runtime only, SRG names as strings.
// Class names (net.minecraft.*) are stable; member names come from
// MCP stable_39. No static MC refs, so plain javac stays working.
final class Mc {
    private Mc() {
    }

    // SRG names (stable_39): Minecraft.getMinecraft / .addScheduledTask /
    // .player / Entity.posX|posY|posZ / rotationYaw|rotationPitch / getHealth
    private static final String M_GETMINECRAFT = "func_71410_x";
    private static final String M_ADDSCHEDULED = "func_152344_a";
    private static final String F_PLAYER = "field_71439_g";
    private static final String F_DIMENSION = "field_71093_bK";
    private static final String F_POSX = "field_70165_t";
    private static final String F_POSY = "field_70163_u";
    private static final String F_POSZ = "field_70161_v";
    private static final String F_YAW = "field_70177_z";
    private static final String F_PITCH = "field_70125_A";
    private static final String M_GETHEALTH = "func_110143_aJ";

    private static Class<?> minecraftClass;
    private static Class<?> entityClass;
    private static Class<?> livingClass;
    private static volatile Object minecraft;
    private static volatile Thread clientThread;
    private static final Queue<Runnable> MODAL_QUEUE = new ConcurrentLinkedQueue<Runnable>();
    private static final Object MC_LOCK = new Object();

    static Object minecraft() throws Exception {
        Object mc = minecraft;
        if (mc != null) {
            return mc;
        }
        synchronized (MC_LOCK) {
            if (minecraft != null) {
                return minecraft;
            }
            minecraftClass = Class.forName("net.minecraft.client.Minecraft");
            // Declaring classes: leaf lookup misses inherited fields.
            entityClass = Class.forName("net.minecraft.entity.Entity");
            livingClass = Class.forName("net.minecraft.entity.EntityLivingBase");
            Object inst = minecraftClass.getMethod(M_GETMINECRAFT).invoke(null);
            minecraft = inst;
            return inst;
        }
    }

    static Class<?> entityClass() throws Exception {
        minecraft();
        return entityClass;
    }

    static Class<?> livingClass() throws Exception {
        minecraft();
        return livingClass;
    }

    static Thread clientThreadSafe() {
        return clientThread;
    }

    static void drainModalQueue() {
        clientThread = Thread.currentThread();
        Runnable r;
        while ((r = MODAL_QUEUE.poll()) != null) {
            try {
                r.run();
            } catch (Throwable ignored) {
            }
        }
    }

    static <T> T sync(Callable<T> job) throws Exception {
        return sync(job, 5000L);
    }

    // Run job on the client thread via MODAL_QUEUE (drained in ClientTickEvent,
    // RenderTickEvent, and DrawScreenEvent) — intentionally NOT via
    // Minecraft.addScheduledTask, which holds synchronized(scheduledTasks)
    // during runGameLoop and deadlocks if anything inside waits on Netty/server
    // callbacks that also invoke addScheduledTask.
    static <T> T sync(Callable<T> job, long timeoutMs) throws Exception {
        Object mc = minecraft();
        if (Thread.currentThread() == clientThread) {
            return job.call();
        }
        try {
            if (Boolean.TRUE.equals(mc.getClass().getMethod("func_152345_ab").invoke(mc))) {
                clientThread = Thread.currentThread();
                return job.call();
            }
        } catch (Throwable ignored) {
        }
        final FutureTask<T> task = new FutureTask<T>(job);
        final AtomicBoolean started = new AtomicBoolean(false);
        Runnable once = new Runnable() {
            @Override
            public void run() {
                if (started.compareAndSet(false, true)) {
                    task.run();
                }
            }
        };
        MODAL_QUEUE.add(once);
        try {
            return task.get(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (Throwable t) {
            started.set(true);
            task.cancel(false);
            throw t instanceof Exception ? (Exception) t : new RuntimeException(t);
        }
    }

    static void postServer(Object server, Runnable job) throws Exception {
        Method addTask;
        try {
            addTask = server.getClass().getMethod("func_152344_a", Runnable.class);
        } catch (NoSuchMethodException e) {
            addTask = null;
            for (Method m : server.getClass().getMethods()) {
                Class<?>[] p = m.getParameterTypes();
                if (p.length == 1 && p[0] == Runnable.class) {
                    addTask = m;
                    break;
                }
            }
        }
        if (addTask == null) {
            throw new IllegalStateException("no addScheduledTask on server");
        }
        addTask.invoke(server, job);
    }

    static <T> T syncServer(Object server, Callable<T> job, long timeoutMs) throws Exception {
        try {
            if (Boolean.TRUE.equals(server.getClass().getMethod("func_152345_ab").invoke(server))) {
                return job.call();
            }
        } catch (Throwable ignored) {
        }
        if (isGamePausedSafe()) {
            throw new IllegalStateException("game is paused (" + screenNameSafe() + ") — unpause with nopause or close the blocking screen first");
        }
        FutureTask<T> task = new FutureTask<T>(job);
        postServer(server, task);
        try {
            return task.get(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (Throwable t) {
            task.cancel(false);
            throw t instanceof Exception ? (Exception) t : new RuntimeException(t);
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static Object integratedServerSafe() {
        try {
            Object mc = minecraft();
            Object srv = ObfuscationReflectionHelper.getPrivateValue(
                (Class) minecraftClass, mc, "field_71437_Z");
            if (srv == null) {
                return null;
            }
            try {
                Object stopped = srv.getClass().getMethod("func_71241_aa").invoke(srv);
                if (Boolean.TRUE.equals(stopped)) {
                    return null;
                }
            } catch (Throwable ignored) {
            }
            return srv;
        } catch (Throwable ignored) {
            return null;
        }
    }

    static int playerDimensionSafe() {
        try {
            Object mc = minecraft();
            @SuppressWarnings({"unchecked", "rawtypes"})
            Object p = ObfuscationReflectionHelper.getPrivateValue(
                (Class) minecraftClass, mc, F_PLAYER);
            if (p == null) {
                return 0;
            }
            Object dim = ObfuscationReflectionHelper.getPrivateValue(
                (Class) entityClass, p, F_DIMENSION);
            return dim instanceof Number ? ((Number) dim).intValue() : 0;
        } catch (Throwable ignored) {
            return 0;
        }
    }

    static Object worldServerByDim(Object server, int dim) {
        if (server == null) {
            return null;
        }
        try {
            Method getWorld = server.getClass().getMethod("func_71218_a", int.class);
            Object w = getWorld.invoke(server, Integer.valueOf(dim));
            if (w != null) {
                return w;
            }
            if (dim != 0) {
                return getWorld.invoke(server, Integer.valueOf(0));
            }
        } catch (Throwable ignored) {
        }
        for (Method m : server.getClass().getMethods()) {
            Class<?>[] ps = m.getParameterTypes();
            if (ps.length == 1 && ps[0] == int.class
                && m.getReturnType().getName().startsWith("net.minecraft.world.")) {
                try {
                    Object w = m.invoke(server, Integer.valueOf(dim));
                    if (w != null) {
                        return w;
                    }
                    if (dim != 0) {
                        w = m.invoke(server, Integer.valueOf(0));
                        if (w != null) {
                            return w;
                        }
                    }
                } catch (Exception ignored2) {
                }
            }
        }
        return null;
    }

    static Object worldServerForPlayer(Object server) {
        return worldServerByDim(server, playerDimensionSafe());
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static Object serverPlayer(Object server) {
        if (server == null) {
            return null;
        }
        try {
            Object playerList = server.getClass().getMethod("func_184103_al").invoke(server);
            if (playerList == null) {
                return null;
            }
            List<Object> players = (List<Object>) playerList.getClass().getMethod("func_181057_v").invoke(playerList);
            if (players == null || players.isEmpty()) {
                return null;
            }
            UUID clientUuid = null;
            try {
                Object cp = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) minecraftClass, minecraft(), F_PLAYER);
                if (cp != null) {
                    clientUuid = (UUID) cp.getClass().getMethod("func_110124_au").invoke(cp);
                }
            } catch (Throwable ignored) {
            }
            if (clientUuid != null) {
                for (int i = 0; i < players.size(); i++) {
                    Object sp = players.get(i);
                    UUID u = (UUID) sp.getClass().getMethod("func_110124_au").invoke(sp);
                    if (clientUuid.equals(u)) {
                        return sp;
                    }
                }
            }
            return players.get(0);
        } catch (Throwable ignored) {
            return null;
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static String activeWorldFolderSafe() {
        try {
            Object mc = minecraft();
            Object srv = ObfuscationReflectionHelper.getPrivateValue(
                (Class) minecraftClass, mc, "field_71437_Z");
            if (srv != null) {
                try {
                    Object name = srv.getClass().getMethod("func_71270_I").invoke(srv);
                    if (name instanceof String && !((String) name).isEmpty()) {
                        return (String) name;
                    }
                } catch (Throwable ignored) {
                }
            }
            Object root = net.minecraftforge.common.DimensionManager.getCurrentSaveRootDirectory();
            if (root instanceof File) {
                String n = ((File) root).getName();
                if (!n.isEmpty()) {
                    return n;
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    static File gameDirSafe() {
        try {
            Object mc = minecraft();
            Object d = ObfuscationReflectionHelper.getPrivateValue(
                (Class) minecraftClass, mc, "field_71412_D");
            if (d instanceof File) {
                return (File) d;
            }
        } catch (Throwable ignored) {
        }
        return new File(".");
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static Object currentScreenSafe() {
        try {
            Object mc = minecraft();
            return ObfuscationReflectionHelper.getPrivateValue(
                (Class) minecraftClass, mc, "field_71462_r");
        } catch (Throwable ignored) {
            return null;
        }
    }

    static String screenNameSafe() {
        return Telemetry.simpleClassName(currentScreenSafe());
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static boolean isInWorldSafe() {
        try {
            Object mc = minecraft();
            Object world = ObfuscationReflectionHelper.getPrivateValue(
                (Class) minecraftClass, mc, "field_71441_e");
            Object p = ObfuscationReflectionHelper.getPrivateValue(
                (Class) minecraftClass, mc, F_PLAYER);
            return world != null && p != null;
        } catch (Throwable ignored) {
            return false;
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static boolean isGamePausedSafe() {
        try {
            Object mc = minecraft();
            Object v = ObfuscationReflectionHelper.getPrivateValue(
                (Class) minecraftClass, mc, "field_71445_n");
            return Boolean.TRUE.equals(v);
        } catch (Throwable ignored) {
            return false;
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static int[] displaySizeSafe() {
        try {
            Object mc = minecraft();
            int w = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                (Class) minecraftClass, mc, "field_71443_c")).intValue();
            int h = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                (Class) minecraftClass, mc, "field_71440_d")).intValue();
            return new int[] {w, h};
        } catch (Throwable ignored) {
            return new int[] {0, 0};
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static Object player() throws Exception {
        Object mc = minecraft();
        // Raw Class: T infers to Object, no cast maze.
        Object p = ObfuscationReflectionHelper.getPrivateValue(
            (Class) minecraftClass, mc, F_PLAYER);
        if (p == null) {
            throw new IllegalStateException("no player (main menu?)");
        }
        return p;
    }

    static double d(Object o, String srg) {
        Object v = ObfuscationReflectionHelper.getPrivateValue(
            (Class) entityClass, o, srg);
        return ((Number) v).doubleValue();
    }

    static float f(Object o, String srg) {
        Object v = ObfuscationReflectionHelper.getPrivateValue(
            (Class) entityClass, o, srg);
        return ((Number) v).floatValue();
    }

    // {"x":..,"y":..,"z":..,"yaw":..,"pitch":..,"health":..,"screen":..} on client thread.
    // screen = simple class name of the open GuiScreen, or "none".
    static JsonObject posJson() throws Exception {
        return sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object p = player();
                JsonObject o = SocketServer.ok();
                o.addProperty("x", d(p, F_POSX));
                o.addProperty("y", d(p, F_POSY));
                o.addProperty("z", d(p, F_POSZ));
                o.addProperty("yaw", f(p, F_YAW));
                o.addProperty("pitch", f(p, F_PITCH));
                Method gh = livingClass.getMethod(M_GETHEALTH);
                o.addProperty("health", ((Number) gh.invoke(p)).floatValue());
                o.addProperty("screen", screenName());
                return o;
            }
        });
    }

    static String screenName() throws Exception {
        Object mc = minecraft();
        Object screen = ObfuscationReflectionHelper.getPrivateValue(
            (Class) minecraftClass, mc, "field_71462_r");
        if (screen == null) {
            return "none";
        }
        String name = screen.getClass().getName();
        int dot = name.lastIndexOf('.');
        return dot >= 0 ? name.substring(dot + 1) : name;
    }
}
