package com.e2ee.agent;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Queue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ForkJoinPool;
import net.minecraftforge.fml.common.Loader;

/**
 * Pure-reflection readiness bridge for Nothirium (0.4.x).
 * Checks both the async compile/upload dispatcher and every RenderChunk
 * overlapping the studio stage box.
 */
final class NothiriumCompat {
    private static boolean resolved = false;
    private static boolean available = false;
    private static boolean warned = false;

    private static Method mGetProvider;
    private static Method mGetDispatcher;
    private static Method mGetRenderChunkAt;
    private static Method mIsDirty;
    private static Field fExecutor;
    private static Field fTaskQueue;
    private static Field fLastCompileTaskResult;
    private static Field fLastCompileTask;
    private static Field fChunkQueue;
    private static Method mGetRenderer;

    private NothiriumCompat() {
    }

    static boolean isLoaded() {
        try {
            return Loader.isModLoaded("nothirium");
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static void warnOnce(String msg) {
        if (!warned) {
            warned = true;
            AgentMod.LOG.warn("E2EE-AGENT NothiriumCompat: " + msg);
        }
    }

    private static synchronized boolean ensureResolved() {
        if (resolved) {
            return available;
        }
        resolved = true;
        if (!isLoaded()) {
            available = false;
            return false;
        }
        try {
            Class<?> mgrCls = Class.forName("meldexun.nothirium.mc.renderer.ChunkRenderManager");
            mGetProvider = mgrCls.getMethod("getProvider");
            mGetDispatcher = mgrCls.getMethod("getTaskDispatcher");
            mGetRenderer = mgrCls.getMethod("getRenderer");

            Class<?> provCls = Class.forName("meldexun.nothirium.renderer.chunk.AbstractRenderChunkProvider");
            mGetRenderChunkAt = provCls.getMethod("getRenderChunkAt", int.class, int.class, int.class);

            Class<?> rcCls = Class.forName("meldexun.nothirium.renderer.chunk.AbstractRenderChunk");
            mIsDirty = rcCls.getMethod("isDirty");
            fLastCompileTaskResult = rcCls.getDeclaredField("lastCompileTaskResult");
            fLastCompileTaskResult.setAccessible(true);
            fLastCompileTask = rcCls.getDeclaredField("lastCompileTask");
            fLastCompileTask.setAccessible(true);

            Class<?> dispCls = Class.forName("meldexun.nothirium.mc.renderer.chunk.RenderChunkDispatcher");
            fExecutor = dispCls.getDeclaredField("executor");
            fExecutor.setAccessible(true);
            fTaskQueue = dispCls.getDeclaredField("taskQueue");
            fTaskQueue.setAccessible(true);

            Class<?> rendCls = Class.forName("meldexun.nothirium.renderer.chunk.AbstractChunkRenderer");
            fChunkQueue = rendCls.getDeclaredField("chunkQueue");
            fChunkQueue.setAccessible(true);

            available = true;
        } catch (Throwable t) {
            warnOnce("reflection init failed: " + t);
            available = false;
        }
        return available;
    }

    static boolean isStageReady(int[] stageBox) {
        return stageUnreadyReason(stageBox) == null;
    }

    static String stageUnreadyReason(int[] stageBox) {
        if (!isLoaded()) {
            return null;
        }
        if (!ensureResolved()) {
            return null;
        }
        try {
            Object dispatcher = mGetDispatcher.invoke(null);
            if (dispatcher != null) {
                Object exec = fExecutor.get(dispatcher);
                if (exec instanceof ForkJoinPool) {
                    ForkJoinPool fjp = (ForkJoinPool) exec;
                    if (!fjp.isQuiescent()) {
                        return "nothirium:fjp-not-quiescent(q=" + fjp.getQueuedSubmissionCount()
                            + ",a=" + fjp.getActiveThreadCount() + ")";
                    }
                    if (fjp.getQueuedSubmissionCount() > 0) {
                        return "nothirium:fjp-queued=" + fjp.getQueuedSubmissionCount();
                    }
                    if (fjp.getActiveThreadCount() > 0) {
                        return "nothirium:fjp-active=" + fjp.getActiveThreadCount();
                    }
                }
                Object tq = fTaskQueue.get(dispatcher);
                if (tq instanceof Queue && !((Queue<?>) tq).isEmpty()) {
                    return "nothirium:taskQueue=" + ((Queue<?>) tq).size();
                }
            }

            Object renderer = mGetRenderer.invoke(null);
            if (renderer != null) {
                Object cq = fChunkQueue.get(renderer);
                if (cq instanceof Queue && !((Queue<?>) cq).isEmpty()) {
                    return "nothirium:chunkQueue=" + ((Queue<?>) cq).size();
                }
            }

            if (stageBox != null && stageBox.length == 6) {
                Object provider = mGetProvider.invoke(null);
                if (provider == null) {
                    return "nothirium:provider-null";
                }
                // Do NOT expand stageBox by -1/+1 here: y=80-1 drops into occluded empty subchunk y=4,
                // which Nothirium intentionally skips compiling while looking at the floor from above.
                int minCx = Math.floorDiv(stageBox[0], 16);
                int minCy = Math.max(0, Math.floorDiv(stageBox[1], 16));
                int minCz = Math.floorDiv(stageBox[2], 16);
                int maxCx = Math.floorDiv(stageBox[3], 16);
                int maxCy = Math.min(15, Math.floorDiv(stageBox[4], 16));
                int maxCz = Math.floorDiv(stageBox[5], 16);

                for (int cx = minCx; cx <= maxCx; cx++) {
                    for (int cy = minCy; cy <= maxCy; cy++) {
                        for (int cz = minCz; cz <= maxCz; cz++) {
                            Object rc = mGetRenderChunkAt.invoke(provider,
                                Integer.valueOf(cx), Integer.valueOf(cy), Integer.valueOf(cz));
                            if (rc == null) {
                                continue;
                            }
                            if (Boolean.TRUE.equals(mIsDirty.invoke(rc))) {
                                return "nothirium:dirty@" + cx + "," + cy + "," + cz;
                            }
                            Object taskRes = fLastCompileTaskResult.get(rc);
                            if (taskRes instanceof CompletableFuture && !((CompletableFuture<?>) taskRes).isDone()) {
                                return "nothirium:compile-future@" + cx + "," + cy + "," + cz;
                            }
                            if (taskRes == null && fLastCompileTask.get(rc) != null) {
                                return "nothirium:compile-task@" + cx + "," + cy + "," + cz;
                            }
                        }
                    }
                }
            }
            return null;
        } catch (Throwable t) {
            warnOnce("isStageReady error: " + t);
            return null;
        }
    }
}
