package com.e2ee.agent;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.awt.Color;
import java.awt.Font;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.File;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Queue;
import java.util.Set;
import java.util.concurrent.Callable;
import javax.imageio.ImageIO;
import net.minecraftforge.fml.common.Loader;
import net.minecraftforge.fml.common.ObfuscationReflectionHelper;

/**
 * 3D workbench studio: builds an elevated vanilla concrete checkerboard stage
 * (floor + back wall + left wall, open +X/+Y/+Z octant), locks static lighting
 * and flight, places arbitrary blocks / RC structures / LittleTiles previews,
 * auto-frames 4 views (Front, Side, Top, Iso), and stitches a 2x2 PNG collage.
 */
final class StudioOps {
    private static final Object STUDIO_LOCK = new Object();
    // Keeps builds up to 14x14x14 interior inside 1 subchunk (0,5,0) instead of straddling 8.
    private static final int[] DEFAULT_ORIGIN = new int[] {2, 81, 2};
    private static final int DEFAULT_SIZE = 9;
    private static final int DEFAULT_TILE_SIZE = 512;
    private static final double MAX_CAM_DIST = 52.0;
    private static final float DEFAULT_ORTHO_FOV = 20.0f;
    private static final float DEFAULT_ISO_FOV = 35.0f;
    private static final double DEFAULT_MARGIN = 1.15;
    private static final double SQRT2 = Math.sqrt(2.0);
    private static final double SQRT3 = Math.sqrt(3.0);
    private static final double SQRT6 = Math.sqrt(6.0);

    // Inclusive world bounds [minX, minY, minZ, maxX, maxY, maxZ] of last built stage+backdrop.
    private static int[] lastStageBox = null;
    private static String lastWorldFolder = null;
    // Last active interior box [x0, y0, z0, w, h, l] and tight object bounds for `studio shot`.
    private static int[] lastInterior = null;
    private static double[] lastObjectBounds = null; // [minX, minY, minZ, maxX, maxY, maxZ]
    private static List<int[]> lastLtTeCoords = null;
    private static int[] lastSentinelFloor = null;
    private static int[] lastSentinelWall = null;
    private static int[] lastDirtyUnionBox = null;
    private static List<Object[]> lastSyncChecks = null; // {int[] pos, String expectedBlockId}
    // Persistent clean visual state created by `studio setup`, restored by `studio clear`.
    private static SavedClientState setupSavedState = null;

    // Cached reflection handles for fast idle polling.
    private static boolean idleRefsResolved = false;
    private static Field fMcWorld;
    private static Field fMcRenderGlobal;
    private static Field fRgChunksToUpdate;
    private static Field fRgDispatcher;
    private static Field fDispUpdates;
    private static Field fDispUploads;
    private static Method mRgMarkRange;
    private static Constructor<?> posCtor;
    private static Method mWorldGetState;
    private static Method mStateGetBlock;
    private static Method mBlockGetRegName;
    private static Method mWorldGetChunkProvider;
    private static Method mChunkProviderGetLoaded;

    private StudioOps() {
    }

    private static Class<?> cls(String name) throws ClassNotFoundException {
        return Class.forName(name);
    }

    private static synchronized void resolveIdleRefs() {
        if (idleRefsResolved) {
            return;
        }
        idleRefsResolved = true;
        try {
            Class<?> mcCls = cls("net.minecraft.client.Minecraft");
            fMcWorld = ObfuscationReflectionHelper.findField(mcCls, "field_71441_e");
            fMcRenderGlobal = ObfuscationReflectionHelper.findField(mcCls, "field_71438_f");
            Class<?> rgCls = cls("net.minecraft.client.renderer.RenderGlobal");
            fRgChunksToUpdate = ObfuscationReflectionHelper.findField(rgCls, "field_175009_l");
            fRgDispatcher = ObfuscationReflectionHelper.findField(rgCls, "field_174995_M");
            mRgMarkRange = rgCls.getMethod("func_147585_a", int.class, int.class, int.class, int.class, int.class, int.class);
            Class<?> dispCls = cls("net.minecraft.client.renderer.chunk.ChunkRenderDispatcher");
            fDispUpdates = ObfuscationReflectionHelper.findField(dispCls, "field_178519_d");
            fDispUploads = ObfuscationReflectionHelper.findField(dispCls, "field_178524_h");
            Class<?> posCls = cls("net.minecraft.util.math.BlockPos");
            posCtor = posCls.getConstructor(int.class, int.class, int.class);
            Class<?> worldCls = cls("net.minecraft.world.World");
            mWorldGetState = worldCls.getMethod("func_180495_p", posCls);
            mWorldGetChunkProvider = worldCls.getMethod("func_72863_F");
            Class<?> stateCls = cls("net.minecraft.block.state.IBlockState");
            mStateGetBlock = stateCls.getMethod("func_177230_c");
            Class<?> blockCls = cls("net.minecraft.block.Block");
            mBlockGetRegName = blockCls.getMethod("getRegistryName");
            Class<?> cpCls = cls("net.minecraft.world.chunk.IChunkProvider");
            mChunkProviderGetLoaded = cpCls.getMethod("func_186026_b", int.class, int.class);
        } catch (Throwable t) {
            AgentMod.LOG.warn("E2EE-AGENT StudioOps idle reflection init partial: " + t);
        }
    }

    private static final class BlockSpec {
        final String id;
        final int meta;
        final String snbt;

        BlockSpec(String id, int meta, String snbt) {
            this.id = id;
            this.meta = meta;
            this.snbt = snbt;
        }
    }

    private static final class TeSpec {
        final int x;
        final int y;
        final int z;
        final String snbt;

        TeSpec(int x, int y, int z, String snbt) {
            this.x = x;
            this.y = y;
            this.z = z;
            this.snbt = snbt;
        }
    }

    private static final class StructureData {
        final int w;
        final int h;
        final int l;
        final String[] palette;
        final int[] blocks;
        final int[] metadata;
        final List<TeSpec> tileEntities;

        StructureData(int w, int h, int l, String[] palette, int[] blocks, int[] metadata, List<TeSpec> tileEntities) {
            this.w = w;
            this.h = h;
            this.l = l;
            this.palette = palette;
            this.blocks = blocks;
            this.metadata = metadata;
            this.tileEntities = tileEntities;
        }
    }

    private static final class SavedClientState {
        boolean hideGUI;
        int clouds;
        float gamma;
        boolean viewBobbing;
        int thirdPerson;
        int renderDistance;
        boolean cursorVisible;
        boolean noClip;
        boolean hasPlayer;
        boolean hasTop;
        boolean topVisible;
        boolean hasTopJade;
        boolean topJadeVisible;
    }

    static JsonObject handle(JsonObject req) throws Exception {
        String action = SocketServer.rs(req, "action").trim().toLowerCase();
        if (action.isEmpty()) {
            action = "render";
        }
        synchronized (STUDIO_LOCK) {
            checkWorldChange();
            if ("setup".equals(action)) {
                return doSetup(req);
            } else if ("clear".equals(action)) {
                return doClear(req);
            } else if ("shot".equals(action)) {
                return doShot(req);
            } else if ("render".equals(action)) {
                return doRender(req);
            }
            return SocketServer.err("unknown studio action: " + action + " (expected setup|render|shot|clear)");
        }
    }

    private static void checkWorldChange() {
        String active = Mc.activeWorldFolderSafe();
        if (lastWorldFolder != null && !lastWorldFolder.equals(active)) {
            lastStageBox = null;
            lastInterior = null;
            lastObjectBounds = null;
            lastLtTeCoords = null;
            lastSentinelFloor = null;
            lastSentinelWall = null;
            lastDirtyUnionBox = null;
            lastSyncChecks = null;
            SavedClientState old = setupSavedState;
            setupSavedState = null;
            if (old != null) {
                exitCaptureMode(old);
            }
        }
    }

    private static void requireWorldAndGuard(JsonObject req) throws Exception {
        if (!Mc.isInWorldSafe()) {
            throw new IllegalStateException("not in a world");
        }
        boolean force = SocketServer.hasVal(req, "force") && SocketServer.rb(req, "force");
        String worldName = Mc.activeWorldFolderSafe();
        if (!force && !AutoJoin.isTestWorldName(worldName)) {
            throw new IllegalStateException("refusing to modify non-TEST_ world '" + worldName + "' (pass force:true to override)");
        }
    }

    private static void ensurePlayerAlive() throws Exception {
        boolean dead = Mc.sync(new Callable<Boolean>() {
            @Override
            public Boolean call() {
                try {
                    Object p = Mc.player();
                    float hp = ((Number) p.getClass().getMethod("func_110143_aJ").invoke(p)).floatValue();
                    boolean isDead = Boolean.TRUE.equals(ObfuscationReflectionHelper.getPrivateValue(
                        (Class) Mc.entityClass(), p, "field_70128_L"));
                    if (isDead || hp <= 0.0f) {
                        p.getClass().getMethod("func_71004_bE").invoke(p); // respawnPlayer
                        return Boolean.TRUE;
                    }
                    return Boolean.FALSE;
                } catch (Throwable ignored) {
                    return Boolean.FALSE;
                }
            }
        });
        if (dead) {
            long deadline = System.currentTimeMillis() + 5000L;
            while (System.currentTimeMillis() < deadline) {
                boolean alive = Mc.sync(new Callable<Boolean>() {
                    @Override
                    public Boolean call() {
                        try {
                            Object p = Mc.player();
                            float hp = ((Number) p.getClass().getMethod("func_110143_aJ").invoke(p)).floatValue();
                            boolean isDead = Boolean.TRUE.equals(ObfuscationReflectionHelper.getPrivateValue(
                                (Class) Mc.entityClass(), p, "field_70128_L"));
                            return Boolean.valueOf(!isDead && hp > 0.0f);
                        } catch (Throwable ignored) {
                            return Boolean.FALSE;
                        }
                    }
                }, 1500L).booleanValue();
                if (alive) {
                    break;
                }
                Thread.sleep(100L);
            }
        }
    }

