package com.e2ee.agent;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.lang.management.ClassLoadingMXBean;
import java.lang.management.CompilationMXBean;
import java.lang.management.GarbageCollectorMXBean;
import java.lang.management.ManagementFactory;
import java.lang.management.MemoryMXBean;
import java.lang.management.MemoryPoolMXBean;
import java.lang.management.MemoryUsage;
import java.lang.management.ThreadInfo;
import java.lang.management.ThreadMXBean;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Compact JVM/host performance snapshots for automation logging.
 *
 * Fast snapshots are MXBean-only (roughly 20 ms end-to-end over the socket
 * with ~75 threads, far inside the 500 ms fast budget). Deep snapshots sleep for
 * a bounded window to compute per-thread CPU shares and are hard-capped so a
 * socket request stays within the 4 s diagnostic budget. Flare and LagGoggles
 * are read through cached reflection: the mod must keep building with
 * `javac --release 8` against Forge/Gson only.
 */
final class PerfMonitor {
    private static final long MB = 1024L * 1024L;
    private static final Object FAST_LOCK = new Object();
    private static final Object STATE_LOCK = new Object();
    private static final Object HEARTBEAT_LOCK = new Object();
    private static final Object THREAD_NAME_LOCK = new Object();

    private static final MemoryMXBean MEMORY = ManagementFactory.getMemoryMXBean();
    private static final ThreadMXBean THREADS = ManagementFactory.getThreadMXBean();
    private static final ClassLoadingMXBean CLASSES = ManagementFactory.getClassLoadingMXBean();
    private static final CompilationMXBean COMPILATION = ManagementFactory.getCompilationMXBean();
    private static final List<GarbageCollectorMXBean> GC_BEANS = ManagementFactory.getGarbageCollectorMXBeans();
    private static final List<MemoryPoolMXBean> POOL_BEANS = ManagementFactory.getMemoryPoolMXBeans();
    private static final java.lang.management.OperatingSystemMXBean OS = ManagementFactory.getOperatingSystemMXBean();
    private static final int CORES = Math.max(1, Runtime.getRuntime().availableProcessors());

    private static final Method M_PROC_CPU_LOAD = findMethod("getProcessCpuLoad");
    private static final Method M_PROC_CPU_TIME = findMethod("getProcessCpuTime");
    private static final Method M_PROC_VMEM = findMethod("getCommittedVirtualMemorySize");
    private static final Method M_SYS_CPU_LOAD = findMethod("getCpuLoad", "getSystemCpuLoad");
    private static final Method M_TOTAL_MEM = findMethod("getTotalMemorySize", "getTotalPhysicalMemorySize");
    private static final Method M_FREE_MEM = findMethod("getFreeMemorySize", "getFreePhysicalMemorySize");
    private static final Class<?> BUF_POOL_CLASS = loadClass("java.lang.management.BufferPoolMXBean");
    private static final Method M_BUF_POOLS = findBufferPools();
    private static final Method M_BUF_NAME = findMethodOn(BUF_POOL_CLASS, "getName");
    private static final Method M_BUF_USED = findMethodOn(BUF_POOL_CLASS, "getMemoryUsed");

    private static volatile Snap lastFast;
    private static volatile Snap lastState;
    private static volatile Snap lastHeartbeat;
    private static volatile boolean threadCpuAvailable = THREADS.isThreadCpuTimeSupported();
    private static final Map<Long, String> THREAD_NAMES = new HashMap<Long, String>();

    private static final Object TPS_LOCK = new Object();
    private static final Object LG_LOCK = new Object();
    private static volatile boolean tpsResolved;
    private static volatile boolean lgResolved;
    private static Method mFlareGetInstance;
    private static Method mFlareTickStatistics;
    private static Method mTps5Sec;
    private static Method mDuration10Sec;
    private static Method mMean;
    private static volatile Object flareApi;
    private static Object sideServer;
    private static Object tickAll;
    private static Method mIsProfiling;
    private static Method mGetLatestResult;
    private static Method mGetTotalTime;
    private static Method mGetTickCount;
    private static Method mGetTps;

    private PerfMonitor() {
    }

