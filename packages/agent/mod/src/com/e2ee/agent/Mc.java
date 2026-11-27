package com.e2ee.agent;

import java.io.File;
import java.lang.reflect.Method;
import java.util.Queue;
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
    private static Method addScheduledTask;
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
            addScheduledTask = minecraftClass.getMethod(M_ADDSCHEDULED, Runnable.class);
            minecraft = inst;
            return inst;
        }
    }

    static Class<?> entityClass() throws Exception {
        minecraft();
        return entityClass;
    }

    static void drainModalQueue() {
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

    // Run job on the client thread, drained by BOTH Minecraft.addScheduledTask
    // AND ClientTick/DrawScreen hooks so modal screens do not stall callers.
    static <T> T sync(Callable<T> job, long timeoutMs) throws Exception {
        Object mc = minecraft();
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
        addScheduledTask.invoke(mc, once);
        try {
            return task.get(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (Throwable t) {
            started.set(true);
            task.cancel(false);
            throw t instanceof Exception ? (Exception) t : new RuntimeException(t);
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