    private static int[] parseOrigin(JsonObject req) {
        if (SocketServer.hasVal(req, "origin") && req.get("origin").isJsonArray()) {
            JsonArray arr = req.getAsJsonArray("origin");
            if (arr.size() == 3) {
                return new int[] {
                    arr.get(0).getAsInt(),
                    arr.get(1).getAsInt(),
                    arr.get(2).getAsInt(),
                };
            }
        }
        return new int[] {DEFAULT_ORIGIN[0], DEFAULT_ORIGIN[1], DEFAULT_ORIGIN[2]};
    }

    private static int[] parseSize(JsonObject req) {
        if (SocketServer.hasVal(req, "size")) {
            JsonElement el = req.get("size");
            if (el.isJsonPrimitive() && el.getAsJsonPrimitive().isNumber()) {
                int s = Math.max(1, el.getAsInt());
                return new int[] {s, s, s};
            }
            if (el.isJsonArray()) {
                JsonArray arr = el.getAsJsonArray();
                if (arr.size() == 3) {
                    return new int[] {
                        Math.max(1, arr.get(0).getAsInt()),
                        Math.max(1, arr.get(1).getAsInt()),
                        Math.max(1, arr.get(2).getAsInt()),
                    };
                }
            }
        }
        return new int[] {DEFAULT_SIZE, DEFAULT_SIZE, DEFAULT_SIZE};
    }

    private static boolean isAirId(String id) {
        if (id == null) {
            return true;
        }
        String t = id.trim();
        return t.isEmpty() || "_".equals(t) || "air".equalsIgnoreCase(t) || "minecraft:air".equalsIgnoreCase(t);
    }

    private static BlockSpec parseBlockString(String raw) {
        if (isAirId(raw)) {
            return new BlockSpec("minecraft:air", 0, null);
        }
        String s = raw.trim();
        int meta = 0;
        int firstColon = s.indexOf(':');
        if (firstColon < 0) {
            s = "minecraft:" + s;
        } else {
            int secondColon = s.indexOf(':', firstColon + 1);
            if (secondColon > 0) {
                String tail = s.substring(secondColon + 1);
                try {
                    meta = Integer.parseInt(tail);
                    s = s.substring(0, secondColon);
                } catch (NumberFormatException ignored) {
                }
            } else {
                String tail = s.substring(firstColon + 1);
                try {
                    meta = Integer.parseInt(tail);
                    s = "minecraft:" + s.substring(0, firstColon);
                } catch (NumberFormatException ignored) {
                }
            }
        }
        return new BlockSpec(s, meta, null);
    }

    private static StructureData parseDenseBlocks(JsonArray layers) {
        int h = layers.size();
        int l = 0;
        int w = 0;
        for (int y = 0; y < h; y++) {
            JsonArray rows = layers.get(y).getAsJsonArray();
            if (rows.size() > l) {
                l = rows.size();
            }
            for (int z = 0; z < rows.size(); z++) {
                JsonArray cols = rows.get(z).getAsJsonArray();
                if (cols.size() > w) {
                    w = cols.size();
                }
            }
        }
        if (w <= 0 || h <= 0 || l <= 0) {
            return null;
        }
        List<String> palette = new ArrayList<String>();
        palette.add("minecraft:air");
        java.util.HashMap<String, Integer> pIndex = new java.util.HashMap<String, Integer>();
        pIndex.put("minecraft:air", Integer.valueOf(0));

        int total = w * h * l;
        int[] blocks = new int[total];
        int[] metadata = new int[total];
        List<TeSpec> tes = new ArrayList<TeSpec>();

        for (int y = 0; y < h; y++) {
            JsonArray rows = layers.get(y).getAsJsonArray();
            for (int z = 0; z < rows.size(); z++) {
                JsonArray cols = rows.get(z).getAsJsonArray();
                for (int x = 0; x < cols.size(); x++) {
                    JsonElement cell = cols.get(x);
                    if (cell == null || cell.isJsonNull()) {
                        continue;
                    }
                    BlockSpec spec;
                    if (cell.isJsonPrimitive()) {
                        spec = parseBlockString(cell.getAsString());
                    } else if (cell.isJsonObject()) {
                        JsonObject obj = cell.getAsJsonObject();
                        String id = SocketServer.rs(obj, "id");
                        int meta = SocketServer.hasVal(obj, "meta") ? (int) SocketServer.rn(obj, "meta") : 0;
                        String snbt = SocketServer.hasVal(obj, "nbt") ? SocketServer.rs(obj, "nbt") : null;
                        BlockSpec parsed = parseBlockString(id);
                        spec = new BlockSpec(parsed.id, SocketServer.hasVal(obj, "meta") ? meta : parsed.meta, snbt);
                    } else {
                        continue;
                    }
                    if (isAirId(spec.id)) {
                        continue;
                    }
                    Integer idx = pIndex.get(spec.id);
                    if (idx == null) {
                        idx = Integer.valueOf(palette.size());
                        palette.add(spec.id);
                        pIndex.put(spec.id, idx);
                    }
                    int off = x + w * (y + h * z);
                    blocks[off] = idx.intValue();
                    metadata[off] = spec.meta;
                    if (spec.snbt != null && !spec.snbt.trim().isEmpty()) {
                        tes.add(new TeSpec(x, y, z, spec.snbt.trim()));
                    }
                }
            }
        }
        return new StructureData(w, h, l, palette.toArray(new String[0]), blocks, metadata, tes);
    }

    private static StructureData parseCompactStructure(JsonObject obj) {
        JsonArray sizeArr = obj.getAsJsonArray("size");
        int w = sizeArr.get(0).getAsInt();
        int h = sizeArr.get(1).getAsInt();
        int l = sizeArr.get(2).getAsInt();
        JsonArray palArr = obj.getAsJsonArray("palette");
        String[] palette = new String[palArr.size()];
        for (int i = 0; i < palArr.size(); i++) {
            palette[i] = palArr.get(i).getAsString();
        }
        int total = w * h * l;
        int[] blocks = new int[total];
        int[] metadata = new int[total];
        JsonArray bArr = obj.getAsJsonArray("blocks");
        JsonArray mArr = obj.has("metadata") && obj.get("metadata").isJsonArray()
            ? obj.getAsJsonArray("metadata") : null;
        int n = Math.min(total, bArr.size());
        for (int i = 0; i < n; i++) {
            blocks[i] = bArr.get(i).getAsInt();
            metadata[i] = (mArr != null && i < mArr.size()) ? mArr.get(i).getAsInt() : 0;
        }
        List<TeSpec> tes = new ArrayList<TeSpec>();
        if (obj.has("tileEntities") && obj.get("tileEntities").isJsonArray()) {
            JsonArray teArr = obj.getAsJsonArray("tileEntities");
            for (int i = 0; i < teArr.size(); i++) {
                JsonObject teObj = teArr.get(i).getAsJsonObject();
                int tx = (int) SocketServer.rn(teObj, "x");
                int ty = (int) SocketServer.rn(teObj, "y");
                int tz = (int) SocketServer.rn(teObj, "z");
                String snbt = SocketServer.rs(teObj, "snbt");
                if (!snbt.trim().isEmpty()) {
                    tes.add(new TeSpec(tx, ty, tz, snbt.trim()));
                }
            }
        }
        return new StructureData(w, h, l, palette, blocks, metadata, tes);
    }

    private static int[] tightBounds(StructureData sd) {
        int minX = sd.w, minY = sd.h, minZ = sd.l;
        int maxX = -1, maxY = -1, maxZ = -1;
        for (int z = 0; z < sd.l; z++) {
            for (int y = 0; y < sd.h; y++) {
                for (int x = 0; x < sd.w; x++) {
                    int off = x + sd.w * (y + sd.h * z);
                    int pi = sd.blocks[off];
                    if (pi < 0 || pi >= sd.palette.length) {
                        continue;
                    }
                    if (!isAirId(sd.palette[pi])) {
                        if (x < minX) minX = x;
                        if (y < minY) minY = y;
                        if (z < minZ) minZ = z;
                        if (x > maxX) maxX = x;
                        if (y > maxY) maxY = y;
                        if (z > maxZ) maxZ = z;
                    }
                }
            }
        }
        if (maxX < 0) {
            return null;
        }
        return new int[] {minX, minY, minZ, maxX - minX + 1, maxY - minY + 1, maxZ - minZ + 1};
    }

    private static void clearBox(Object world, Object mpos, Method setPos, Method setState,
                                 Method removeTe, Object airState, int[] box) throws Exception {
        for (int x = box[0]; x <= box[3]; x++) {
            for (int z = box[2]; z <= box[5]; z++) {
                for (int y = box[1]; y <= box[4]; y++) {
                    setPos.invoke(mpos, Integer.valueOf(x), Integer.valueOf(y), Integer.valueOf(z));
                    removeTe.invoke(world, mpos);
                    setState.invoke(world, mpos, airState, Integer.valueOf(2));
                }
            }
        }
    }