    /** Baseline captured before a command; passed to commandDelta() after it returns. */
    static final class Snap {
        final long wallNanos;
        final long procCpuNanos;
        final long procVmem;
        final long gcCount;
        final long fullGcCount;
        final long gcMs;
        final long jitMs;
        final long loaded;
        final long totalLoaded;
        final long unloaded;
        final long heapUsed;
        final long heapMax;
        final long metaUsed;
        final long metaCommitted;
        final long ccsUsed;
        final long ccsCommitted;
        final long directBytes;
        final long hostTotal;
        final long hostFree;
        final double procCpuLoad;
        final double sysCpuLoad;
        final Map<Long, Long> threadCpu;
        final Map<String, long[]> gcByName;

        Snap(long wallNanos, long procCpuNanos, long procVmem, long gcCount, long fullGcCount, long gcMs, long jitMs, long loaded, long totalLoaded,
             long unloaded, long heapUsed, long heapMax, long metaUsed, long metaCommitted,
             long ccsUsed, long ccsCommitted, long directBytes, long hostTotal, long hostFree,
             double procCpuLoad, double sysCpuLoad, Map<Long, Long> threadCpu,
             Map<String, long[]> gcByName) {
            this.wallNanos = wallNanos;
            this.procCpuNanos = procCpuNanos;
            this.procVmem = procVmem;
            this.gcCount = gcCount;
            this.fullGcCount = fullGcCount;
            this.gcMs = gcMs;
            this.jitMs = jitMs;
            this.loaded = loaded;
            this.totalLoaded = totalLoaded;
            this.unloaded = unloaded;
            this.heapUsed = heapUsed;
            this.heapMax = heapMax;
            this.metaUsed = metaUsed;
            this.metaCommitted = metaCommitted;
            this.ccsUsed = ccsUsed;
            this.ccsCommitted = ccsCommitted;
            this.directBytes = directBytes;
            this.hostTotal = hostTotal;
            this.hostFree = hostFree;
            this.procCpuLoad = procCpuLoad;
            this.sysCpuLoad = sysCpuLoad;
            this.threadCpu = threadCpu;
            this.gcByName = gcByName;
        }
    }

    static Snap mark() {
        long wall = System.nanoTime();
        long procCpu = invokeLong(M_PROC_CPU_TIME, OS, -1L);
        long gcCount = 0L;
        long fullGcCount = 0L;
        long gcMs = 0L;
        Map<String, long[]> gcByName = new HashMap<String, long[]>();
        for (GarbageCollectorMXBean g : GC_BEANS) {
            String name = g.getName();
            long c = Math.max(0L, g.getCollectionCount());
            long t = Math.max(0L, g.getCollectionTime());
            gcByName.put(name, new long[]{c, t});
            // Concurrent * Cycles beans report cycle wall time, not STW pauses.
            if (name != null && name.endsWith("Cycles")) {
                continue;
            }
            gcCount += c;
            gcMs += t;
            if (isFullGcBean(name)) {
                fullGcCount += c;
            }
        }

        long jitMs = COMPILATION == null ? -1L : COMPILATION.getTotalCompilationTime();

        MemoryUsage heap = MEMORY.getHeapMemoryUsage();
        long heapMax = heap.getMax() > 0 ? heap.getMax() : Runtime.getRuntime().maxMemory();
        long metaUsed = 0L;
        long metaCommitted = 0L;
        long ccsUsed = 0L;
        long ccsCommitted = 0L;
        for (MemoryPoolMXBean p : POOL_BEANS) {
            String n = p.getName();
            if (n == null) {
                continue;
            }
            MemoryUsage u = p.getUsage();
            if (u == null) {
                continue;
            }
            if ("Metaspace".equals(n)) {
                metaUsed = u.getUsed();
                metaCommitted = u.getCommitted();
            } else if ("Compressed Class Space".equals(n)) {
                ccsUsed = u.getUsed();
                ccsCommitted = u.getCommitted();
            }
        }

        long direct = 0L;
        if (M_BUF_POOLS != null && M_BUF_NAME != null && M_BUF_USED != null) {
            try {
                Object pools = M_BUF_POOLS.invoke(null, BUF_POOL_CLASS);
                if (pools instanceof Iterable) {
                    for (Object pool : (Iterable<?>) pools) {
                        if ("direct".equals(String.valueOf(M_BUF_NAME.invoke(pool)))) {
                            direct = ((Number) M_BUF_USED.invoke(pool)).longValue();
                        }
                    }
                }
            } catch (Throwable ignored) {
            }
        }

        Map<Long, Long> threadCpu = collectThreadCpu();
        return new Snap(
            wall,
            procCpu,
            invokeLong(M_PROC_VMEM, OS, -1L),
            gcCount,
            fullGcCount,
            gcMs,
            jitMs,
            CLASSES.getLoadedClassCount(),
            CLASSES.getTotalLoadedClassCount(),
            CLASSES.getUnloadedClassCount(),
            heap.getUsed(),
            heapMax,
            metaUsed,
            metaCommitted,
            ccsUsed,
            ccsCommitted,
            direct,
            invokeLong(M_TOTAL_MEM, OS, -1L),
            invokeLong(M_FREE_MEM, OS, -1L),
            invokeDouble(M_PROC_CPU_LOAD, OS, -1.0),
            invokeDouble(M_SYS_CPU_LOAD, OS, -1.0),
            threadCpu,
            gcByName
        );
    }

