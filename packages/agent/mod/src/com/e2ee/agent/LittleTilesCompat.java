package com.e2ee.agent;

import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Queue;
import net.minecraftforge.fml.common.Loader;

/**
 * Pure-reflection compatibility bridge for LittleTiles (v1.5.x).
 * Zero compile-time dependency on LittleTiles so plain javac builds stay self-contained.
 */
final class LittleTilesCompat {
    private static boolean renderRefResolved = false;
    private static boolean renderRefWarned = false;
    private static Class<?> rtCls;
    private static Field fRtChunks;
    private static Field fRtThreads;
    private static Field fRtUpdateCoords;
    private static Class<?> ltTeCls;
    private static Field fTeRender;
    private static Method mTeIsEmpty;
    private static Method mRmIsInQueue;
    private static Field fRmQueued;
    private static Field fRmBuilding;
    private static Constructor<?> posCtor;
    private static Method mGetTe;

    private LittleTilesCompat() {
    }

    static final class Bounds {
        final double minX;
        final double minY;
        final double minZ;
        final double maxX;
        final double maxY;
        final double maxZ;
        final int grid;
        final int blockOriginX;
        final int blockOriginY;
        final int blockOriginZ;
        final int blockW;
        final int blockH;
        final int blockL;
        final int tileCount;
        final Object previews;

        Bounds(double minX, double minY, double minZ,
               double maxX, double maxY, double maxZ,
               int grid, int tileCount, Object previews) {
            this.minX = minX;
            this.minY = minY;
            this.minZ = minZ;
            this.maxX = maxX;
            this.maxY = maxY;
            this.maxZ = maxZ;
            this.grid = grid;
            this.blockOriginX = (int) Math.floor(minX + 1e-6);
            this.blockOriginY = (int) Math.floor(minY + 1e-6);
            this.blockOriginZ = (int) Math.floor(minZ + 1e-6);
            int maxBlockX = (int) Math.ceil(maxX - 1e-6);
            int maxBlockY = (int) Math.ceil(maxY - 1e-6);
            int maxBlockZ = (int) Math.ceil(maxZ - 1e-6);
            this.blockW = Math.max(1, maxBlockX - this.blockOriginX);
            this.blockH = Math.max(1, maxBlockY - this.blockOriginY);
            this.blockL = Math.max(1, maxBlockZ - this.blockOriginZ);
            this.tileCount = tileCount;
            this.previews = previews;
        }
    }

    static final class Placed {
        final double minX;
        final double minY;
        final double minZ;
        final double maxX;
        final double maxY;
        final double maxZ;
        final int grid;
        final int teCount;
        final int tileCount;
        final List<int[]> teCoords;

        Placed(double minX, double minY, double minZ,
               double maxX, double maxY, double maxZ,
               int grid, int teCount, int tileCount, List<int[]> teCoords) {
            this.minX = minX;
            this.minY = minY;
            this.minZ = minZ;
            this.maxX = maxX;
            this.maxY = maxY;
            this.maxZ = maxZ;
            this.grid = grid;
            this.teCount = teCount;
            this.tileCount = tileCount;
            this.teCoords = teCoords;
        }
    }