    private static void buildBackdrop(Object world, Object mpos, Method setPos, Method setState,
                                      Method removeTe, Object darkState, Object lightState,
                                      int x0, int y0, int z0, int w, int h, int l) throws Exception {
        // Floor at y = y0 - 1 over [x0-1, x0+w) x [z0-1, z0+l)
        int fy = y0 - 1;
        for (int x = x0 - 1; x < x0 + w; x++) {
            for (int z = z0 - 1; z < z0 + l; z++) {
                setPos.invoke(mpos, Integer.valueOf(x), Integer.valueOf(fy), Integer.valueOf(z));
                removeTe.invoke(world, mpos);
                Object st = (((x + fy + z) & 1) == 0) ? darkState : lightState;
                setState.invoke(world, mpos, st, Integer.valueOf(2));
            }
        }
        // Back wall at z = z0 - 1 over [x0-1, x0+w) x [y0, y0+h)
        int bz = z0 - 1;
        for (int x = x0 - 1; x < x0 + w; x++) {
            for (int y = y0; y < y0 + h; y++) {
                setPos.invoke(mpos, Integer.valueOf(x), Integer.valueOf(y), Integer.valueOf(bz));
                removeTe.invoke(world, mpos);
                Object st = (((x + y + bz) & 1) == 0) ? darkState : lightState;
                setState.invoke(world, mpos, st, Integer.valueOf(2));
            }
        }
        // Left wall at x = x0 - 1 over [z0, z0+l) x [y0, y0+h)
        int lx = x0 - 1;
        for (int z = z0; z < z0 + l; z++) {
            for (int y = y0; y < y0 + h; y++) {
                setPos.invoke(mpos, Integer.valueOf(lx), Integer.valueOf(y), Integer.valueOf(z));
                removeTe.invoke(world, mpos);
                Object st = (((lx + y + z) & 1) == 0) ? darkState : lightState;
                setState.invoke(world, mpos, st, Integer.valueOf(2));
            }
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static void setPlayerFlyingAndSafe(Object sp) throws Exception {
        Object caps = ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, "field_71075_bZ");
        Class<?> capsCls = cls("net.minecraft.entity.player.PlayerCapabilities");
        ObfuscationReflectionHelper.setPrivateValue((Class) capsCls, caps, Boolean.TRUE, "field_75101_c");
        ObfuscationReflectionHelper.setPrivateValue((Class) capsCls, caps, Boolean.TRUE, "field_75100_b");
        ObfuscationReflectionHelper.setPrivateValue((Class) capsCls, caps, Boolean.TRUE, "field_75102_a");
        sp.getClass().getMethod("func_71016_p").invoke(sp);
        try {
            float maxHp = ((Number) sp.getClass().getMethod("func_110138_aP").invoke(sp)).floatValue();
            sp.getClass().getMethod("func_70606_j", float.class).invoke(sp, Float.valueOf(maxHp));
        } catch (Throwable ignored) {
        }
        Class<?> entCls = Mc.entityClass();
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, sp, Double.valueOf(0.0), "field_70159_w");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, sp, Double.valueOf(0.0), "field_70181_x");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, sp, Double.valueOf(0.0), "field_70179_y");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, sp, Float.valueOf(0.0f), "field_70143_R");
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static void enforceEnvironmentAndFlight(Object world, Object sp, int[] stageBox) throws Exception {
        world.getClass().getMethod("func_72877_b", long.class).invoke(world, Long.valueOf(6000L));
        Object wi = world.getClass().getMethod("func_72912_H").invoke(world);
        wi.getClass().getMethod("func_76084_b", boolean.class).invoke(wi, Boolean.FALSE);
        wi.getClass().getMethod("func_76069_a", boolean.class).invoke(wi, Boolean.FALSE);
        try {
            wi.getClass().getMethod("func_176142_i", int.class).invoke(wi, Integer.valueOf(120000));
            wi.getClass().getMethod("func_76080_g", int.class).invoke(wi, Integer.valueOf(0));
            wi.getClass().getMethod("func_76090_f", int.class).invoke(wi, Integer.valueOf(0));
        } catch (Throwable ignored) {
        }
        Object gr = world.getClass().getMethod("func_82736_K").invoke(world);
        Method setRule = gr.getClass().getMethod("func_82764_b", String.class, String.class);
        setRule.invoke(gr, "doDaylightCycle", "false");
        setRule.invoke(gr, "doWeatherCycle", "false");
        setRule.invoke(gr, "doMobSpawning", "false");

        LittleTilesCompat.destroyServerAnimationsInBox(world, stageBox);
        List<Object> loaded = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.world.World"), world, "field_72996_f");
        Class<?> playerCls = cls("net.minecraft.entity.player.EntityPlayer");
        Method removeEntity = world.getClass().getMethod("func_72900_e", Mc.entityClass());
        List<Object> snap = new ArrayList<Object>(loaded);
        for (int i = 0; i < snap.size(); i++) {
            Object e = snap.get(i);
            if (playerCls.isInstance(e)) {
                continue;
            }
            double ex = Mc.d(e, "field_70165_t");
            double ey = Mc.d(e, "field_70163_u");
            double ez = Mc.d(e, "field_70161_v");
            if (ex >= stageBox[0] - 8 && ex <= stageBox[3] + 8
                && ey >= stageBox[1] - 8 && ey <= stageBox[4] + 16
                && ez >= stageBox[2] - 8 && ez <= stageBox[5] + 8) {
                LittleTilesCompat.notifyAnimationRemoved(e);
                removeEntity.invoke(world, e);
            }
        }

        setPlayerFlyingAndSafe(sp);
    }

    private static int applyTileEntities(Object world, List<TeSpec> tes, int ox, int oy, int oz,
                                         Method getState, Method getTe, Method setTe, Method notifyUpdate) throws Exception {
        if (tes.isEmpty()) {
            return 0;
        }
        Class<?> posCls = cls("net.minecraft.util.math.BlockPos");
        Class<?> jsonToNbt = cls("net.minecraft.nbt.JsonToNBT");
        Class<?> nbtCls = cls("net.minecraft.nbt.NBTTagCompound");
        Class<?> teCls = cls("net.minecraft.tileentity.TileEntity");
        Constructor<?> tePosCtor = posCls.getConstructor(int.class, int.class, int.class);
        Method parseTag = jsonToNbt.getMethod("func_180713_a", String.class);
        Method setInt = nbtCls.getMethod("func_74768_a", String.class, int.class);
        Method readNbt = teCls.getMethod("func_145839_a", nbtCls);
        Method createTe = teCls.getMethod("func_190200_a", cls("net.minecraft.world.World"), nbtCls);
        Method markDirty = teCls.getMethod("func_70296_d");
        int applied = 0;
        for (int i = 0; i < tes.size(); i++) {
            TeSpec ts = tes.get(i);
            int wx = ox + ts.x;
            int wy = oy + ts.y;
            int wz = oz + ts.z;
            try {
                Object tag = parseTag.invoke(null, ts.snbt);
                setInt.invoke(tag, "x", Integer.valueOf(wx));
                setInt.invoke(tag, "y", Integer.valueOf(wy));
                setInt.invoke(tag, "z", Integer.valueOf(wz));
                Object pos = tePosCtor.newInstance(Integer.valueOf(wx), Integer.valueOf(wy), Integer.valueOf(wz));
                Object te = getTe.invoke(world, pos);
                if (te != null) {
                    readNbt.invoke(te, tag);
                    markDirty.invoke(te);
                } else {
                    te = createTe.invoke(null, world, tag);
                    if (te != null) {
                        setTe.invoke(world, pos, te);
                        markDirty.invoke(te);
                    }
                }
                Object st = getState.invoke(world, pos);
                notifyUpdate.invoke(world, pos, st, st, Integer.valueOf(3));
                applied++;
            } catch (Throwable t) {
                AgentMod.LOG.warn("E2EE-AGENT studio TE failed at " + wx + "," + wy + "," + wz + ": " + t);
            }
        }
        return applied;
    }

    private static double[] computeViewCamera(String view, double[] objBounds, double margin, float targetFov) {
        double cx = (objBounds[0] + objBounds[3]) * 0.5;
        double cy = (objBounds[1] + objBounds[4]) * 0.5;
        double cz = (objBounds[2] + objBounds[5]) * 0.5;
        double hx = Math.max(0.05, (objBounds[3] - objBounds[0]) * 0.5);
        double hy = Math.max(0.05, (objBounds[4] - objBounds[1]) * 0.5);
        double hz = Math.max(0.05, (objBounds[5] - objBounds[2]) * 0.5);

        double dirX, dirY, dirZ;
        double rightX, rightY, rightZ;
        double upX, upY, upZ;
        float yaw, pitch;
        if ("FRONT".equals(view)) {
            dirX = 0; dirY = 0; dirZ = 1;
            rightX = 1; rightY = 0; rightZ = 0;
            upX = 0; upY = 1; upZ = 0;
            yaw = 180.0f; pitch = 0.0f;
        } else if ("SIDE".equals(view)) {
            dirX = 1; dirY = 0; dirZ = 0;
            rightX = 0; rightY = 0; rightZ = -1;
            upX = 0; upY = 1; upZ = 0;
            yaw = 90.0f; pitch = 0.0f;
        } else if ("TOP".equals(view)) {
            dirX = 0; dirY = 1; dirZ = 0;
            rightX = 1; rightY = 0; rightZ = 0;
            upX = 0; upY = 0; upZ = -1;
            yaw = 180.0f; pitch = 90.0f;
        } else {
            dirX = 1.0 / SQRT3; dirY = 1.0 / SQRT3; dirZ = 1.0 / SQRT3;
            rightX = 1.0 / SQRT2; rightY = 0.0; rightZ = -1.0 / SQRT2;
            upX = -1.0 / SQRT6; upY = 2.0 / SQRT6; upZ = -1.0 / SQRT6;
            yaw = 135.0f; pitch = 35.26439f;
        }

        int[] disp = Mc.displaySizeSafe();
        double portraitScale = (disp[0] > 0 && disp[1] > 0 && disp[0] < disp[1])
            ? (disp[1] / (double) disp[0]) : 1.0;
        double tanHalf = Math.tan(Math.toRadians(targetFov * 0.5));
        double d = 0.0;
        for (int sx = -1; sx <= 1; sx += 2) {
            for (int sy = -1; sy <= 1; sy += 2) {
                for (int sz = -1; sz <= 1; sz += 2) {
                    double px = sx * hx, py = sy * hy, pz = sz * hz;
                    double u = Math.abs(px * rightX + py * rightY + pz * rightZ);
                    double v = Math.abs(px * upX + py * upY + pz * upZ);
                    double w = px * dirX + py * dirY + pz * dirZ;
                    double reqD = w + (margin * Math.max(u, v)) / tanHalf;
                    if (reqD > d) {
                        d = reqD;
                    }
                }
            }
        }
        double finalSquareTan = tanHalf;
        if (d > MAX_CAM_DIST) {
            d = MAX_CAM_DIST;
            double maxTan = tanHalf;
            for (int sx = -1; sx <= 1; sx += 2) {
                for (int sy = -1; sy <= 1; sy += 2) {
                    for (int sz = -1; sz <= 1; sz += 2) {
                        double px = sx * hx, py = sy * hy, pz = sz * hz;
                        double u = Math.abs(px * rightX + py * rightY + pz * rightZ);
                        double v = Math.abs(px * upX + py * upY + pz * upZ);
                        double w = px * dirX + py * dirY + pz * dirZ;
                        double t = (margin * Math.max(u, v)) / Math.max(1.0, d - w);
                        if (t > maxTan) {
                            maxTan = t;
                        }
                    }
                }
            }
            finalSquareTan = maxTan;
        }
        float fov = (float) Math.min(120.0, Math.toDegrees(2.0 * Math.atan(finalSquareTan * portraitScale)));
        double camX = cx + dirX * d;
        double camY = cy + dirY * d;
        double camZ = cz + dirZ * d;
        return new double[] {camX, camY, camZ, yaw, pitch, fov, d};
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static void snapClientPlayer(Object p, double camX, double feetY, double camZ,
                                         float yaw, float pitch, boolean enableNoClip) throws Exception {
        Class<?> entCls = Mc.entityClass();
        Class<?> livCls = Mc.livingClass();
        Object caps = ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.entity.player.EntityPlayer"), p, "field_71075_bZ");
        Class<?> capsCls = cls("net.minecraft.entity.player.PlayerCapabilities");
        ObfuscationReflectionHelper.setPrivateValue((Class) capsCls, caps, Boolean.TRUE, "field_75101_c");
        ObfuscationReflectionHelper.setPrivateValue((Class) capsCls, caps, Boolean.TRUE, "field_75100_b");
        ObfuscationReflectionHelper.setPrivateValue((Class) capsCls, caps, Boolean.TRUE, "field_75102_a");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Boolean.valueOf(enableNoClip), "field_70145_X");
        // Update Entity pos AND boundingBox atomically (func_70080_a = setPositionAndRotation).
        p.getClass().getMethod("func_70080_a",
            double.class, double.class, double.class, float.class, float.class)
            .invoke(p, Double.valueOf(camX), Double.valueOf(feetY), Double.valueOf(camZ),
                Float.valueOf(yaw), Float.valueOf(pitch));
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(camX), "field_70165_t");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(feetY), "field_70163_u");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(camZ), "field_70161_v");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(camX), "field_70169_q");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(feetY), "field_70167_r");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(camZ), "field_70166_s");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(camX), "field_70142_S");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(feetY), "field_70137_T");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(camZ), "field_70136_U");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Float.valueOf(yaw), "field_70177_z");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Float.valueOf(pitch), "field_70125_A");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Float.valueOf(yaw), "field_70126_B");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Float.valueOf(pitch), "field_70127_C");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(0.0), "field_70159_w");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(0.0), "field_70181_x");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Double.valueOf(0.0), "field_70179_y");
        ObfuscationReflectionHelper.setPrivateValue((Class) entCls, p, Float.valueOf(0.0f), "field_70143_R");
        try {
            ObfuscationReflectionHelper.setPrivateValue((Class) livCls, p, Float.valueOf(yaw), "field_70759_as");
            ObfuscationReflectionHelper.setPrivateValue((Class) livCls, p, Float.valueOf(yaw), "field_70758_at");
            ObfuscationReflectionHelper.setPrivateValue((Class) livCls, p, Float.valueOf(yaw), "field_70761_aq");
            ObfuscationReflectionHelper.setPrivateValue((Class) livCls, p, Float.valueOf(yaw), "field_70760_ar");
        } catch (Throwable ignored) {
        }
    }

    private static void snapClientCameraOnly(final double camX, final double camY, final double camZ,
                                             final float yaw, final float pitch, final boolean enableNoClip) throws Exception {
        Mc.sync(new Callable<Void>() {
            @Override
            public Void call() throws Exception {
                Object p = Mc.player();
                double eye = ((Number) p.getClass().getMethod("func_70047_e").invoke(p)).doubleValue();
                snapClientPlayer(p, camX, camY - eye, camZ, yaw, pitch, enableNoClip);
                return null;
            }
        });
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static void teleportServerAndClient(Object server, final double camX, final double camY, final double camZ,
                                                final float yaw, final float pitch, final boolean enableNoClip) throws Exception {
        final double[] feetYHolder = new double[] {camY};
        Mc.sync(new Callable<Void>() {
            @Override
            public Void call() throws Exception {
                Object p = Mc.player();
                double eye = ((Number) p.getClass().getMethod("func_70047_e").invoke(p)).doubleValue();
                double feetY = camY - eye;
                feetYHolder[0] = feetY;
                snapClientPlayer(p, camX, feetY, camZ, yaw, pitch, enableNoClip);
                return null;
            }
        });
        if (server != null) {
            final double fy = feetYHolder[0];
            Mc.syncServer(server, new Callable<Void>() {
                @Override
                public Void call() throws Exception {
                    Object sp = Mc.serverPlayer(server);
                    if (sp == null) {
                        return null;
                    }
                    setPlayerFlyingAndSafe(sp);
                    Object conn = ObfuscationReflectionHelper.getPrivateValue(
                        (Class) cls("net.minecraft.entity.player.EntityPlayerMP"), sp, "field_71135_a");
                    if (conn != null) {
                        conn.getClass().getMethod("func_147364_a",
                            double.class, double.class, double.class, float.class, float.class)
                            .invoke(conn, Double.valueOf(camX), Double.valueOf(fy), Double.valueOf(camZ),
                                Float.valueOf(yaw), Float.valueOf(pitch));
                    } else {
                        sp.getClass().getMethod("func_70634_a", double.class, double.class, double.class)
                            .invoke(sp, Double.valueOf(camX), Double.valueOf(fy), Double.valueOf(camZ));
                    }
                    return null;
                }
            }, 10_000L);
            // Allow SPacketPlayerPosLook to land before re-snapping client interpolation fields.
            Thread.sleep(120L);
        }
        final double fy = feetYHolder[0];
        Mc.sync(new Callable<Void>() {
            @Override
            public Void call() throws Exception {
                snapClientPlayer(Mc.player(), camX, fy, camZ, yaw, pitch, enableNoClip);
                return null;
            }
        });
    }

    private static boolean isClientSynced(int[] stageBox, int[] sentinelFloor, int[] sentinelWall) {
        resolveIdleRefs();
        try {
            return Mc.sync(new Callable<Boolean>() {
                @Override
                public Boolean call() {
                    try {
                        Object mc = Mc.minecraft();
                        Object cw = fMcWorld.get(mc);
                        if (cw == null) {
                            return Boolean.FALSE;
                        }
                        if (stageBox != null && mWorldGetChunkProvider != null && mChunkProviderGetLoaded != null) {
                            Object cp = mWorldGetChunkProvider.invoke(cw);
                            int minCx = Math.floorDiv(stageBox[0], 16);
                            int maxCx = Math.floorDiv(stageBox[3], 16);
                            int minCz = Math.floorDiv(stageBox[2], 16);
                            int maxCz = Math.floorDiv(stageBox[5], 16);
                            for (int cx = minCx; cx <= maxCx; cx++) {
                                for (int cz = minCz; cz <= maxCz; cz++) {
                                    Object ch = mChunkProviderGetLoaded.invoke(cp, Integer.valueOf(cx), Integer.valueOf(cz));
                                    if (ch == null) {
                                        return Boolean.FALSE;
                                    }
                                }
                            }
                        }
                        List<Object[]> checks = lastSyncChecks;
                        if (checks != null && !checks.isEmpty() && posCtor != null
                            && mWorldGetState != null && mStateGetBlock != null && mBlockGetRegName != null) {
                            for (int i = 0; i < checks.size(); i++) {
                                int[] pt = (int[]) checks.get(i)[0];
                                String expected = (String) checks.get(i)[1];
                                Object bp = posCtor.newInstance(
                                    Integer.valueOf(pt[0]), Integer.valueOf(pt[1]), Integer.valueOf(pt[2]));
                                Object st = mWorldGetState.invoke(cw, bp);
                                Object blk = mStateGetBlock.invoke(st);
                                Object reg = mBlockGetRegName.invoke(blk);
                                String name = reg != null ? String.valueOf(reg) : "";
                                if (!expected.equals(name)) {
                                    return Boolean.FALSE;
                                }
                            }
                        } else if (sentinelFloor != null && sentinelWall != null && posCtor != null
                            && mWorldGetState != null && mStateGetBlock != null && mBlockGetRegName != null) {
                            int[][] pts = new int[][] {sentinelFloor, sentinelWall};
                            for (int i = 0; i < pts.length; i++) {
                                Object bp = posCtor.newInstance(
                                    Integer.valueOf(pts[i][0]), Integer.valueOf(pts[i][1]), Integer.valueOf(pts[i][2]));
                                Object st = mWorldGetState.invoke(cw, bp);
                                Object blk = mStateGetBlock.invoke(st);
                                Object reg = mBlockGetRegName.invoke(blk);
                                String name = reg != null ? String.valueOf(reg) : "";
                                if (name.isEmpty() || "minecraft:air".equals(name)) {
                                    return Boolean.FALSE;
                                }
                            }
                        }
                        return Boolean.TRUE;
                    } catch (Throwable ignored) {
                        return Boolean.FALSE;
                    }
                }
            }, 2000L).booleanValue();
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static void waitForClientSyncAndMarkDirty(int[] stageBox, int[] sentinelFloor, int[] sentinelWall, long maxMs)
        throws InterruptedException {
        // Give the integrated server at least one tick to flush PlayerChunkMapEntry packets.
        Thread.sleep(100L);
        long deadline = System.currentTimeMillis() + maxMs;
        boolean synced = false;
        while (System.currentTimeMillis() < deadline) {
            if (isClientSynced(stageBox, sentinelFloor, sentinelWall)) {
                synced = true;
                break;
            }
            Thread.sleep(60L);
        }
        if (!synced) {
            AgentMod.LOG.warn("E2EE-AGENT waitForClientSync timed out after " + maxMs + "ms");
        }
        // Explicitly kick RenderGlobal/Nothirium to dirty the full union range.
        if (stageBox != null && mRgMarkRange != null && fMcRenderGlobal != null) {
            try {
                Mc.sync(new Callable<Void>() {
                    @Override
                    public Void call() {
                        try {
                            Object rg = fMcRenderGlobal.get(Mc.minecraft());
                            if (rg != null) {
                                mRgMarkRange.invoke(rg,
                                    Integer.valueOf(stageBox[0] - 1),
                                    Integer.valueOf(Math.max(0, stageBox[1] - 1)),
                                    Integer.valueOf(stageBox[2] - 1),
                                    Integer.valueOf(stageBox[3] + 1),
                                    Integer.valueOf(Math.min(255, stageBox[4] + 1)),
                                    Integer.valueOf(stageBox[5] + 1));
                            }
                        } catch (Throwable ignored) {
                        }
                        return null;
                    }
                }, 2000L);
            } catch (Throwable ignored) {
            }
        }
        waitFrames(2, 1000L);
    }

    private static String waitRenderIdle(long maxMs, final int[] stageBox, final List<int[]> ltTeCoords) throws InterruptedException {
        resolveIdleRefs();
        long deadline = System.currentTimeMillis() + maxMs;
        int idleStreak = 0;
        String lastReason = "unknown";
        while (System.currentTimeMillis() < deadline) {
            String reason = "sync-error";
            try {
                reason = Mc.sync(new Callable<String>() {
                    @Override
                    public String call() {
                        try {
                            Object mc = Mc.minecraft();
                            Object cw = fMcWorld != null ? fMcWorld.get(mc) : null;
                            String nr = NothiriumCompat.stageUnreadyReason(stageBox);
                            if (nr != null) {
                                return nr;
                            }
                            String lr = LittleTilesCompat.renderUnreadyReason(cw, ltTeCoords);
                            if (lr != null) {
                                return lr;
                            }
                            if (!NothiriumCompat.isLoaded() && fMcRenderGlobal != null) {
                                Object rg = fMcRenderGlobal.get(mc);
                                if (rg != null) {
                                    if (fRgChunksToUpdate != null) {
                                        Object toUpdate = fRgChunksToUpdate.get(rg);
                                        if (toUpdate instanceof Set && !((Set<?>) toUpdate).isEmpty()) {
                                            return "vanilla:chunksToUpdate=" + ((Set<?>) toUpdate).size();
                                        }
                                    }
                                    if (fRgDispatcher != null) {
                                        Object disp = fRgDispatcher.get(rg);
                                        if (disp != null) {
                                            if (fDispUpdates != null) {
                                                Object q1 = fDispUpdates.get(disp);
                                                if (q1 instanceof Queue && !((Queue<?>) q1).isEmpty()) {
                                                    return "vanilla:updates=" + ((Queue<?>) q1).size();
                                                }
                                            }
                                            if (fDispUploads != null) {
                                                Object q2 = fDispUploads.get(disp);
                                                if (q2 instanceof Queue && !((Queue<?>) q2).isEmpty()) {
                                                    return "vanilla:uploads=" + ((Queue<?>) q2).size();
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            return null;
                        } catch (Throwable t) {
                            return "exception:" + t.getClass().getSimpleName();
                        }
                    }
                }, 2000L);
            } catch (Throwable ignored) {
            }
            if (reason == null) {
                if (++idleStreak >= 3) {
                    return null;
                }
            } else {
                lastReason = reason;
                idleStreak = 0;
            }
            Thread.sleep(60L);
        }
        AgentMod.LOG.warn("E2EE-AGENT waitRenderIdle timed out after " + maxMs + "ms (lastReason=" + lastReason + ")");
        return lastReason;
    }

    private static void waitFrames(int count, long maxMs) throws InterruptedException {
        long start = StudioHooks.renderFrames;
        long deadline = System.currentTimeMillis() + maxMs;
        while (System.currentTimeMillis() < deadline) {
            if (StudioHooks.renderFrames >= start + count) {
                return;
            }
            Thread.sleep(16L);
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static SavedClientState enterCaptureMode(final int minRenderDist) throws Exception {
        LookHold.unlock();
        try {
            Actions.close();
        } catch (Throwable ignored) {
        }
        return Mc.sync(new Callable<SavedClientState>() {
            @Override
            public SavedClientState call() throws Exception {
                SavedClientState s = new SavedClientState();
                Object mc = Mc.minecraft();
                Object gs = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71474_y");
                Class<?> gsCls = cls("net.minecraft.client.settings.GameSettings");
                s.hideGUI = Boolean.TRUE.equals(ObfuscationReflectionHelper.getPrivateValue((Class) gsCls, gs, "field_74319_N"));
                s.clouds = ((Number) ObfuscationReflectionHelper.getPrivateValue((Class) gsCls, gs, "field_74345_l")).intValue();
                s.gamma = ((Number) ObfuscationReflectionHelper.getPrivateValue((Class) gsCls, gs, "field_74333_Y")).floatValue();
                s.viewBobbing = Boolean.TRUE.equals(ObfuscationReflectionHelper.getPrivateValue((Class) gsCls, gs, "field_74336_f"));
                s.thirdPerson = ((Number) ObfuscationReflectionHelper.getPrivateValue((Class) gsCls, gs, "field_74320_O")).intValue();
                s.renderDistance = ((Number) ObfuscationReflectionHelper.getPrivateValue((Class) gsCls, gs, "field_151451_c")).intValue();
                s.cursorVisible = CursorBot.visible;

                ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Boolean.TRUE, "field_74319_N");
                ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Integer.valueOf(0), "field_74345_l");
                ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Float.valueOf(1.0f), "field_74333_Y");
                ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Boolean.FALSE, "field_74336_f");
                ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Integer.valueOf(0), "field_74320_O");
                if (s.renderDistance < minRenderDist) {
                    ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Integer.valueOf(minRenderDist), "field_151451_c");
                }
                CursorBot.visible = false;

                if (Loader.isModLoaded("theoneprobe")) {
                    try {
                        Class<?> topCfg = cls("mcjty.theoneprobe.config.Config");
                        Field fVis = topCfg.getField("isVisible");
                        s.hasTop = true;
                        s.topVisible = fVis.getBoolean(null);
                        fVis.setBoolean(null, false);
                        Field fJade = topCfg.getField("jade");
                        Object jadeObj = fJade.get(null);
                        if (jadeObj != null) {
                            Field fTip = jadeObj.getClass().getField("displayTooltip");
                            s.hasTopJade = true;
                            s.topJadeVisible = fTip.getBoolean(jadeObj);
                            fTip.setBoolean(jadeObj, false);
                        }
                    } catch (Throwable ignored) {
                    }
                }

                try {
                    Object p = Mc.player();
                    s.hasPlayer = true;
                    s.noClip = Boolean.TRUE.equals(ObfuscationReflectionHelper.getPrivateValue((Class) Mc.entityClass(), p, "field_70145_X"));
                } catch (Throwable ignored) {
                }

                StudioHooks.active = true;
                StudioHooks.hideOverlays = true;
                StudioHooks.disableFog = true;
                return s;
            }
        });
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static void exitCaptureMode(final SavedClientState s) {
        StudioHooks.reset();
        if (s == null) {
            return;
        }
        try {
            Mc.sync(new Callable<Void>() {
                @Override
                public Void call() throws Exception {
                    Object mc = Mc.minecraft();
                    Object gs = ObfuscationReflectionHelper.getPrivateValue(
                        (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71474_y");
                    Class<?> gsCls = cls("net.minecraft.client.settings.GameSettings");
                    ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Boolean.valueOf(s.hideGUI), "field_74319_N");
                    ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Integer.valueOf(s.clouds), "field_74345_l");
                    ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Float.valueOf(s.gamma), "field_74333_Y");
                    ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Boolean.valueOf(s.viewBobbing), "field_74336_f");
                    ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Integer.valueOf(s.thirdPerson), "field_74320_O");
                    if (s.renderDistance != ((Number) ObfuscationReflectionHelper.getPrivateValue((Class) gsCls, gs, "field_151451_c")).intValue()) {
                        ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Integer.valueOf(s.renderDistance), "field_151451_c");
                    }
                    CursorBot.visible = s.cursorVisible;
                    if (s.hasTop) {
                        try {
                            Class<?> topCfg = cls("mcjty.theoneprobe.config.Config");
                            topCfg.getField("isVisible").setBoolean(null, s.topVisible);
                            if (s.hasTopJade) {
                                Object jadeObj = topCfg.getField("jade").get(null);
                                if (jadeObj != null) {
                                    jadeObj.getClass().getField("displayTooltip").setBoolean(jadeObj, s.topJadeVisible);
                                }
                            }
                        } catch (Throwable ignored) {
                        }
                    }
                    if (s.hasPlayer) {
                        try {
                            ObfuscationReflectionHelper.setPrivateValue((Class) Mc.entityClass(), Mc.player(), Boolean.valueOf(s.noClip), "field_70145_X");
                        } catch (Throwable ignored) {
                        }
                    }
                    return null;
                }
            }, 3000L);
        } catch (Throwable ignored) {
        }
    }

    private static BufferedImage cropSquareAndScale(BufferedImage src, int tileSize) {
        int sw = src.getWidth();
        int sh = src.getHeight();
        int sq = Math.min(sw, sh);
        int sx = (sw - sq) / 2;
        int sy = (sh - sq) / 2;
        BufferedImage dst = new BufferedImage(tileSize, tileSize, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = dst.createGraphics();
        g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
        g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
        g.drawImage(src, 0, 0, tileSize, tileSize, sx, sy, sx + sq, sy + sq, null);
        g.dispose();
        return dst;
    }

    private static BufferedImage stitch2x2(BufferedImage[] views, String[] labels, int tileSize, boolean drawLabels) {
        int full = tileSize * 2;
        BufferedImage out = new BufferedImage(full, full, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = out.createGraphics();
        g.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
        int[][] coords = new int[][] {{0, 0}, {tileSize, 0}, {0, tileSize}, {tileSize, tileSize}};
        Font font = new Font("SansSerif", Font.BOLD, Math.max(12, tileSize / 28));
        g.setFont(font);
        for (int i = 0; i < 4; i++) {
            BufferedImage tile = cropSquareAndScale(views[i], tileSize);
            int ox = coords[i][0];
            int oy = coords[i][1];
            g.drawImage(tile, ox, oy, null);
            if (drawLabels) {
                String lbl = labels[i];
                int padX = 8;
                int padY = 4;
                int tw = g.getFontMetrics().stringWidth(lbl);
                int th = g.getFontMetrics().getAscent();
                g.setColor(new Color(0, 0, 0, 150));
                g.fillRoundRect(ox + 8, oy + 8, tw + padX * 2, th + padY * 2, 6, 6);
                g.setColor(Color.WHITE);
                g.drawString(lbl, ox + 8 + padX, oy + 8 + padY + th - 2);
            }
        }
        g.setColor(new Color(30, 30, 30, 220));
        g.fillRect(tileSize - 1, 0, 2, full);
        g.fillRect(0, tileSize - 1, full, 2);
        g.dispose();
        return out;
    }

    private static File resolveOutputFile(JsonObject req) {
        String custom = SocketServer.rs(req, "out").trim();
        if (!custom.isEmpty()) {
            File f = new File(custom);
            if (!f.isAbsolute()) {
                f = new File(Mc.gameDirSafe(), custom);
            }
            return f;
        }
        File base = new File(new File(Mc.gameDirSafe(), ".cache"), "e2ee-agent");
        return new File(base, "studio.png");
    }

    private static String writePngAtomic(BufferedImage img, File dst) throws Exception {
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
            return dst.getAbsolutePath().replace('\\', '/');
        } finally {
            try {
                if (tmp.exists()) {
                    tmp.delete();
                }
            } catch (Throwable ignored) {
            }
        }
    }

    private static void ensureNearStageBeforePlace(Object server, int[] origin) throws Exception {
        double dist = Mc.sync(new Callable<Double>() {
            @Override
            public Double call() {
                try {
                    Object p = Mc.player();
                    double dx = Mc.d(p, "field_70165_t") - origin[0];
                    double dy = Mc.d(p, "field_70163_u") - origin[1];
                    double dz = Mc.d(p, "field_70161_v") - origin[2];
                    return Double.valueOf(Math.sqrt(dx * dx + dy * dy + dz * dz));
                } catch (Throwable ignored) {
                    return Double.valueOf(999.0);
                }
            }
        });
        if (dist > 32.0) {
            teleportServerAndClient(server, origin[0] + 18.0, origin[1] + 18.0, origin[2] + 18.0, 135.0f, 35.26439f, false);
        }
    }

    private static JsonObject buildAndOptionallyPlace(final JsonObject req) throws Exception {
        final Object server = Mc.integratedServerSafe();
        if (server == null) {
            throw new IllegalStateException("integrated server not available");
        }
        ensurePlayerAlive();

        StructureData tempStruct = null;
        if (req.has("blocks") && req.get("blocks").isJsonArray()) {
            tempStruct = parseDenseBlocks(req.getAsJsonArray("blocks"));
        } else if (req.has("structure") && req.get("structure").isJsonObject()) {
            tempStruct = parseCompactStructure(req.getAsJsonObject("structure"));
        }
        final StructureData struct = tempStruct;

        String tempLtSnbt = null;
        if (req.has("lt") && req.get("lt").isJsonObject()) {
            JsonObject ltObj = req.getAsJsonObject("lt");
            tempLtSnbt = SocketServer.rs(ltObj, "snbt").trim();
            if (tempLtSnbt.isEmpty() && SocketServer.hasVal(ltObj, "file")) {
                File f = new File(SocketServer.rs(ltObj, "file").trim());
                if (!f.isAbsolute()) {
                    f = new File(Mc.gameDirSafe(), f.getPath());
                }
                tempLtSnbt = new String(Files.readAllBytes(f.toPath()), java.nio.charset.StandardCharsets.UTF_8).trim();
            }
        }
        final String ltSnbt = (tempLtSnbt != null && !tempLtSnbt.isEmpty()) ? tempLtSnbt : null;
        if (ltSnbt != null && !LittleTilesCompat.isLoaded()) {
            throw new IllegalStateException("LittleTiles mod is not loaded");
        }

        final int[] origin = parseOrigin(req);
        // Move player near origin before placement so PlayerChunkMap tracks all stage chunks immediately.
        ensureNearStageBeforePlace(server, origin);

        final int[] reqSize = parseSize(req);
        final boolean hasExplicitSize = SocketServer.hasVal(req, "size");
        final boolean hasPad = SocketServer.hasVal(req, "pad");
        final int reqPad = hasPad ? Math.max(0, (int) SocketServer.rn(req, "pad")) : -1;
        final int[] tight = struct != null ? tightBounds(struct) : null;

        // Phase 1 (server): clear old stage, build backdrop, and destroy previous server animations.
        final Object[] prep = Mc.syncServer(server, new Callable<Object[]>() {
            @Override
            public Object[] call() throws Exception {
                Object world = Mc.worldServerForPlayer(server);
                Object sp = Mc.serverPlayer(server);
                if (world == null || sp == null) {
                    throw new IllegalStateException("world/player missing on integrated server");
                }

                LittleTilesCompat.Bounds ltBounds = ltSnbt != null ? LittleTilesCompat.parsePreviews(ltSnbt) : null;
                int contentW = 0, contentH = 0, contentL = 0;
                if (ltBounds != null) {
                    contentW = ltBounds.blockW;
                    contentH = ltBounds.blockH;
                    contentL = ltBounds.blockL;
                } else if (tight != null) {
                    contentW = tight[3];
                    contentH = tight[4];
                    contentL = tight[5];
                }

                int intW, intH, intL;
                if (contentW > 0) {
                    int maxDim = Math.max(contentW, Math.max(contentH, contentL));
                    int pad = hasPad ? reqPad : (maxDim <= 2 ? 1 : 2);
                    if (hasExplicitSize) {
                        intW = Math.max(reqSize[0], contentW);
                        intH = Math.max(reqSize[1], contentH);
                        intL = Math.max(reqSize[2], contentL);
                    } else {
                        intW = contentW + pad * 2;
                        intH = contentH + pad;
                        intL = contentL + pad * 2;
                    }
                } else {
                    intW = reqSize[0];
                    intH = reqSize[1];
                    intL = reqSize[2];
                }

                int x0 = origin[0];
                int y0 = origin[1];
                int z0 = origin[2];
                int[] newStageBox = new int[] {x0 - 1, y0 - 1, z0 - 1, x0 + intW - 1, y0 + intH - 1, z0 + intL - 1};
                int objOffX = contentW > 0 ? x0 + (intW - contentW) / 2 : x0;
                int objOffY = y0;
                int objOffZ = contentW > 0 ? z0 + (intL - contentL) / 2 : z0;

                Class<?> blockCls = cls("net.minecraft.block.Block");
                Class<?> stateCls = cls("net.minecraft.block.state.IBlockState");
                Class<?> posCls = cls("net.minecraft.util.math.BlockPos");
                Class<?> mposCls = cls("net.minecraft.util.math.BlockPos$MutableBlockPos");
                Method getBlock = blockCls.getMethod("func_149684_b", String.class);
                Method defState = blockCls.getMethod("func_176223_P");
                Method fromMeta = blockCls.getMethod("func_176203_a", int.class);
                Method setState = world.getClass().getMethod("func_180501_a", posCls, stateCls, int.class);
                Method removeTe = world.getClass().getMethod("func_175713_t", posCls);
                Object mpos = mposCls.getConstructor(int.class, int.class, int.class).newInstance(0, 0, 0);
                Method setPos = mposCls.getMethod("func_181079_c", int.class, int.class, int.class);

                Object airState = defState.invoke(getBlock.invoke(null, "minecraft:air"));
                Object concrete = getBlock.invoke(null, "minecraft:concrete");
                Object darkState = concrete != null ? fromMeta.invoke(concrete, Integer.valueOf(8)) : defState.invoke(getBlock.invoke(null, "minecraft:wool"));
                Object lightState = concrete != null ? fromMeta.invoke(concrete, Integer.valueOf(0)) : defState.invoke(getBlock.invoke(null, "minecraft:wool"));

                int[] oldStage = lastStageBox;
                if (oldStage != null) {
                    clearBox(world, mpos, setPos, setState, removeTe, airState, oldStage);
                }
                clearBox(world, mpos, setPos, setState, removeTe, airState,
                    new int[] {x0, y0, z0, x0 + intW - 1, y0 + intH - 1, z0 + intL - 1});
                buildBackdrop(world, mpos, setPos, setState, removeTe, darkState, lightState, x0, y0, z0, intW, intH, intL);
                int[] dirtyBox = oldStage != null
                    ? new int[] {
                        Math.min(oldStage[0], newStageBox[0]),
                        Math.min(oldStage[1], newStageBox[1]),
                        Math.min(oldStage[2], newStageBox[2]),
                        Math.max(oldStage[3], newStageBox[3]),
                        Math.max(oldStage[4], newStageBox[4]),
                        Math.max(oldStage[5], newStageBox[5]),
                    }
                    : newStageBox;
                lastStageBox = newStageBox;
                lastWorldFolder = Mc.activeWorldFolderSafe();
                lastDirtyUnionBox = dirtyBox;
                enforceEnvironmentAndFlight(world, sp, dirtyBox);
                return new Object[] {
                    ltBounds,
                    new int[] {x0, y0, z0, intW, intH, intL, objOffX, objOffY, objOffZ},
                    oldStage,
                    newStageBox,
                    dirtyBox,
                    Integer.valueOf(contentW),
                };
            }
        }, 60_000L);

        // Phase 2 (client): purge stale client animations and particles AFTER server teardown and BEFORE placement.
        final int[] dirtyBox = (int[]) prep[4];
        Mc.sync(new Callable<Void>() {
            @Override
            public Void call() {
                LittleTilesCompat.destroyClientAnimationsInBox(dirtyBox);
                try {
                    LittleTilesCompat.clearClientParticles(fMcWorld.get(Mc.minecraft()));
                } catch (Throwable ignored) {
                }
                return null;
            }
        }, 3000L);

        // Phase 3 (server): place new structure cleanly without racing the old stage's animations.
        return Mc.syncServer(server, new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object world = Mc.worldServerForPlayer(server);
                Object sp = Mc.serverPlayer(server);
                if (world == null || sp == null) {
                    throw new IllegalStateException("world/player missing on integrated server");
                }
                LittleTilesCompat.Bounds ltBounds = (LittleTilesCompat.Bounds) prep[0];
                int[] dims = (int[]) prep[1];
                int x0 = dims[0], y0 = dims[1], z0 = dims[2];
                int intW = dims[3], intH = dims[4], intL = dims[5];
                int objOffX = dims[6], objOffY = dims[7], objOffZ = dims[8];
                int[] oldStage = (int[]) prep[2];
                int[] newStageBox = (int[]) prep[3];

                Class<?> blockCls = cls("net.minecraft.block.Block");
                Class<?> stateCls = cls("net.minecraft.block.state.IBlockState");
                Class<?> posCls = cls("net.minecraft.util.math.BlockPos");
                Constructor<?> immPosCtor = posCls.getConstructor(int.class, int.class, int.class);
                Method getBlock = blockCls.getMethod("func_149684_b", String.class);
                Method defState = blockCls.getMethod("func_176223_P");
                Method fromMeta = blockCls.getMethod("func_176203_a", int.class);
                Method getState = world.getClass().getMethod("func_180495_p", posCls);
                Method setState = world.getClass().getMethod("func_180501_a", posCls, stateCls, int.class);
                Method getTe = world.getClass().getMethod("func_175625_s", posCls);
                Method setTe = world.getClass().getMethod("func_175690_a", posCls, cls("net.minecraft.tileentity.TileEntity"));
                Method notifyUpdate = world.getClass().getMethod("func_184138_a", posCls, stateCls, stateCls, int.class);

                int blocksPlaced = 0;
                int tesApplied = 0;
                double bMinX = x0 - 1, bMinY = y0 - 1, bMinZ = z0 - 1;
                double bMaxX = x0 + intW, bMaxY = y0 + intH, bMaxZ = z0 + intL;
                String kind = "empty";
                int ltGrid = 0;
                int ltTiles = 0;
                List<int[]> ltTeCoords = null;
                Set<String> missingBlocks = new LinkedHashSet<String>();
                List<Object[]> syncChecks = new ArrayList<Object[]>();
                syncChecks.add(new Object[] {new int[] {x0 - 1, y0 - 1, z0 - 1}, "minecraft:concrete"});
                syncChecks.add(new Object[] {new int[] {x0 - 1, y0, z0 - 1}, "minecraft:concrete"});
                if (oldStage != null && (oldStage[3] > newStageBox[3] || oldStage[5] > newStageBox[5] || oldStage[4] > newStageBox[4])) {
                    syncChecks.add(new Object[] {new int[] {oldStage[3], oldStage[4], oldStage[5]}, "minecraft:air"});
                }

                if (ltBounds != null) {
                    LittleTilesCompat.Placed pl = LittleTilesCompat.place(world, sp, objOffX, objOffY, objOffZ, ltBounds);
                    bMinX = pl.minX; bMinY = pl.minY; bMinZ = pl.minZ;
                    bMaxX = pl.maxX; bMaxY = pl.maxY; bMaxZ = pl.maxZ;
                    tesApplied = pl.teCount;
                    ltGrid = pl.grid;
                    ltTiles = pl.tileCount;
                    ltTeCoords = pl.teCoords;
                    kind = "littletiles";
                } else if (struct != null && tight != null) {
                    int shiftX = objOffX - tight[0];
                    int shiftY = objOffY - tight[1];
                    int shiftZ = objOffZ - tight[2];
                    Object[] palBlocks = new Object[struct.palette.length];
                    for (int i = 0; i < struct.palette.length; i++) {
                        String pid = struct.palette[i];
                        if (!isAirId(pid)) {
                            Object blk = getBlock.invoke(null, pid);
                            palBlocks[i] = blk;
                            if (blk == null) {
                                missingBlocks.add(pid);
                            }
                        }
                    }
                    for (int z = 0; z < struct.l; z++) {
                        for (int y = 0; y < struct.h; y++) {
                            for (int x = 0; x < struct.w; x++) {
                                int off = x + struct.w * (y + struct.h * z);
                                int pi = struct.blocks[off];
                                if (pi < 0 || pi >= palBlocks.length || palBlocks[pi] == null) {
                                    continue;
                                }
                                int meta = struct.metadata[off];
                                Object st;
                                try {
                                    st = meta != 0 ? fromMeta.invoke(palBlocks[pi], Integer.valueOf(meta)) : defState.invoke(palBlocks[pi]);
                                } catch (Throwable ignored) {
                                    st = defState.invoke(palBlocks[pi]);
                                }
                                Object immPos = immPosCtor.newInstance(
                                    Integer.valueOf(shiftX + x),
                                    Integer.valueOf(shiftY + y),
                                    Integer.valueOf(shiftZ + z));
                                setState.invoke(world, immPos, st, Integer.valueOf(2));
                                if (blocksPlaced == 0) {
                                    syncChecks.add(new Object[] {
                                        new int[] {shiftX + x, shiftY + y, shiftZ + z},
                                        struct.palette[pi]
                                    });
                                }
                                blocksPlaced++;
                            }
                        }
                    }
                    tesApplied = applyTileEntities(world, struct.tileEntities, shiftX, shiftY, shiftZ,
                        getState, getTe, setTe, notifyUpdate);
                    bMinX = objOffX; bMinY = objOffY; bMinZ = objOffZ;
                    bMaxX = objOffX + tight[3]; bMaxY = objOffY + tight[4]; bMaxZ = objOffZ + tight[5];
                    kind = "blocks";
                }

                lastStageBox = newStageBox;
                lastWorldFolder = Mc.activeWorldFolderSafe();
                lastInterior = new int[] {x0, y0, z0, intW, intH, intL};
                lastObjectBounds = new double[] {bMinX, bMinY, bMinZ, bMaxX, bMaxY, bMaxZ};
                lastLtTeCoords = ltTeCoords;
                lastSentinelFloor = new int[] {x0 - 1, y0 - 1, z0 - 1};
                lastSentinelWall = new int[] {x0 - 1, y0, z0 - 1};
                lastSyncChecks = syncChecks;

                JsonObject info = SocketServer.ok();
                info.addProperty("kind", kind);
                info.addProperty("blocksPlaced", blocksPlaced);
                info.addProperty("tileEntitiesApplied", tesApplied);
                if (ltTiles > 0) {
                    info.addProperty("ltGrid", ltGrid);
                    info.addProperty("ltTiles", ltTiles);
                }
                if (!missingBlocks.isEmpty()) {
                    JsonArray mb = new JsonArray();
                    for (String id : missingBlocks) mb.add(id);
                    info.add("missingBlocks", mb);
                }
                JsonArray interiorArr = new JsonArray();
                for (int v : lastInterior) interiorArr.add(Integer.valueOf(v));
                info.add("stage", interiorArr);
                JsonArray objArr = new JsonArray();
                for (double v : lastObjectBounds) objArr.add(Double.valueOf(v));
                info.add("bounds", objArr);
                return info;
            }
        }, 60_000L);
    }

    private static JsonObject captureFourViews(JsonObject req, double[] objBounds, String kind) throws Exception {
        if (Telemetry.isMinimized()) {
            throw new IllegalStateException("Minecraft window is minimized — restore it before capturing studio screenshots");
        }
        int tileSize = SocketServer.hasVal(req, "tileSize")
            ? Math.max(64, Math.min(2048, (int) SocketServer.rn(req, "tileSize")))
            : DEFAULT_TILE_SIZE;
        boolean labels = !SocketServer.hasVal(req, "labels") || SocketServer.rb(req, "labels");
        float orthoFov = SocketServer.hasVal(req, "fov") ? (float) SocketServer.rn(req, "fov") : DEFAULT_ORTHO_FOV;
        float isoFov = SocketServer.hasVal(req, "isoFov") ? (float) SocketServer.rn(req, "isoFov") : DEFAULT_ISO_FOV;
        double defaultMargin = "empty".equals(kind) ? DEFAULT_MARGIN : (
            (objBounds[3] - objBounds[0] <= 1.5 && objBounds[4] - objBounds[1] <= 1.5 && objBounds[5] - objBounds[2] <= 1.5)
                ? 1.35 : DEFAULT_MARGIN
        );
        double margin = SocketServer.hasVal(req, "margin") ? SocketServer.rn(req, "margin") : defaultMargin;

        String[] viewNames = new String[] {"FRONT", "SIDE", "TOP", "ISO"};
        double[][] cams = new double[4][];
        double actualMaxDist = 0.0;
        for (int i = 0; i < 4; i++) {
            float targetFov = "ISO".equals(viewNames[i]) ? isoFov : orthoFov;
            cams[i] = computeViewCamera(viewNames[i], objBounds, margin, targetFov);
            if (cams[i][6] > actualMaxDist) {
                actualMaxDist = cams[i][6];
            }
        }
        double maxDim = Math.max(objBounds[3] - objBounds[0],
            Math.max(objBounds[4] - objBounds[1], objBounds[5] - objBounds[2]));
        int minRenderDist = Math.max(4, (int) Math.ceil((actualMaxDist + maxDim * 0.5) / 16.0) + 2);

        Object server = Mc.integratedServerSafe();
        BufferedImage[] images = new BufferedImage[4];
        JsonObject cameras = new JsonObject();

        boolean ownSavedState = (setupSavedState == null);
        SavedClientState saved = ownSavedState ? enterCaptureMode(minRenderDist) : null;
        if (!ownSavedState) {
            LookHold.unlock();
            try {
                Actions.close();
            } catch (Throwable ignored) {
            }
            Mc.sync(new Callable<Void>() {
                @Override
                public Void call() throws Exception {
                    Object gs = ObfuscationReflectionHelper.getPrivateValue(
                        (Class) cls("net.minecraft.client.Minecraft"), Mc.minecraft(), "field_71474_y");
                    Class<?> gsCls = cls("net.minecraft.client.settings.GameSettings");
                    int cur = ((Number) ObfuscationReflectionHelper.getPrivateValue((Class) gsCls, gs, "field_151451_c")).intValue();
                    if (cur < minRenderDist) {
                        ObfuscationReflectionHelper.setPrivateValue((Class) gsCls, gs, Integer.valueOf(minRenderDist), "field_151451_c");
                    }
                    StudioHooks.active = true;
                    StudioHooks.hideOverlays = true;
                    StudioHooks.disableFog = true;
                    return null;
                }
            });
        }
        JsonObject waitWarnings = new JsonObject();
        int[] checkBox = lastDirtyUnionBox != null ? lastDirtyUnionBox : lastStageBox;
        try {
            // Initial server teleport to ISO so PlayerChunkMap tracks the stage while syncing.
            teleportServerAndClient(server, cams[3][0], cams[3][1], cams[3][2], (float) cams[3][3], (float) cams[3][4], true);
            waitForClientSyncAndMarkDirty(checkBox, lastSentinelFloor, lastSentinelWall, 5000L);

            for (int i = 0; i < 4; i++) {
                String vn = viewNames[i];
                double[] cam = cams[i];
                StudioHooks.overrideFov = (float) cam[5];
                // Teleport server+client per view so SURVIVAL NetHandlerPlayServer never rubber-bands back to ISO.
                teleportServerAndClient(server, cam[0], cam[1], cam[2], (float) cam[3], (float) cam[4], true);
                waitFrames(2, 1000L);
                // Only wait for subchunks of the active stage (lastStageBox), not culled cleared chunks
                // from a larger prior stage behind the camera (e.g. z>=16 when rendering a 1x1x1 cube).
                String warn = waitRenderIdle(i == 0 ? 15000L : 8000L, lastStageBox, lastLtTeCoords);
                if (warn != null) {
                    waitWarnings.addProperty(vn, warn);
                }
                snapClientCameraOnly(cam[0], cam[1], cam[2], (float) cam[3], (float) cam[4], true);
                waitFrames(2, 1000L);
                BufferedImage img = Telemetry.captureRawImage(2500L);
                if (img == null) {
                    throw new IllegalStateException("failed to capture framebuffer for view " + vn);
                }
                images[i] = img;
                JsonObject c = new JsonObject();
                c.addProperty("x", Math.round(cam[0] * 100.0) / 100.0);
                c.addProperty("y", Math.round(cam[1] * 100.0) / 100.0);
                c.addProperty("z", Math.round(cam[2] * 100.0) / 100.0);
                c.addProperty("yaw", Math.round(cam[3] * 100.0) / 100.0);
                c.addProperty("pitch", Math.round(cam[4] * 100.0) / 100.0);
                c.addProperty("fov", Math.round(cam[5] * 100.0) / 100.0);
                c.addProperty("dist", Math.round(cam[6] * 100.0) / 100.0);
                cameras.add(vn, c);
            }
        } finally {
            StudioHooks.overrideFov = -1.0f;
            if (ownSavedState) {
                exitCaptureMode(saved);
            }
        }

        // Park player hovering at ISO above floor level with noClip explicitly disabled.
        double parkCamY = lastInterior != null ? Math.max(cams[3][1], lastInterior[1] + 1.75) : cams[3][1];
        teleportServerAndClient(server, cams[3][0], parkCamY, cams[3][2], (float) cams[3][3], (float) cams[3][4], false);

        BufferedImage stitched = stitch2x2(images, viewNames, tileSize, labels);
        File dst = resolveOutputFile(req);
        String outPath = writePngAtomic(stitched, dst);

        JsonObject res = SocketServer.ok();
        res.addProperty("path", outPath);
        res.addProperty("width", stitched.getWidth());
        res.addProperty("height", stitched.getHeight());
        res.addProperty("tileSize", tileSize);
        res.add("cameras", cameras);
        if (waitWarnings.size() > 0) {
            res.add("waitWarnings", waitWarnings);
        }
        return res;
    }

    private static void ensureUnpaused() {
        try {
            Actions.nopause();
            Actions.close();
        } catch (Throwable ignored) {
        }
    }

    private static JsonObject doSetup(JsonObject req) throws Exception {
        requireWorldAndGuard(req);
        ensureUnpaused();
        JsonObject info = buildAndOptionallyPlace(req);
        double[] bounds = lastObjectBounds;
        double[] iso = computeViewCamera("ISO", bounds, DEFAULT_MARGIN, DEFAULT_ISO_FOV);
        double maxDim = Math.max(bounds[3] - bounds[0],
            Math.max(bounds[4] - bounds[1], bounds[5] - bounds[2]));
        int minRenderDist = Math.max(4, (int) Math.ceil((iso[6] + maxDim * 0.5) / 16.0) + 2);
        if (setupSavedState == null) {
            setupSavedState = enterCaptureMode(minRenderDist);
        }
        double parkCamY = lastInterior != null ? Math.max(iso[1], lastInterior[1] + 1.75) : iso[1];
        teleportServerAndClient(Mc.integratedServerSafe(), iso[0], parkCamY, iso[2], (float) iso[3], (float) iso[4], false);
        waitForClientSyncAndMarkDirty(lastStageBox, lastSentinelFloor, lastSentinelWall, 5000L);
        info.addProperty("action", "setup");
        return info;
    }

    private static JsonObject doShot(JsonObject req) throws Exception {
        if (!Mc.isInWorldSafe()) {
            throw new IllegalStateException("not in a world");
        }
        if (lastObjectBounds == null) {
            throw new IllegalStateException("no studio active — run studio setup or studio render first");
        }
        ensureUnpaused();
        JsonObject cap = captureFourViews(req, lastObjectBounds, "existing");
        cap.addProperty("action", "shot");
        return cap;
    }

    private static JsonObject doRender(JsonObject req) throws Exception {
        requireWorldAndGuard(req);
        if (Telemetry.isMinimized()) {
            throw new IllegalStateException("Minecraft window is minimized — restore it before capturing studio screenshots");
        }
        ensureUnpaused();
        JsonObject info = buildAndOptionallyPlace(req);
        String kind = info.has("kind") ? info.get("kind").getAsString() : "empty";
        JsonObject cap = captureFourViews(req, lastObjectBounds, kind);
        info.addProperty("action", "render");
        for (Map.Entry<String, JsonElement> ev : cap.entrySet()) {
            if (!"ok".equals(ev.getKey())) {
                info.add(ev.getKey(), ev.getValue());
            }
        }
        return info;
    }

    private static JsonObject doClear(JsonObject req) throws Exception {
        requireWorldAndGuard(req);
        ensureUnpaused();
        if (setupSavedState != null) {
            SavedClientState s = setupSavedState;
            setupSavedState = null;
            exitCaptureMode(s);
        }
        final int[] box = lastStageBox;
        if (box == null) {
            JsonObject o = SocketServer.ok();
            o.addProperty("action", "clear");
            o.addProperty("cleared", false);
            return o;
        }
        final Object server = Mc.integratedServerSafe();
        if (server == null) {
            throw new IllegalStateException("integrated server not available");
        }
        Mc.syncServer(server, new Callable<Void>() {
            @Override
            public Void call() throws Exception {
                Object world = Mc.worldServerForPlayer(server);
                Class<?> blockCls = cls("net.minecraft.block.Block");
                Class<?> stateCls = cls("net.minecraft.block.state.IBlockState");
                Class<?> posCls = cls("net.minecraft.util.math.BlockPos");
                Class<?> mposCls = cls("net.minecraft.util.math.BlockPos$MutableBlockPos");
                Object airState = blockCls.getMethod("func_176223_P").invoke(
                    blockCls.getMethod("func_149684_b", String.class).invoke(null, "minecraft:air"));
                Method setState = world.getClass().getMethod("func_180501_a", posCls, stateCls, int.class);
                Method removeTe = world.getClass().getMethod("func_175713_t", posCls);
                Object mpos = mposCls.getConstructor(int.class, int.class, int.class).newInstance(0, 0, 0);
                Method setPos = mposCls.getMethod("func_181079_c", int.class, int.class, int.class);
                clearBox(world, mpos, setPos, setState, removeTe, airState, box);
                LittleTilesCompat.destroyServerAnimationsInBox(world, box);
                return null;
            }
        }, 30_000L);
        Mc.sync(new Callable<Void>() {
            @Override
            public Void call() {
                LittleTilesCompat.destroyClientAnimationsInBox(box);
                try {
                    LittleTilesCompat.clearClientParticles(fMcWorld.get(Mc.minecraft()));
                } catch (Throwable ignored) {
                }
                return null;
            }
        }, 3000L);
        lastStageBox = null;
        lastInterior = null;
        lastObjectBounds = null;
        lastLtTeCoords = null;
        lastSentinelFloor = null;
        lastSentinelWall = null;
        lastDirtyUnionBox = null;
        lastSyncChecks = null;
        JsonObject o = SocketServer.ok();
        o.addProperty("action", "clear");
        o.addProperty("cleared", true);
        return o;
    }
}