    /** Instant compact snapshot for on-demand state/perf queries. */
    static JsonObject fastSnapshot() {
        synchronized (FAST_LOCK) {
            Snap now = mark();
            Snap prev = lastFast;
            lastFast = now;
            return compact(prev, now, prev == null ? 0L : now.wallNanos - prev.wallNanos, true);
        }
    }

    /** Dedicated baseline for mc status polls, independent of mc perf. */
    static JsonObject stateSnapshot() {
        synchronized (STATE_LOCK) {
            Snap now = mark();
            Snap prev = lastState;
            lastState = now;
            return compact(prev, now, prev == null ? 0L : now.wallNanos - prev.wallNanos, true);
        }
    }

    /** Dedicated watchdog baseline so state/perf polls do not truncate 30s heartbeat deltas. */
    static JsonObject heartbeatSnapshot() {
        synchronized (HEARTBEAT_LOCK) {
            Snap now = mark();
            Snap prev = lastHeartbeat;
            lastHeartbeat = now;
            return compact(prev, now, prev == null ? 0L : now.wallNanos - prev.wallNanos, true);
        }
    }

    /** Delta for one socket command; does not disturb socket/heartbeat baselines. */
    static JsonObject commandDelta(Snap before, Snap after) {
        return compact(before, after, before == null ? 0L : after.wallNanos - before.wallNanos, true);
    }

    /** Bounded 0.25-1.5 s sampling window: keeps CLI + socket end-to-end inside 4 s. */
    static JsonObject deepSnapshot(int sampleMs) {
        int window = Math.max(250, Math.min(1500, sampleMs));
        Snap a = mark();
        try {
            Thread.sleep(window);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
        }
        Snap b = mark();
        long wallNanos = Math.max(1L, b.wallNanos - a.wallNanos);
        JsonObject o = compact(a, b, wallNanos, true);
        o.add("top", topThreads(a, b, wallNanos, 5));
        o.add("gcByCollector", gcByCollector(a, b));
        o.add("pools", memoryPools());
        String nativeCpu = nativeCpu(a, b, wallNanos);
        if (nativeCpu != null) {
            o.addProperty("jvmCpu", nativeCpu);
        }
        o.addProperty("windowMs", wallNanos / 1_000_000L);
        return o;
    }

    static JsonObject handle(JsonObject req) {
        boolean deep = SocketServer.rb(req, "deep");
        int sampleMs = SocketServer.hasVal(req, "sampleMs") ? (int) SocketServer.rn(req, "sampleMs") : 1000;
        JsonObject out = new JsonObject();
        out.addProperty("ok", true);
        out.add("perf", deep ? deepSnapshot(sampleMs) : fastSnapshot());
        return out;
    }