    static boolean isLoaded() {
        try {
            return Loader.isModLoaded("littletiles");
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static void warnOnce(String msg) {
        if (!renderRefWarned) {
            renderRefWarned = true;
            AgentMod.LOG.warn("E2EE-AGENT LittleTilesCompat: " + msg);
        }
    }

    private static synchronized void resolveRenderRefs(Class<?> worldCls) {
        if (renderRefResolved) {
            return;
        }
        renderRefResolved = true;
        try {
            rtCls = Class.forName("com.creativemd.littletiles.client.render.cache.RenderingThread");
            fRtChunks = rtCls.getDeclaredField("chunks");
            fRtChunks.setAccessible(true);
            fRtThreads = rtCls.getDeclaredField("threads");
            fRtThreads.setAccessible(true);
            fRtUpdateCoords = rtCls.getDeclaredField("updateCoords");
            fRtUpdateCoords.setAccessible(true);

            ltTeCls = Class.forName("com.creativemd.littletiles.common.tileentity.TileEntityLittleTiles");
            fTeRender = ltTeCls.getDeclaredField("render");
            fTeRender.setAccessible(true);
            mTeIsEmpty = ltTeCls.getMethod("isEmpty");

            Class<?> rmCls = Class.forName("com.creativemd.littletiles.client.render.world.TileEntityRenderManager");
            mRmIsInQueue = rmCls.getMethod("isInQueue");
            fRmQueued = rmCls.getDeclaredField("queued");
            fRmQueued.setAccessible(true);
            fRmBuilding = rmCls.getDeclaredField("building");
            fRmBuilding.setAccessible(true);

            Class<?> posCls = Class.forName("net.minecraft.util.math.BlockPos");
            posCtor = posCls.getConstructor(int.class, int.class, int.class);
            mGetTe = worldCls.getMethod("func_175625_s", posCls);
        } catch (Throwable t) {
            warnOnce("render reflection init failed: " + t);
        }
    }

    static Bounds parsePreviews(String snbt) throws Exception {
        if (!isLoaded()) {
            throw new IllegalStateException("LittleTiles mod is not loaded");
        }
        if (snbt == null || snbt.trim().isEmpty()) {
            throw new IllegalArgumentException("LittleTiles SNBT is empty");
        }

        Class<?> jsonToNbtCls = Class.forName("net.minecraft.nbt.JsonToNBT");
        Object tag = jsonToNbtCls.getMethod("func_180713_a", String.class).invoke(null, snbt.trim());

        Class<?> itemCls = Class.forName("net.minecraft.item.Item");
        Object multiTilesItem = itemCls.getMethod("func_111206_d", String.class).invoke(null, "littletiles:multitiles");
        if (multiTilesItem == null) {
            throw new IllegalStateException("Item littletiles:multitiles not registered");
        }
        Class<?> itemStackCls = Class.forName("net.minecraft.item.ItemStack");
        Object stack = itemStackCls.getConstructor(itemCls).newInstance(multiTilesItem);
        Class<?> nbtCompoundCls = Class.forName("net.minecraft.nbt.NBTTagCompound");
        itemStackCls.getMethod("func_77982_d", nbtCompoundCls).invoke(stack, tag);

        Class<?> previewsCls = Class.forName("com.creativemd.littletiles.common.tile.preview.LittlePreviews");
        Object previews = previewsCls.getMethod("getPreview", itemStackCls, boolean.class)
            .invoke(null, stack, Boolean.FALSE);
        if (previews == null) {
            throw new IllegalArgumentException("Could not parse LittlePreviews from SNBT");
        }

        // Normalize offset ONCE before reading surrounding box & placing.
        try {
            previewsCls.getMethod("removeOffset").invoke(previews);
        } catch (Throwable ignored) {
        }

        Object ctx = previewsCls.getMethod("getContext").invoke(previews);
        int grid = ctx.getClass().getField("size").getInt(ctx);
        if (grid <= 0) {
            grid = 16;
        }

        int tileCount = ((Number) previewsCls.getMethod("totalSize").invoke(previews)).intValue();
        Object box = previewsCls.getMethod("getSurroundingBox").invoke(previews);
        if (box == null) {
            return new Bounds(0, 0, 0, 1, 1, 1, grid, tileCount, previews);
        }
        Class<?> boxCls = box.getClass();
        double minX = boxCls.getField("minX").getInt(box) / (double) grid;
        double minY = boxCls.getField("minY").getInt(box) / (double) grid;
        double minZ = boxCls.getField("minZ").getInt(box) / (double) grid;
        double maxX = boxCls.getField("maxX").getInt(box) / (double) grid;
        double maxY = boxCls.getField("maxY").getInt(box) / (double) grid;
        double maxZ = boxCls.getField("maxZ").getInt(box) / (double) grid;

        return new Bounds(minX, minY, minZ, maxX, maxY, maxZ, grid, tileCount, previews);
    }

    static Placed place(Object world, Object serverPlayer, int x0, int y0, int z0, Bounds bounds) throws Exception {
        Class<?> worldCls = Class.forName("net.minecraft.world.World");
        Class<?> playerCls = Class.forName("net.minecraft.entity.player.EntityPlayer");
        Class<?> posCls = Class.forName("net.minecraft.util.math.BlockPos");
        Class<?> previewsCls = Class.forName("com.creativemd.littletiles.common.tile.preview.LittlePreviews");
        Class<?> modeCls = Class.forName("com.creativemd.littletiles.common.util.place.PlacementMode");
        Class<?> helperCls = Class.forName("com.creativemd.littletiles.common.util.place.PlacementHelper");
        Class<?> previewCls = Class.forName("com.creativemd.littletiles.common.util.place.PlacementPreview");
        Class<?> placementCls = Class.forName("com.creativemd.littletiles.common.util.place.Placement");

        int placeX = x0 - bounds.blockOriginX;
        int placeY = y0 - bounds.blockOriginY;
        int placeZ = z0 - bounds.blockOriginZ;
        Object originPos = posCls.getConstructor(int.class, int.class, int.class)
            .newInstance(Integer.valueOf(placeX), Integer.valueOf(placeY), Integer.valueOf(placeZ));

        Object mode = null;
        for (String name : new String[] {"overwrite_all", "all", "overwrite"}) {
            try {
                mode = modeCls.getField(name).get(null);
                if (mode != null) {
                    break;
                }
            } catch (Throwable ignored) {
            }
        }
        if (mode == null) {
            mode = modeCls.getMethod("getDefault").invoke(null);
        }

        Method getAbs = helperCls.getMethod("getAbsolutePreviews", worldCls, previewsCls, posCls, modeCls);
        Object placementPreview = getAbs.invoke(null, world, bounds.previews, originPos, mode);
        if (placementPreview == null) {
            throw new IllegalStateException("PlacementHelper.getAbsolutePreviews returned null");
        }

        Constructor<?> ctor = placementCls.getConstructor(playerCls, previewCls);
        Object placement = ctor.newInstance(serverPlayer, placementPreview);
        try {
            placementCls.getMethod("setPlaySounds", boolean.class).invoke(placement, Boolean.FALSE);
        } catch (Throwable ignored) {
        }
        try {
            placementCls.getMethod("setIgnoreWorldBoundaries", boolean.class).invoke(placement, Boolean.TRUE);
        } catch (Throwable ignored) {
        }

        Object result = placementCls.getMethod("place").invoke(placement);
        int teCount = 0;
        List<int[]> teCoords = new ArrayList<int[]>();
        if (result != null) {
            try {
                Object tes = result.getClass().getField("tileEntities").get(result);
                if (tes instanceof List) {
                    List<?> list = (List<?>) tes;
                    teCount = list.size();
                    Method getPos = Class.forName("net.minecraft.tileentity.TileEntity").getMethod("func_174877_v");
                    Method gx = posCls.getMethod("func_177958_n");
                    Method gy = posCls.getMethod("func_177956_o");
                    Method gz = posCls.getMethod("func_177952_p");
                    for (int i = 0; i < list.size(); i++) {
                        Object te = list.get(i);
                        if (te == null) {
                            continue;
                        }
                        Object bp = getPos.invoke(te);
                        teCoords.add(new int[] {
                            ((Number) gx.invoke(bp)).intValue(),
                            ((Number) gy.invoke(bp)).intValue(),
                            ((Number) gz.invoke(bp)).intValue(),
                        });
                    }
                }
            } catch (Throwable t) {
                warnOnce("failed to extract placed TE coords: " + t);
            }
        }
        if (bounds.tileCount > 0 && teCount == 0) {
            throw new IllegalStateException("LittleTiles placed 0 TileEntities for " + bounds.tileCount + " tiles (placement rejected)");
        }

        double minX = placeX + bounds.minX;
        double minY = placeY + bounds.minY;
        double minZ = placeZ + bounds.minZ;
        double maxX = placeX + bounds.maxX;
        double maxY = placeY + bounds.maxY;
        double maxZ = placeZ + bounds.maxZ;
        return new Placed(minX, minY, minZ, maxX, maxY, maxZ, bounds.grid, teCount, bounds.tileCount, teCoords);
    }

    /**
     * Checks both LittleTiles' global RenderingThread queues and the exact placed
     * TileEntityLittleTiles instances on WorldClient (must be synced, non-empty,
     * not queued, and not actively building).
     */
    static boolean isRenderReady(Object clientWorld, List<int[]> teCoords) {
        return renderUnreadyReason(clientWorld, teCoords) == null;
    }

    static String renderUnreadyReason(Object clientWorld, List<int[]> teCoords) {
        if (!isLoaded()) {
            return null;
        }
        if (clientWorld == null) {
            return "lt:clientWorld-null";
        }
        resolveRenderRefs(clientWorld.getClass());
        if (rtCls == null || fRtChunks == null || fRtThreads == null) {
            return null;
        }
        try {
            Object chunksObj = fRtChunks.get(null);
            if (chunksObj instanceof Map && !((Map<?, ?>) chunksObj).isEmpty()) {
                return "lt:rt-chunks=" + ((Map<?, ?>) chunksObj).size();
            }
            Object threadsObj = fRtThreads.get(null);
            if (threadsObj instanceof List) {
                List<?> list = (List<?>) threadsObj;
                for (int i = 0; i < list.size(); i++) {
                    Object t = list.get(i);
                    if (t == null) {
                        continue;
                    }
                    Object q = fRtUpdateCoords.get(t);
                    if (q instanceof Queue && !((Queue<?>) q).isEmpty()) {
                        return "lt:rt-updateCoords[" + i + "]=" + ((Queue<?>) q).size();
                    }
                }
            }
            if (teCoords != null && !teCoords.isEmpty() && ltTeCls != null && mGetTe != null && posCtor != null) {
                for (int i = 0; i < teCoords.size(); i++) {
                    int[] c = teCoords.get(i);
                    Object bp = posCtor.newInstance(Integer.valueOf(c[0]), Integer.valueOf(c[1]), Integer.valueOf(c[2]));
                    Object te = mGetTe.invoke(clientWorld, bp);
                    if (te == null || !ltTeCls.isInstance(te)) {
                        return "lt:te-missing@" + c[0] + "," + c[1] + "," + c[2];
                    }
                    if (Boolean.TRUE.equals(mTeIsEmpty.invoke(te))) {
                        return "lt:te-empty@" + c[0] + "," + c[1] + "," + c[2];
                    }
                    Object rm = fTeRender.get(te);
                    if (rm != null) {
                        if (Boolean.TRUE.equals(mRmIsInQueue.invoke(rm))) {
                            return "lt:rm-inQueue@" + c[0] + "," + c[1] + "," + c[2];
                        }
                        if (fRmQueued.getBoolean(rm)) {
                            return "lt:rm-queued@" + c[0] + "," + c[1] + "," + c[2];
                        }
                        if (fRmBuilding.getBoolean(rm)) {
                            return "lt:rm-building@" + c[0] + "," + c[1] + "," + c[2];
                        }
                    }
                }
            }
            return null;
        } catch (Throwable t) {
            warnOnce("isRenderReady error: " + t);
            return null;
        }
    }
}
