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
    private static boolean animRefResolved = false;
    private static Class<?> animCls;
    private static Class<?> wahCls;
    private static Field fWahClient;
    private static Method mWahGetHandler;
    private static Field fOpenDoors;
    private static Method mAnimDestroyNotify;
    private static Method mAnimDestroyClient;
    private static Method mAnimMarkRemoved;
    private static Method mEntityGetBb;
    private static Field fAnimFakeWorld;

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

    private static synchronized void resolveAnimRefs() {
        if (animRefResolved) {
            return;
        }
        animRefResolved = true;
        try {
            animCls = Class.forName("com.creativemd.littletiles.common.entity.EntityAnimation");
            wahCls = Class.forName("com.creativemd.littletiles.common.world.WorldAnimationHandler");
            fWahClient = wahCls.getField("client");
            mWahGetHandler = wahCls.getMethod("getHandler", Class.forName("net.minecraft.world.World"));
            Class<?> lahCls = Class.forName("com.creativemd.littletiles.common.world.LittleAnimationHandler");
            fOpenDoors = lahCls.getField("openDoors");
            mAnimDestroyNotify = animCls.getMethod("destroyAndNotify");
            mAnimDestroyClient = animCls.getMethod("destroyAnimation");
            mAnimMarkRemoved = animCls.getMethod("markRemoved");
            mEntityGetBb = Mc.entityClass().getMethod("func_174813_aQ");
            fAnimFakeWorld = animCls.getField("fakeWorld");
        } catch (Throwable t) {
            warnOnce("animation reflection init failed: " + t);
        }
    }

    static boolean isEntityAnimation(Object entity) {
        if (!isLoaded() || entity == null) {
            return false;
        }
        resolveAnimRefs();
        return animCls != null && animCls.isInstance(entity);
    }

    private static boolean animInBox(Object anim, int[] box) {
        double ex = Mc.d(anim, "field_70165_t");
        double ey = Mc.d(anim, "field_70163_u");
        double ez = Mc.d(anim, "field_70161_v");
        if (ex >= box[0] - 8 && ex <= box[3] + 8
            && ey >= box[1] - 8 && ey <= box[4] + 16
            && ez >= box[2] - 8 && ez <= box[5] + 8) {
            return true;
        }
        try {
            Object bb = mEntityGetBb.invoke(anim);
            if (bb != null) {
                Class<?> c = bb.getClass();
                double minX = c.getField("field_72340_a").getDouble(bb);
                double minY = c.getField("field_72338_b").getDouble(bb);
                double minZ = c.getField("field_72339_c").getDouble(bb);
                double maxX = c.getField("field_72336_d").getDouble(bb);
                double maxY = c.getField("field_72337_e").getDouble(bb);
                double maxZ = c.getField("field_72334_f").getDouble(bb);
                return maxX >= box[0] - 8 && minX <= box[3] + 8
                    && maxY >= box[1] - 8 && minY <= box[4] + 16
                    && maxZ >= box[2] - 8 && minZ <= box[5] + 8;
            }
        } catch (Throwable ignored) {
        }
        return false;
    }

    static void destroyServerAnimationsInBox(Object serverWorld, int[] box) {
        if (!isLoaded() || serverWorld == null || box == null) {
            return;
        }
        resolveAnimRefs();
        if (mWahGetHandler == null || fOpenDoors == null) {
            return;
        }
        try {
            Method removeEntity = serverWorld.getClass().getMethod("func_72900_e", Mc.entityClass());
            Object handler = mWahGetHandler.invoke(null, serverWorld);
            if (handler != null) {
                List<?> doors = (List<?>) fOpenDoors.get(handler);
                for (Object door : new ArrayList<Object>(doors)) {
                    if (door != null && animInBox(door, box)) {
                        try {
                            mAnimDestroyNotify.invoke(door);
                        } catch (Throwable ignored) {
                        }
                        try {
                            removeEntity.invoke(serverWorld, door);
                        } catch (Throwable ignored) {
                        }
                        doors.remove(door);
                    }
                }
            }
        } catch (Throwable t) {
            warnOnce("destroyServerAnimationsInBox failed: " + t);
        }
    }

    static void destroyClientAnimationsInBox(int[] box) {
        if (!isLoaded() || box == null) {
            return;
        }
        resolveAnimRefs();
        if (fWahClient == null || fOpenDoors == null) {
            return;
        }
        try {
            Object handler = fWahClient.get(null);
            if (handler == null) {
                return;
            }
            List<?> doors = (List<?>) fOpenDoors.get(handler);
            for (Object door : new ArrayList<Object>(doors)) {
                if (door != null && animInBox(door, box)) {
                    try {
                        mAnimDestroyClient.invoke(door);
                    } catch (Throwable ignored) {
                    }
                    try {
                        mAnimMarkRemoved.invoke(door);
                    } catch (Throwable ignored) {
                    }
                    doors.remove(door);
                }
            }
        } catch (Throwable t) {
            warnOnce("destroyClientAnimationsInBox failed: " + t);
        }
    }

    static void notifyAnimationRemoved(Object entity) {
        if (isEntityAnimation(entity) && mAnimDestroyNotify != null) {
            try {
                mAnimDestroyNotify.invoke(entity);
            } catch (Throwable ignored) {
            }
        }
    }

    static void clearClientParticles(Object clientWorld) {
        if (clientWorld == null) {
            return;
        }
        try {
            Object mc = Mc.minecraft();
            if (mc == null) {
                return;
            }
            Field erField = mc.getClass().getField("field_71452_i");
            Object er = erField.get(mc);
            if (er != null) {
                er.getClass().getMethod("func_78870_a", Class.forName("net.minecraft.world.World")).invoke(er, clientWorld);
            }
        } catch (Throwable t) {
            warnOnce("clearClientParticles failed: " + t);
        }
    }

    private static String checkAnimReady(Object door) {
        if (fAnimFakeWorld == null || ltTeCls == null) {
            return null;
        }
        try {
            Object fw = fAnimFakeWorld.get(door);
            if (fw == null) {
                return "lt:anim-fakeWorld-null";
            }
            Field fTes = Class.forName("net.minecraft.world.World").getField("field_147482_g");
            List<?> tes = (List<?>) fTes.get(fw);
            if (tes == null || tes.isEmpty()) {
                return "lt:anim-tes-empty";
            }
            for (int i = 0; i < tes.size(); i++) {
                Object te = tes.get(i);
                if (te == null || !ltTeCls.isInstance(te)) {
                    continue;
                }
                Object rm = fTeRender.get(te);
                if (rm != null) {
                    if (Boolean.TRUE.equals(mRmIsInQueue.invoke(rm))) {
                        return "lt:anim-rm-inQueue";
                    }
                    if (fRmQueued.getBoolean(rm)) {
                        return "lt:anim-rm-queued";
                    }
                    if (fRmBuilding.getBoolean(rm)) {
                        return "lt:anim-rm-building";
                    }
                }
            }
            return null;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String clientAnimationUnreadyAt(int x, int y, int z, boolean requirePresent) {
        resolveAnimRefs();
        if (fWahClient == null || fOpenDoors == null || mEntityGetBb == null) {
            return requirePresent ? "lt:anim-unavailable" : null;
        }
        try {
            Object handler = fWahClient.get(null);
            if (handler == null) {
                return requirePresent ? "lt:anim-handler-null" : null;
            }
            List<?> doors = (List<?>) fOpenDoors.get(handler);
            for (Object door : doors) {
                if (door == null) {
                    continue;
                }
                Object bb = mEntityGetBb.invoke(door);
                if (bb == null) {
                    continue;
                }
                Class<?> c = bb.getClass();
                double minX = c.getField("field_72340_a").getDouble(bb);
                double minY = c.getField("field_72338_b").getDouble(bb);
                double minZ = c.getField("field_72339_c").getDouble(bb);
                double maxX = c.getField("field_72336_d").getDouble(bb);
                double maxY = c.getField("field_72337_e").getDouble(bb);
                double maxZ = c.getField("field_72334_f").getDouble(bb);
                if (maxX >= x - 0.5 && minX <= x + 1.5
                    && maxY >= y - 0.5 && minY <= y + 1.5
                    && maxZ >= z - 0.5 && minZ <= z + 1.5) {
                    String reason = checkAnimReady(door);
                    if (reason != null || requirePresent) {
                        return reason;
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return requirePresent ? ("lt:te-missing@" + x + "," + y + "," + z) : null;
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
                        String animReason = clientAnimationUnreadyAt(c[0], c[1], c[2], true);
                        if (animReason == null) {
                            continue;
                        }
                        return animReason;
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
                    String animReason = clientAnimationUnreadyAt(c[0], c[1], c[2], false);
                    if (animReason != null) {
                        return animReason;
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