    private static JsonObject compact(Snap prev, Snap now, long wallNanos, boolean withTps) {
        JsonObject o = new JsonObject();
        double windowMs = wallNanos / 1_000_000.0;
        double procPct = procCpuPct(prev, now);
        double sysPct = now.sysCpuLoad >= 0.0 ? now.sysCpuLoad * 100.0 : -1.0;
        if (procPct >= 0.0 || sysPct >= 0.0) {
            o.addProperty("cpu", (procPct >= 0.0 ? String.format(Locale.ROOT, "p%.0f", procPct) : "p?")
                + (sysPct >= 0.0 ? String.format(Locale.ROOT, "/s%.0f", sysPct) : "/s?")
                + " " + CORES + "c");
        }
        long heapMax = now.heapMax > 0 ? now.heapMax : 1L;
        o.addProperty("heap", (now.heapUsed / MB) + "/" + (heapMax / MB) + "M "
            + Math.round(now.heapUsed * 100.0 / heapMax) + "%");
        if (now.metaCommitted > 0) {
            o.addProperty("meta", (now.metaUsed / MB) + "/" + (now.metaCommitted / MB) + "M");
        }
        if (now.ccsCommitted > 0) {
            o.addProperty("ccs", (now.ccsUsed / MB) + "/" + (now.ccsCommitted / MB) + "M");
        }
        if (now.directBytes > 0) {
            o.addProperty("buf", "direct " + (now.directBytes / MB) + "M");
        }
        if (now.procVmem > 0) {
            o.addProperty("proc", (now.procVmem / MB) + "M");
        }
        if (now.hostTotal > 0) {
            long used = now.hostFree >= 0 ? now.hostTotal - now.hostFree : -1L;
            o.addProperty("ram", used >= 0
                ? String.format(Locale.ROOT, "%.1f/%.1fG", used / 1073741824.0, now.hostTotal / 1073741824.0)
                : String.format(Locale.ROOT, "?/%.1fG", now.hostTotal / 1073741824.0));
        }
        if (prev != null && wallNanos > 0) {
            long dc = Math.max(0L, now.gcCount - prev.gcCount);
            long df = Math.max(0L, now.fullGcCount - prev.fullGcCount);
            long dt = Math.max(0L, now.gcMs - prev.gcMs);
            o.addProperty("gc", String.format(Locale.ROOT, "+%d#%s %dms %d%%", dc,
                df > 0 ? " !" + df + "F" : "", dt,
                Math.min(100L, Math.round(dt * 100.0 / Math.max(1.0, windowMs)))));
            o.addProperty("cls", String.format(Locale.ROOT, "%.1fk +%d/-%d", now.loaded / 1000.0,
                Math.max(0L, now.totalLoaded - prev.totalLoaded),
                Math.max(0L, now.unloaded - prev.unloaded)));
        } else {
            o.addProperty("cls", String.format(Locale.ROOT, "%.1fk", now.loaded / 1000.0));
        }
        if (prev != null && wallNanos > 0 && now.jitMs >= 0 && prev.jitMs >= 0) {
            long dj = Math.max(0L, now.jitMs - prev.jitMs);
            if (dj > 0) {
                o.addProperty("jit", "+" + dj + "ms");
            }
        }
        o.addProperty("thr", threadSummary(prev, now, wallNanos));
        if (withTps) {
            String tps = flareTps();
            if (tps != null) {
                o.addProperty("tps", tps);
            }
            o.addProperty("lg", lagGoggles());
        }
        return o;
    }

    private static double procCpuPct(Snap prev, Snap now) {
        if (prev != null && now.procCpuNanos >= 0 && prev.procCpuNanos >= 0) {
            long wall = now.wallNanos - prev.wallNanos;
            if (wall > 0) {
                return Math.max(0.0, Math.min(100.0,
                    (now.procCpuNanos - prev.procCpuNanos) * 100.0 / (wall * (double) CORES)));
            }
        }
        return now.procCpuLoad >= 0.0 ? Math.min(100.0, now.procCpuLoad * 100.0) : -1.0;
    }

