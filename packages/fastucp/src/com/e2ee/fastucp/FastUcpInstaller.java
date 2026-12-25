package com.e2ee.fastucp;

import java.lang.invoke.MethodHandle;
import java.lang.invoke.MethodHandles;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.URL;
import java.net.URLClassLoader;
import java.net.URLStreamHandler;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.zip.ZipEntry;
import jdk.internal.loader.Resource;
import jdk.internal.loader.URLClassPath;
import net.lenni0451.reflect.JavaBypass;
import net.lenni0451.reflect.Modules;
import net.minecraft.launchwrapper.Launch;

final class FastUcpInstaller {
    static final boolean STATS_FILE = "true".equalsIgnoreCase(System.getProperty("fastucp.statsFile", "false"));
    private static final String[] UCP_FIELDS = {"path", "unopenedUrls", "loaders", "lmap", "jarHandler", "closed"};
    private static final List<FastURLClassPath> INSTALLED = new ArrayList<>(2);

    record Handles(
        MethodHandle getLoader,
        MethodHandle loaderFindResource,
        MethodHandle loaderGetResource,
        Class<?> jarLoaderClass,
        MethodHandle jarLoaderGetJar
    ) {
        static Handles resolve(MethodHandles.Lookup lookup) throws ReflectiveOperationException {
            Class<URLClassPath> ucp = URLClassPath.class;
            Class<?> loader = Class.forName("jdk.internal.loader.URLClassPath$Loader");
            Class<?> jarLoader = Class.forName("jdk.internal.loader.URLClassPath$JarLoader");
            return new Handles(
                lookup.unreflect(method(ucp, "getLoader", int.class)),
                lookup.unreflect(method(loader, "findResource", String.class)),
                lookup.unreflect(method(loader, "getResource", String.class)),
                jarLoader,
                lookup.unreflectGetter(field(jarLoader, "jar"))
            );
        }
    }

    static void copyFields(URLClassPath from, URLClassPath to) throws ReflectiveOperationException {
        for (String name : UCP_FIELDS) {
            Field f = field(URLClassPath.class, name);
            f.set(to, f.get(from));
        }
    }

    static void install() throws Throwable {
        long t0 = System.nanoTime();
        Modules.openModule(Object.class, "jdk.internal.loader");
        Modules.openModule(Object.class, "java.net");

        MethodHandles.Lookup lookup = JavaBypass.TRUSTED_LOOKUP;
        if (lookup == null) {
            throw new IllegalStateException("JavaBypass.TRUSTED_LOOKUP is null");
        }
        Handles handles = Handles.resolve(lookup);
        warmClasses();

        int hooked = 0;
        if (hook("LaunchClassLoader", Launch.classLoader, URLClassLoader.class, lookup, handles)) {
            hooked++;
        }

        boolean hookApp = !"false".equalsIgnoreCase(System.getProperty("fastucp.hookApp", "true"));
        if (hookApp) {
            ClassLoader app = ClassLoader.getSystemClassLoader();
            if (app != null && app != Launch.classLoader) {
                try {
                    Class<?> builtin = Class.forName("jdk.internal.loader.BuiltinClassLoader");
                    if (hook("AppClassLoader", app, builtin, lookup, handles)) {
                        hooked++;
                    }
                } catch (Throwable t) {
                    FastUcpPlugin.LOG.warn("Could not hook AppClassLoader.ucp (continuing with LaunchClassLoader only)", t);
                }
            }
        }

        double ms = (System.nanoTime() - t0) / 1e6;
        FastUcpPlugin.LOG.info(
            "Installed FastURLClassPath on {} classloader(s) in {} ms (hookApp={})",
            hooked, String.format(Locale.ROOT, "%.1f", ms), hookApp);

        if (!INSTALLED.isEmpty()) {
            Runtime.getRuntime().addShutdownHook(new Thread(FastUcpInstaller::logStats, "FastUCP-Stats"));
            if (STATS_FILE) {
                Thread reporter = new Thread(FastUcpInstaller::statsLoop, "FastUCP-StatsWriter");
                reporter.setDaemon(true);
                reporter.start();
            }
        }
    }

    private static boolean hook(
        String label, ClassLoader cl, Class<?> owner, MethodHandles.Lookup lookup, Handles handles
    ) throws Throwable {
        if (!owner.isInstance(cl)) {
            return false;
        }
        Field fUcp = field(owner, "ucp");
        URLClassPath oldUcp = (URLClassPath) fUcp.get(cl);
        if (oldUcp == null || oldUcp instanceof FastURLClassPath) {
            return false;
        }
        FastURLClassPath fast = new FastURLClassPath(label, oldUcp, handles);
        lookup.unreflectSetter(fUcp).invoke(cl, fast);
        INSTALLED.add(fast);
        return true;
    }

    // Load hot-path helper classes before swapping any ucp field to avoid re-entrant classloading.
    private static void warmClasses() {
        Class<?>[] classes = {
            FastURLClassPath.class,
            FastURLClassPath.IndexSnapshot.class,
            FastURLClassPath.IndexedEnumeration.class,
            ConcurrentHashMap.class,
            HashMap.class,
            ArrayList.class,
            ArrayDeque.class,
            AtomicLong.class,
            JarFile.class,
            JarEntry.class,
            ZipEntry.class,
            Enumeration.class,
            URL.class,
            URLStreamHandler.class,
            Resource.class,
        };
        if (classes.length == 0) {
            throw new AssertionError();
        }
    }

    private static void statsLoop() {
        while (true) {
            try {
                Thread.sleep(20_000L);
                writeStatsFile();
            } catch (InterruptedException e) {
                return;
            }
        }
    }

    private static void writeStatsFile() {
        StringBuilder sb = new StringBuilder();
        for (FastURLClassPath f : INSTALLED) {
            sb.append(f.formatStats()).append(System.lineSeparator());
        }
        try {
            Path out = Path.of("logs", "fastucp-stats.log");
            Files.createDirectories(out.getParent());
            Files.writeString(out, sb.toString());
        } catch (Throwable ignored) {
        }
    }

    static void logStats() {
        for (FastURLClassPath f : INSTALLED) {
            FastUcpPlugin.LOG.info(f.formatStats());
        }
        if (STATS_FILE) {
            writeStatsFile();
        }
    }

    static Field field(Class<?> owner, String name) throws NoSuchFieldException {
        Field f = owner.getDeclaredField(name);
        f.setAccessible(true);
        return f;
    }

    private static Method method(Class<?> owner, String name, Class<?>... params) throws NoSuchMethodException {
        Method m = owner.getDeclaredMethod(name, params);
        m.setAccessible(true);
        return m;
    }
}