    private static String threadSummary(Snap prev, Snap now, long windowNanos) {
        int live = THREADS.getThreadCount();
        if (prev == null || windowNanos <= 0 || now.threadCpu.isEmpty()) {
            return live + " live";
        }
        long bestId = -1L;
        double best = -1.0;
        for (Map.Entry<Long, Long> e : now.threadCpu.entrySet()) {
            Long before = prev.threadCpu.get(e.getKey());
            long delta = before == null ? Math.min(e.getValue(), windowNanos) : e.getValue() - before;
            if (delta <= 0) {
                continue;
            }
            double pct = delta * 100.0 / windowNanos;
            if (pct > best) {
                best = pct;
                bestId = e.getKey();
            }
        }
        if (bestId < 0 || best < 0.0) {
            return live + " live";
        }
        return live + " top:" + shortThread(bestId) + "=" + Math.round(best) + "%";
    }

    private static JsonArray topThreads(Snap prev, Snap now, long windowNanos, int limit) {
        List<Map.Entry<Long, Double>> tops = new ArrayList<Map.Entry<Long, Double>>();
        for (Map.Entry<Long, Long> e : now.threadCpu.entrySet()) {
            Long before = prev.threadCpu.get(e.getKey());
            long delta = before == null ? Math.min(e.getValue(), windowNanos) : e.getValue() - before;
            if (delta <= 0) {
                continue;
            }
            double pct = delta * 100.0 / windowNanos;
            if (pct >= 1.0) {
                tops.add(new java.util.AbstractMap.SimpleImmutableEntry<Long, Double>(e.getKey(), pct));
            }
        }
        Collections.sort(tops, new Comparator<Map.Entry<Long, Double>>() {
            @Override
            public int compare(Map.Entry<Long, Double> a, Map.Entry<Long, Double> b) {
                return Double.compare(b.getValue(), a.getValue());
            }
        });
        JsonArray arr = new JsonArray();
        for (int i = 0; i < tops.size() && i < limit; i++) {
            Map.Entry<Long, Double> e = tops.get(i);
            arr.add(shortThread(e.getKey()) + "=" + Math.round(e.getValue()) + "%");
        }
        return arr;
    }

    private static boolean isFullGcBean(String name) {
        return "G1 Old Generation".equals(name)
            || "PS MarkSweep".equals(name)
            || "MarkSweepCompact".equals(name)
            || "ConcurrentMarkSweep".equals(name)
            || "Serial Old".equals(name);
    }

    private static JsonObject gcByCollector(Snap a, Snap b) {
        JsonObject o = new JsonObject();
        for (Map.Entry<String, long[]> e : b.gcByName.entrySet()) {
            long[] before = a.gcByName.get(e.getKey());
            if (before == null) {
                continue;
            }
            long dc = Math.max(0L, e.getValue()[0] - before[0]);
            long dt = Math.max(0L, e.getValue()[1] - before[1]);
            if (dc > 0 || dt > 0) {
                o.addProperty(e.getKey(), "+" + dc + "# " + dt + "ms");
            }
        }
        return o;
    }

    /** CPU spent outside enumerated Java threads: GC/VM/compiler natives. */
    private static String nativeCpu(Snap a, Snap b, long windowNanos) {
        if (a.procCpuNanos < 0 || b.procCpuNanos < 0 || windowNanos <= 0) {
            return null;
        }
        long threadNanos = 0L;
        for (Map.Entry<Long, Long> e : b.threadCpu.entrySet()) {
            Long before = a.threadCpu.get(e.getKey());
            threadNanos += before == null ? Math.min(e.getValue(), windowNanos) : Math.max(0L, e.getValue() - before);
        }
        long unattributed = Math.max(0L, (b.procCpuNanos - a.procCpuNanos) - threadNanos);
        return (unattributed / 1_000_000L) + "ms "
            + Math.round(unattributed * 100.0 / (windowNanos * (double) CORES)) + "%";
    }

    private static JsonObject memoryPools() {
        JsonObject o = new JsonObject();
        for (MemoryPoolMXBean p : POOL_BEANS) {
            MemoryUsage u = p.getUsage();
            if (u != null && u.getCommitted() > 0) {
                o.addProperty(p.getName(), (u.getUsed() / MB) + "/" + (u.getCommitted() / MB) + "M");
            }
        }
        return o;
    }

    private static Map<Long, Long> collectThreadCpu() {
        Map<Long, Long> out = new HashMap<Long, Long>();
        if (!threadCpuAvailable) {
            return out;
        }
        try {
            if (!THREADS.isThreadCpuTimeEnabled()) {
                THREADS.setThreadCpuTimeEnabled(true);
            }
            long[] ids = THREADS.getAllThreadIds();
            if (ids == null) {
                return out;
            }
            List<Long> missing = new ArrayList<Long>();
            Set<Long> live = new HashSet<Long>(ids.length * 2);
            synchronized (THREAD_NAME_LOCK) {
                for (long id : ids) {
                    live.add(id);
                    if (!THREAD_NAMES.containsKey(id)) {
                        missing.add(id);
                    }
                }
                THREAD_NAMES.keySet().retainAll(live);
            }
            if (!missing.isEmpty()) {
                long[] missArr = new long[missing.size()];
                for (int i = 0; i < missing.size(); i++) {
                    missArr[i] = missing.get(i).longValue();
                }
                ThreadInfo[] infos = THREADS.getThreadInfo(missArr);
                synchronized (THREAD_NAME_LOCK) {
                    for (int i = 0; i < missArr.length; i++) {
                        if (infos != null && i < infos.length && infos[i] != null) {
                            THREAD_NAMES.put(missArr[i], infos[i].getThreadName());
                        }
                    }
                }
            }
            for (long id : ids) {
                long cpu = THREADS.getThreadCpuTime(id);
                if (cpu >= 0) {
                    out.put(id, cpu);
                }
            }
        } catch (Throwable t) {
            threadCpuAvailable = false;
        }
        return out;
    }

    private static String shortThread(long id) {
        String name;
        synchronized (THREAD_NAME_LOCK) {
            name = THREAD_NAMES.get(id);
        }
        if (name == null) {
            return "t" + id;
        }
        if ("Server thread".equals(name)) return "Srv";
        if ("Client thread".equals(name)) return "Cli";
        if ("Render thread".equals(name)) return "Rnd";
        if (name.startsWith("C2 CompilerThread")) return "C2";
        if (name.startsWith("C1 CompilerThread")) return "C1";
        if (name.startsWith("GC Thread")) return "GC";
        if (name.startsWith("G1 ")) return "GC";
        if (name.startsWith("Reference Handler")) return "Ref";
        if (name.startsWith("Finalizer")) return "Fin";
        if (name.startsWith("e2ee-agent-")) return "Agt";
        if (name.startsWith("Thread-")) {
            String n = name.substring(7).trim();
            return n.isEmpty() ? "Thr" : ("T" + (n.length() > 5 ? n.substring(0, 5) : n));
        }
        String s = name.replace(" thread", "").replace("Thread", "").trim();
        while (s.startsWith("-")) {
            s = s.substring(1).trim();
        }
        if (s.length() > 6) {
            s = s.substring(0, 6);
        }
        while (s.endsWith("-")) {
            s = s.substring(0, s.length() - 1);
        }
        return s.isEmpty() ? "?" : s;
    }

    private static String flareTps() {
        if (!tpsResolved && Telemetry.isFmlLoaded()) {
            resolveTps();
        }
        if (mFlareTickStatistics == null || mFlareGetInstance == null) {
            return null;
        }
        try {
            Object api = flareApi;
            if (api == null) {
                api = mFlareGetInstance.invoke(null);
                if (api == null) {
                    return null;
                }
                flareApi = api;
            }
            Object stats = mFlareTickStatistics.invoke(api, sideServer, tickAll);
            if (stats == null) {
                return null;
            }
            double tps = ((Number) mTps5Sec.invoke(stats)).doubleValue();
            Object dur = mDuration10Sec.invoke(stats);
            if (dur == null) {
                return String.format(Locale.ROOT, "%.1f", tps);
            }
            // Flare's DoubleAverageInfo is already in milliseconds.
            double meanMs = ((Number) mMean.invoke(dur)).doubleValue();
            return String.format(Locale.ROOT, "%.1f/%.1fms", tps, meanMs);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static void resolveTps() {
        synchronized (TPS_LOCK) {
            if (tpsResolved) {
                return;
            }
            try {
                Class<?> apiCls = loadClass("com.cleanroommc.flare.api.FlareAPI");
                Class<?> sideCls = loadClass("net.minecraftforge.fml.relauncher.Side");
                Class<?> tickCls = loadClass("com.cleanroommc.flare.api.tick.TickType");
                Class<?> statsCls = loadClass("com.cleanroommc.flare.api.tick.TickStatistics");
                Class<?> durCls = loadClass("com.cleanroommc.flare.api.util.DoubleAverageInfo");
                if (apiCls == null || sideCls == null || tickCls == null || statsCls == null || durCls == null) {
                    return;
                }
                mFlareGetInstance = apiCls.getMethod("getInstance");
                mFlareTickStatistics = apiCls.getMethod("tickStatistics", sideCls, tickCls);
                mTps5Sec = statsCls.getMethod("tps5Sec");
                mDuration10Sec = statsCls.getMethod("duration10Sec");
                mMean = durCls.getMethod("mean");
                sideServer = Enum.valueOf((Class) sideCls, "SERVER");
                tickAll = Enum.valueOf((Class) tickCls, "ALL");
            } catch (Throwable ignored) {
                mFlareTickStatistics = null;
            } finally {
                tpsResolved = true;
            }
        }
    }

    private static String lagGoggles() {
        if (!lgResolved && Telemetry.isFmlLoaded()) {
            resolveLg();
        }
        if (mIsProfiling == null || mGetLatestResult == null) {
            return "n/a";
        }
        try {
            boolean active = ((Boolean) mIsProfiling.invoke(null)).booleanValue();
            Object res = mGetLatestResult.invoke(null);
            if (res == null) {
                return active ? "running" : "idle";
            }
            long totalNanos = ((Number) mGetTotalTime.invoke(res)).longValue();
            long ticks = ((Number) mGetTickCount.invoke(res)).longValue();
            if (ticks <= 0 || totalNanos <= 0) {
                return active ? "running" : "idle";
            }
            double tps = ((Number) mGetTps.invoke(res)).doubleValue();
            long spanSec = Math.max(1L, totalNanos / 1_000_000_000L);
            return String.format(Locale.ROOT, "%.1f/%ds", tps, spanSec);
        } catch (Throwable ignored) {
            return "n/a";
        }
    }

    private static void resolveLg() {
        synchronized (LG_LOCK) {
            if (lgResolved) {
                return;
            }
            try {
                Class<?> profiler = loadClass("com.github.terminatornl.laggoggles.api.Profiler");
                Class<?> result = loadClass("com.github.terminatornl.laggoggles.profiler.ProfileResult");
                if (profiler == null || result == null) {
                    return;
                }
                mIsProfiling = profiler.getMethod("isProfiling");
                mGetLatestResult = profiler.getMethod("getLatestResult");
                mGetTotalTime = result.getMethod("getTotalTime");
                mGetTickCount = result.getMethod("getTickCount");
                mGetTps = result.getMethod("getTPS");
            } catch (Throwable ignored) {
                mIsProfiling = null;
            } finally {
                lgResolved = true;
            }
        }
    }

    private static Class<?> loadClass(String name) {
        try {
            return Class.forName(name);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static Method findMethod(String... names) {
        Class<?> iface = loadClass("com.sun.management.OperatingSystemMXBean");
        for (String name : names) {
            try {
                if (iface != null) {
                    return iface.getMethod(name);
                }
            } catch (Throwable ignored) {
            }
            try {
                return OS.getClass().getMethod(name);
            } catch (Throwable ignored) {
            }
        }
        return null;
    }

    private static Method findMethodOn(Class<?> cls, String name) {
        if (cls == null) {
            return null;
        }
        try {
            return cls.getMethod(name);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static Method findBufferPools() {
        if (BUF_POOL_CLASS == null) {
            return null;
        }
        try {
            return ManagementFactory.class.getMethod("getPlatformMXBeans", Class.class);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static long invokeLong(Method m, Object target, long def) {
        if (m == null) {
            return def;
        }
        try {
            Object v = m.invoke(target);
            return v instanceof Number ? ((Number) v).longValue() : def;
        } catch (Throwable ignored) {
            return def;
        }
    }

    private static double invokeDouble(Method m, Object target, double def) {
        if (m == null) {
            return def;
        }
        try {
            Object v = m.invoke(target);
            return v instanceof Number ? ((Number) v).doubleValue() : def;
        } catch (Throwable ignored) {
            return def;
        }
    }
}