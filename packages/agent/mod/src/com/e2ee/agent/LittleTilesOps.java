package com.e2ee.agent;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.io.BufferedWriter;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStreamWriter;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import net.minecraftforge.fml.common.ObfuscationReflectionHelper;

/**
 * Pure-reflection LittleTiles socket operations:
 *   - `ltdump`: dumps all `LittleAction.isBlockValid` blocks, all quad/CTM layers,
 *     and `IBlockColor` tints directly on the client thread to `.cache/lt/client_block_faces.json`
 *     with zero `crafttweaker.log` spam.
 *   - `ltverify`: headlessly validates a LittleTiles SNBT string (density, overlaps,
 *     `isBlockValid`, survival caps, exact `<littletiles:container>` bag-dissolve yields,
 *     and canonical SNBT) without temp `_*.zs` scripts or `/ct reload`.
 */
final class LittleTilesOps {
    private static final String[] FACE_NAMES = {"down", "up", "north", "south", "east", "west"};

    private LittleTilesOps() {
    }

    private static String rgbHex6(int rgb) {
        int c = rgb & 0xFFFFFF;
        return String.format("#%06x", Integer.valueOf(c));
    }

    private static boolean shouldSkipBlock(String fullId) {
        return fullId.startsWith("avaritiafurnace:")
            || fullId.startsWith("bithop:screwhop")
            || "ic2:dynamite".equals(fullId)
            || fullId.startsWith("ic2:te");
    }

    private static int readConfigInt(Object cfgGeneral, String name, int fallback) {
        if (cfgGeneral == null) {
            return fallback;
        }
        try {
            return cfgGeneral.getClass().getField(name).getInt(cfgGeneral);
        } catch (Throwable ignored) {
            return fallback;
        }
    }

    private static double readConfigDouble(Object cfgGeneral, String name, double fallback) {
        if (cfgGeneral == null) {
            return fallback;
        }
        try {
            return cfgGeneral.getClass().getField(name).getDouble(cfgGeneral);
        } catch (Throwable ignored) {
            return fallback;
        }
    }

    private static Object getLtConfigGeneral() {
        try {
            Class<?> ltCls = Class.forName("com.creativemd.littletiles.LittleTiles");
            Object cfg = ltCls.getField("CONFIG").get(null);
            if (cfg == null) {
                return null;
            }
            return cfg.getClass().getField("general").get(cfg);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static Object getLtConfigSurvival() {
        try {
            Class<?> ltCls = Class.forName("com.creativemd.littletiles.LittleTiles");
            Object cfg = ltCls.getField("CONFIG").get(null);
            if (cfg == null) {
                return null;
            }
            Object build = cfg.getClass().getField("build").get(cfg);
            if (build == null) {
                return null;
            }
            return build.getClass().getField("survival").get(build);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static File resolveOutputFile(String customPath, String defaultRel) {
        File gameDir = Mc.gameDirSafe();
        if (customPath != null && !customPath.trim().isEmpty()) {
            File f = new File(customPath.trim());
            return f.isAbsolute() ? f : new File(gameDir, customPath.trim());
        }
        return new File(gameDir, defaultRel);
    }

    static JsonObject dump(final JsonObject req) throws Exception {
        if (!LittleTilesCompat.isLoaded()) {
            return SocketServer.err("LittleTiles mod is not loaded");
        }
        final String rawMod = SocketServer.rs(req, "mod").trim().toLowerCase();
        final String filterMod = rawMod.isEmpty() ? "all" : rawMod;
        final String customOut = SocketServer.rs(req, "out");
        final File outFile = resolveOutputFile(customOut, ".cache/lt/client_block_faces.json");

        return Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object mc = Mc.minecraft();
                Class<?> mcCls = mc.getClass();
                Object dispatcher = mcCls.getMethod("func_175602_ab").invoke(mc); // getBlockRendererDispatcher
                Object shapes = dispatcher.getClass().getMethod("func_175023_a").invoke(dispatcher); // getBlockModelShapes
                Object blockColors = mcCls.getMethod("func_184125_al").invoke(mc); // getBlockColors

                Class<?> stateCls = Class.forName("net.minecraft.block.state.IBlockState");
                Class<?> blockPropsCls = Class.forName("net.minecraft.block.state.IBlockProperties");
                Class<?> blockCls = Class.forName("net.minecraft.block.Block");
                Class<?> itemCls = Class.forName("net.minecraft.item.Item");
                Class<?> stackCls = Class.forName("net.minecraft.item.ItemStack");
                Class<?> tabsCls = Class.forName("net.minecraft.creativetab.CreativeTabs");
                Class<?> nnListCls = Class.forName("net.minecraft.util.NonNullList");
                Class<?> facingCls = Class.forName("net.minecraft.util.EnumFacing");
                Class<?> posCls = Class.forName("net.minecraft.util.math.BlockPos");
                Class<?> blockAccessCls = Class.forName("net.minecraft.world.IBlockAccess");
                Class<?> bakedModelCls = Class.forName("net.minecraft.client.renderer.block.model.IBakedModel");
                Class<?> bakedQuadCls = Class.forName("net.minecraft.client.renderer.block.model.BakedQuad");
                Class<?> spriteCls = Class.forName("net.minecraft.client.renderer.texture.TextureAtlasSprite");
                Class<?> actionCls = Class.forName("com.creativemd.littletiles.common.action.LittleAction");

                Method mGetModel = shapes.getClass().getMethod("func_178125_b", stateCls); // getModelForState
                Method mGetQuads = bakedModelCls.getMethod("func_188616_a", stateCls, facingCls, long.class);
                Method mGetParticle = bakedModelCls.getMethod("func_177554_e");
                Method mQuadSprite = bakedQuadCls.getMethod("func_187508_a");
                Method mQuadHasTint = bakedQuadCls.getMethod("func_178212_b");
                Method mQuadTintIdx = bakedQuadCls.getMethod("func_178211_c");
                Method mSpriteName = spriteCls.getMethod("func_94215_i");
                Method mColorMult = blockColors.getClass().getMethod("func_186724_a", stateCls, blockAccessCls, posCls, int.class);
                Method mIsBlockValid = actionCls.getMethod("isBlockValid", stateCls);

                Method mItemFromBlock = itemCls.getMethod("func_150898_a", blockCls);
                Method mHasSubtypes = itemCls.getMethod("func_77614_k");
                Method mGetTab = itemCls.getMethod("func_77640_w");
                Method mGetSubItems = itemCls.getMethod("func_150895_a", tabsCls, nnListCls);
                Method mListCreate = nnListCls.getMethod("func_191196_a");
                Method mGetMeta = stackCls.getMethod("func_77960_j");

                Method mStateFromMeta = blockCls.getMethod("func_176203_a", int.class);
                Method mGetRegName = blockCls.getMethod("getRegistryName");
                Method mIsFullCube = blockPropsCls.getMethod("func_185917_h");
                Method mIsOpaqueCube = blockPropsCls.getMethod("func_185914_p");
                Method mGetLightVal = blockPropsCls.getMethod("func_185906_d");

                Object registry = ObfuscationReflectionHelper.getPrivateValue((Class) blockCls, null, "field_149771_c");
                Iterable<?> blocks = (Iterable<?>) registry;

                Object[] facings = new Object[6];
                for (int i = 0; i < 6; i++) {
                    facings[i] = facingCls.getField(FACE_NAMES[i].toUpperCase()).get(null);
                }

                JsonArray outBlocks = new JsonArray();
                int dumped = 0;
                int skipped = 0;

                Iterator<?> it = blocks.iterator();
                while (it.hasNext()) {
                    Object block = it.next();
                    if (block == null) {
                        continue;
                    }
                    Object rn;
                    try {
                        rn = mGetRegName.invoke(block);
                    } catch (Throwable ignored) {
                        continue;
                    }
                    if (rn == null) {
                        continue;
                    }
                    String modid;
                    String fullId;
                    try {
                        modid = String.valueOf(rn.getClass().getMethod("func_110624_b").invoke(rn));
                        fullId = rn.toString();
                    } catch (Throwable ignored) {
                        continue;
                    }
                    if (!"all".equals(filterMod) && !filterMod.equalsIgnoreCase(modid)) {
                        continue;
                    }
                    if (shouldSkipBlock(fullId)) {
                        skipped++;
                        continue;
                    }

                    List<Integer> metas = new ArrayList<Integer>();
                    try {
                        Object item = mItemFromBlock.invoke(null, block);
                        if (item != null && Boolean.TRUE.equals(mHasSubtypes.invoke(item))) {
                            Object tab = mGetTab.invoke(item);
                            if (tab != null) {
                                Object list = mListCreate.invoke(null);
                                mGetSubItems.invoke(item, tab, list);
                                Set<Integer> seen = new LinkedHashSet<Integer>();
                                List<?> items = (List<?>) list;
                                for (int i = 0; i < items.size(); i++) {
                                    Object st = items.get(i);
                                    if (st == null) {
                                        continue;
                                    }
                                    int m = ((Number) mGetMeta.invoke(st)).intValue();
                                    if (m >= 0 && m <= 15) {
                                        seen.add(Integer.valueOf(m));
                                    }
                                }
                                metas.addAll(seen);
                            }
                        }
                    } catch (Throwable ignored) {
                    }
                    if (metas.isEmpty()) {
                        metas.add(Integer.valueOf(0));
                    }

                    for (int mi = 0; mi < metas.size(); mi++) {
                        int meta = metas.get(mi).intValue();
                        Object state;
                        try {
                            state = mStateFromMeta.invoke(block, Integer.valueOf(meta));
                        } catch (Throwable ignored) {
                            skipped++;
                            continue;
                        }
                        if (state == null) {
                            skipped++;
                            continue;
                        }
                        boolean valid;
                        try {
                            valid = Boolean.TRUE.equals(mIsBlockValid.invoke(null, state));
                        } catch (Throwable ignored) {
                            skipped++;
                            continue;
                        }
                        if (!valid) {
                            skipped++;
                            continue;
                        }
                        Object model;
                        try {
                            model = mGetModel.invoke(shapes, state);
                        } catch (Throwable ignored) {
                            skipped++;
                            continue;
                        }
                        if (model == null) {
                            skipped++;
                            continue;
                        }

                        boolean fullCube = false;
                        boolean opaqueCube = false;
                        int lightVal = 0;
                        try {
                            fullCube = Boolean.TRUE.equals(mIsFullCube.invoke(state));
                            opaqueCube = Boolean.TRUE.equals(mIsOpaqueCube.invoke(state));
                            lightVal = ((Number) mGetLightVal.invoke(state)).intValue();
                        } catch (Throwable ignored) {
                        }
                        String particleIcon = "";
                        try {
                            Object pSprite = mGetParticle.invoke(model);
                            if (pSprite != null) {
                                Object pn = mSpriteName.invoke(pSprite);
                                if (pn != null) {
                                    particleIcon = pn.toString();
                                }
                            }
                        } catch (Throwable ignored) {
                        }

                        String blockId = meta == 0 ? fullId : (fullId + ":" + meta);
                        JsonObject entry = new JsonObject();
                        entry.addProperty("id", blockId);
                        entry.addProperty("mod", modid);
                        entry.addProperty("light", Integer.valueOf(lightVal));
                        entry.addProperty("layer", opaqueCube ? "SOLID" : "CUTOUT_OR_TRANS");
                        entry.addProperty("fullCube", Boolean.valueOf(fullCube));
                        entry.addProperty("opaque", Boolean.valueOf(opaqueCube));
                        entry.addProperty("particle", particleIcon);

                        JsonObject facesObj = new JsonObject();
                        for (int fi = 0; fi < 6; fi++) {
                            Object face = facings[fi];
                            boolean nullFace = false;
                            List<?> quads = null;
                            try {
                                quads = (List<?>) mGetQuads.invoke(model, state, face, Long.valueOf(0L));
                                if (quads == null || quads.isEmpty()) {
                                    quads = (List<?>) mGetQuads.invoke(model, state, null, Long.valueOf(0L));
                                    if (quads != null && !quads.isEmpty()) {
                                        nullFace = true;
                                    }
                                }
                            } catch (Throwable ignored) {
                            }

                            int quadCount = quads == null ? 0 : quads.size();
                            JsonArray layersArr = new JsonArray();
                            Set<String> seenLayers = new HashSet<String>();
                            String primarySprite = "";
                            int primaryTintIdx = -1;
                            String primaryTintHex = "";

                            if (quads != null) {
                                for (int qi = 0; qi < quads.size(); qi++) {
                                    Object q = quads.get(qi);
                                    if (q == null) {
                                        continue;
                                    }
                                    String spName = "";
                                    int tIdx = -1;
                                    String tHex = "";
                                    try {
                                        Object sp = mQuadSprite.invoke(q);
                                        if (sp != null) {
                                            Object sn = mSpriteName.invoke(sp);
                                            if (sn != null) {
                                                spName = sn.toString();
                                            }
                                        }
                                        if (Boolean.TRUE.equals(mQuadHasTint.invoke(q))) {
                                            tIdx = ((Number) mQuadTintIdx.invoke(q)).intValue();
                                            int col = ((Number) mColorMult.invoke(blockColors, state, null, null, Integer.valueOf(tIdx))).intValue();
                                            if (col != -1) {
                                                tHex = rgbHex6(col);
                                            }
                                        }
                                    } catch (Throwable ignored) {
                                    }
                                    if (spName.isEmpty()) {
                                        continue;
                                    }
                                    String dedupKey = spName + "|" + tIdx + "|" + tHex;
                                    if (seenLayers.add(dedupKey)) {
                                        JsonObject lObj = new JsonObject();
                                        lObj.addProperty("sprite", spName);
                                        lObj.addProperty("tintIndex", Integer.valueOf(tIdx));
                                        lObj.addProperty("tint", tHex);
                                        layersArr.add(lObj);
                                        if (primarySprite.isEmpty()) {
                                            primarySprite = spName;
                                            primaryTintIdx = tIdx;
                                            primaryTintHex = tHex;
                                        }
                                    }
                                }
                            }

                            JsonObject fObj = new JsonObject();
                            fObj.addProperty("sprite", primarySprite);
                            fObj.addProperty("quads", Integer.valueOf(quadCount));
                            fObj.addProperty("tintIndex", Integer.valueOf(primaryTintIdx));
                            fObj.addProperty("tint", primaryTintHex);
                            if (nullFace) {
                                fObj.addProperty("nullFace", Boolean.TRUE);
                            }
                            if (layersArr.size() > 0) {
                                fObj.add("layers", layersArr);
                            }
                            facesObj.add(FACE_NAMES[fi], fObj);
                        }
                        entry.add("faces", facesObj);
                        outBlocks.add(entry);
                        dumped++;
                    }
                }

                File parent = outFile.getParentFile();
                if (parent != null && !parent.exists()) {
                    parent.mkdirs();
                }
                JsonObject root = new JsonObject();
                root.add("blocks", outBlocks);
                File tmp = new File(outFile.getAbsolutePath() + ".tmp");
                BufferedWriter bw = new BufferedWriter(new OutputStreamWriter(new FileOutputStream(tmp), StandardCharsets.UTF_8));
                try {
                    bw.write(SocketServer.GSON.toJson(root));
                } finally {
                    bw.close();
                }
                if (outFile.exists()) {
                    outFile.delete();
                }
                if (!tmp.renameTo(outFile)) {
                    throw new IllegalStateException("Failed to move temp dump to " + outFile.getAbsolutePath());
                }

                JsonObject res = SocketServer.ok();
                res.addProperty("path", outFile.getAbsolutePath().replace('\\', '/'));
                res.addProperty("dumped", Integer.valueOf(dumped));
                res.addProperty("skipped", Integer.valueOf(skipped));
                res.addProperty("mod", filterMod);
                return res;
            }
        }, 120_000L);
    }

    private static final class VerifyStats {
        int overlaps;
        int slopes;
        boolean hasTranslucent;
        int minTransparency = 255;
        int maxGrid = 1;
        final List<String> invalidBlocks = new ArrayList<String>();
        final Map<String, Integer> blockCounts = new HashMap<String, Integer>();
        final List<Object> allBoxes = new ArrayList<Object>();
        final List<Integer> allGrids = new ArrayList<Integer>();
    }

    private static void inspectPreviewsRecursive(
        Object previews,
        Class<?> previewsCls,
        Class<?> previewCls,
        Class<?> boxCls,
        Class<?> transformableCls,
        Class<?> actionCls,
        Class<?> stateCls,
        Method mSize,
        Method mGet,
        Method mGetContext,
        Method mChildrenCount,
        Method mGetChild,
        Method mHasColor,
        Method mGetColor,
        Method mGetBlock,
        Method mGetMeta,
        Method mStateFromMeta,
        Method mIsBlockValid,
        Method mIntersects,
        VerifyStats stats
    ) throws Exception {
        int n = ((Number) mSize.invoke(previews)).intValue();
        Object ctx = mGetContext.invoke(previews);
        int g = ctx.getClass().getField("size").getInt(ctx);
        if (g <= 0) {
            g = 16;
        }
        Field fBox = previewCls.getField("box");
        Field fMinX = boxCls.getField("minX");
        Field fMinY = boxCls.getField("minY");
        Field fMinZ = boxCls.getField("minZ");
        Field fMaxX = boxCls.getField("maxX");
        Field fMaxY = boxCls.getField("maxY");
        Field fMaxZ = boxCls.getField("maxZ");

        Object[] boxes = new Object[n];
        for (int i = 0; i < n; i++) {
            Object p = mGet.invoke(previews, Integer.valueOf(i));
            Object b = fBox.get(p);
            boxes[i] = b;
            if (g > stats.maxGrid) {
                stats.maxGrid = g;
            }
            stats.allBoxes.add(b);
            stats.allGrids.add(Integer.valueOf(g));
            if (transformableCls.isInstance(b)) {
                stats.slopes++;
            }
            if (Boolean.TRUE.equals(mHasColor.invoke(p))) {
                int col = ((Number) mGetColor.invoke(p)).intValue();
                int alpha = (col >>> 24) & 0xFF;
                if (alpha < stats.minTransparency) {
                    stats.hasTranslucent = true;
                }
            }
            Object block = mGetBlock.invoke(p);
            int meta = ((Number) mGetMeta.invoke(p)).intValue();
            if (block == null) {
                stats.invalidBlocks.add("(null)");
            } else {
                boolean valid = false;
                String idStr = String.valueOf(block);
                try {
                    Object rn = block.getClass().getMethod("getRegistryName").invoke(block);
                    if (rn != null) {
                        idStr = meta == 0 ? rn.toString() : (rn.toString() + ":" + meta);
                    }
                    Object st = mStateFromMeta.invoke(block, Integer.valueOf(meta));
                    valid = st != null && Boolean.TRUE.equals(mIsBlockValid.invoke(null, st));
                } catch (Throwable ignored) {
                }
                if (!valid) {
                    stats.invalidBlocks.add(idStr);
                }
            }

            // Count every 1x1x1 block cell spanned by this box
            int bx0 = Math.floorDiv(fMinX.getInt(b), g);
            int by0 = Math.floorDiv(fMinY.getInt(b), g);
            int bz0 = Math.floorDiv(fMinZ.getInt(b), g);
            int bx1 = Math.floorDiv(fMaxX.getInt(b) - 1, g);
            int by1 = Math.floorDiv(fMaxY.getInt(b) - 1, g);
            int bz1 = Math.floorDiv(fMaxZ.getInt(b) - 1, g);
            for (int by = by0; by <= by1; by++) {
                for (int bz = bz0; bz <= bz1; bz++) {
                    for (int bx = bx0; bx <= bx1; bx++) {
                        String key = bx + "," + by + "," + bz;
                        Integer prev = stats.blockCounts.get(key);
                        stats.blockCounts.put(key, Integer.valueOf(prev == null ? 1 : prev.intValue() + 1));
                    }
                }
            }
        }

        int childCount = ((Number) mChildrenCount.invoke(previews)).intValue();
        for (int c = 0; c < childCount; c++) {
            inspectPreviewsRecursive(
                mGetChild.invoke(previews, Integer.valueOf(c)),
                previewsCls, previewCls, boxCls, transformableCls, actionCls, stateCls,
                mSize, mGet, mGetContext, mChildrenCount, mGetChild,
                mHasColor, mGetColor, mGetBlock, mGetMeta, mStateFromMeta, mIsBlockValid, mIntersects,
                stats
            );
        }
    }

    static JsonObject verify(final JsonObject req) throws Exception {
        if (!LittleTilesCompat.isLoaded()) {
            return SocketServer.err("LittleTiles mod is not loaded");
        }
        final String snbt = SocketServer.rs(req, "snbt");
        if (snbt.trim().isEmpty()) {
            return SocketServer.err("missing snbt");
        }
        final int maxBoxes = SocketServer.hasVal(req, "maxBoxes") ? (int) SocketServer.rn(req, "maxBoxes") : 0;

        return Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                LittleTilesCompat.Bounds bounds = LittleTilesCompat.parsePreviews(snbt);
                Object previews = bounds.previews;

                Class<?> previewsCls = Class.forName("com.creativemd.littletiles.common.tile.preview.LittlePreviews");
                Class<?> previewCls = Class.forName("com.creativemd.littletiles.common.tile.preview.LittlePreview");
                Class<?> boxCls = Class.forName("com.creativemd.littletiles.common.tile.math.box.LittleBox");
                Class<?> transformableCls = Class.forName("com.creativemd.littletiles.common.tile.math.box.LittleTransformableBox");
                Class<?> actionCls = Class.forName("com.creativemd.littletiles.common.action.LittleAction");
                Class<?> stateCls = Class.forName("net.minecraft.block.state.IBlockState");
                Class<?> blockCls = Class.forName("net.minecraft.block.Block");
                Class<?> gridCtxCls = Class.forName("com.creativemd.littletiles.common.util.grid.LittleGridContext");
                Class<?> ltIngCls = Class.forName("com.creativemd.littletiles.common.util.ingredient.LittleIngredient");
                Class<?> blockIngCls = Class.forName("com.creativemd.littletiles.common.util.ingredient.BlockIngredient");
                Class<?> blockEntryCls = Class.forName("com.creativemd.littletiles.common.util.ingredient.BlockIngredientEntry");
                Class<?> colorIngCls = Class.forName("com.creativemd.littletiles.common.util.ingredient.ColorIngredient");
                Class<?> bagCls = Class.forName("com.creativemd.littletiles.common.item.ItemLittleBag");
                Class<?> itemCls = Class.forName("net.minecraft.item.Item");
                Class<?> stackCls = Class.forName("net.minecraft.item.ItemStack");

                Object cfgGen = getLtConfigGeneral();
                Object cfgSurv = getLtConfigSurvival();
                int maxAllowedDensity = readConfigInt(cfgGen, "maxAllowedDensity", 2048);
                int maxPlaceBlocks = readConfigInt(cfgSurv, "maxPlaceBlocks", 512);
                int minTransparency = readConfigInt(cfgSurv, "minimumTransparency", 255);
                double dyeVolume = readConfigDouble(cfgGen, "dyeVolume", 2.0);
                Method mBoxCopy = boxCls.getMethod("copy");
                Method mBoxConvert = boxCls.getMethod("convertTo", int.class, int.class);
                Method mIntersects = boxCls.getMethod("intersectsWith", boxCls, boxCls);

                VerifyStats stats = new VerifyStats();
                stats.minTransparency = minTransparency;
                inspectPreviewsRecursive(
                    previews, previewsCls, previewCls, boxCls, transformableCls, actionCls, stateCls,
                    previewsCls.getMethod("size"),
                    previewsCls.getMethod("get", int.class),
                    previewsCls.getMethod("getContext"),
                    previewsCls.getMethod("childrenCount"),
                    previewsCls.getMethod("getChild", int.class),
                    previewCls.getMethod("hasColor"),
                    previewCls.getMethod("getColor"),
                    previewCls.getMethod("getBlock"),
                    previewCls.getMethod("getMeta"),
                    blockCls.getMethod("func_176203_a", int.class),
                    actionCls.getMethod("isBlockValid", stateCls),
                    mIntersects,
                    stats
                );

                int totalBoxCount = stats.allBoxes.size();
                Object[] normBoxes = new Object[totalBoxCount];
                for (int i = 0; i < totalBoxCount; i++) {
                    Object b = stats.allBoxes.get(i);
                    int bg = stats.allGrids.get(i).intValue();
                    if (bg != stats.maxGrid) {
                        Object copy = mBoxCopy.invoke(b);
                        mBoxConvert.invoke(copy, Integer.valueOf(bg), Integer.valueOf(stats.maxGrid));
                        normBoxes[i] = copy;
                    } else {
                        normBoxes[i] = b;
                    }
                }
                for (int i = 0; i < totalBoxCount; i++) {
                    for (int j = i + 1; j < totalBoxCount; j++) {
                        if (Boolean.TRUE.equals(mIntersects.invoke(null, normBoxes[i], normBoxes[j]))) {
                            stats.overlaps++;
                        }
                    }
                }

                int worst = 0;
                for (Integer v : stats.blockCounts.values()) {
                    if (v.intValue() > worst) {
                        worst = v.intValue();
                    }
                }
                double dyeToBlockPct = colorIngCls.getField("dyeToBlockPercentage").getFloat(null);
                double pureCMYKUnit = dyeToBlockPct * dyeVolume;

                Object defaultCtx = gridCtxCls.getMethod("get").invoke(null);
                double defaultPerBlock = gridCtxCls.getField("maxTilesPerBlock").getLong(defaultCtx);
                Object maxCtx = gridCtxCls.getMethod("getMax").invoke(null);
                double minBagVol = gridCtxCls.getField("pixelVolume").getDouble(maxCtx);

                int bagSlots = bagCls.getField("inventorySize").getInt(null);
                int bagMaxStack = bagCls.getField("maxStackSize").getInt(null);
                int dyeMax = bagCls.getField("colorUnitMaximum").getInt(null);

                double totalVol = ((Number) previewsCls.getMethod("getVolumeIncludingChildren").invoke(previews)).doubleValue();
                boolean hasStruct = Boolean.TRUE.equals(previewsCls.getMethod("hasStructure").invoke(previews));
                String name = "(unnamed)";
                if (hasStruct) {
                    Object rawName = previewsCls.getMethod("getStructureName").invoke(previews);
                    if (rawName != null) {
                        name = rawName.toString();
                    }
                }

                boolean densityOk = worst <= maxAllowedDensity;
                boolean budgetOk = maxBoxes <= 0 || bounds.tileCount <= maxBoxes;
                boolean blocksOk = stats.invalidBlocks.isEmpty();
                boolean disjointOk = stats.overlaps == 0;
                boolean volOk = totalVol <= (double) maxPlaceBlocks;
                boolean opaqueOk = !stats.hasTranslucent;
                boolean ok = densityOk && budgetOk && blocksOk && disjointOk && volOk && opaqueOk;

                JsonArray blocksArr = new JsonArray();
                JsonObject dyeObj = null;
                Object extracted = ltIngCls.getMethod("extract", previewsCls).invoke(null, previews);
                Object[] content = (Object[]) extracted.getClass().getMethod("getContent").invoke(extracted);
                if (content != null) {
                    Field fBlock = blockEntryCls.getField("block");
                    Field fMeta = blockEntryCls.getField("meta");
                    Field fValue = blockEntryCls.getField("value");
                    for (int i = 0; i < content.length; i++) {
                        Object ing = content[i];
                        if (ing == null) {
                            continue;
                        }
                        if (blockIngCls.isInstance(ing)) {
                            Iterator<?> bit = ((Iterable<?>) ing).iterator();
                            while (bit.hasNext()) {
                                Object entry = bit.next();
                                Object blk = fBlock.get(entry);
                                int meta = fMeta.getInt(entry);
                                double vol = fValue.getDouble(entry);
                                String id = "(missing block)";
                                if (blk != null) {
                                    Object rn = blk.getClass().getMethod("getRegistryName").invoke(blk);
                                    String base = rn != null ? rn.toString() : blk.toString();
                                    id = meta == 0 ? base : (base + ":" + meta);
                                }
                                JsonObject bo = new JsonObject();
                                bo.addProperty("id", id);
                                bo.addProperty("meta", Integer.valueOf(meta));
                                bo.addProperty("volume", Double.valueOf(vol));
                                bo.addProperty("px16", Double.valueOf(vol * defaultPerBlock));
                                if (vol > 0.0 && vol < 1.0) {
                                    bo.addProperty("piecesPerBlock", Double.valueOf(1.0 / vol));
                                    bo.addProperty("ceilPiecesPerBlock", Integer.valueOf((int) Math.ceil(1.0 / vol)));
                                } else {
                                    bo.add("piecesPerBlock", null);
                                    bo.add("ceilPiecesPerBlock", null);
                                }
                                if (vol < minBagVol) {
                                    bo.addProperty("belowBagMin", Boolean.TRUE);
                                }
                                if (vol > bagMaxStack) {
                                    bo.addProperty("overBagMaxStack", Boolean.TRUE);
                                }
                                blocksArr.add(bo);
                            }
                        } else if (colorIngCls.isInstance(ing)) {
                            boolean empty = Boolean.TRUE.equals(colorIngCls.getMethod("isEmpty").invoke(ing));
                            if (!empty) {
                                dyeObj = new JsonObject();
                                dyeObj.addProperty("black", Integer.valueOf(colorIngCls.getField("black").getInt(ing)));
                                dyeObj.addProperty("cyan", Integer.valueOf(colorIngCls.getField("cyan").getInt(ing)));
                                dyeObj.addProperty("magenta", Integer.valueOf(colorIngCls.getField("magenta").getInt(ing)));
                                dyeObj.addProperty("yellow", Integer.valueOf(colorIngCls.getField("yellow").getInt(ing)));
                                dyeObj.addProperty("pureCMYKUnit", Double.valueOf(pureCMYKUnit));
                            }
                        }
                    }
                }

                // Produce canonical SNBT via LittlePreview.savePreview
                String canonicalSnbt = "{}";
                try {
                    Object multiTilesItem = itemCls.getMethod("func_111206_d", String.class).invoke(null, "littletiles:multitiles");
                    Object stack = stackCls.getConstructor(itemCls).newInstance(multiTilesItem);
                    previewCls.getMethod("savePreview", previewsCls, stackCls).invoke(null, previews, stack);
                    Object tag = stackCls.getMethod("func_77978_p").invoke(stack); // getTagCompound
                    if (tag != null) {
                        canonicalSnbt = tag.toString();
                    }
                } catch (Throwable ignored) {
                }

                JsonArray invalidArr = new JsonArray();
                for (int i = 0; i < stats.invalidBlocks.size(); i++) {
                    invalidArr.add(stats.invalidBlocks.get(i));
                }

                JsonObject res = new JsonObject();
                res.addProperty("ok", Boolean.valueOf(ok));
                res.addProperty("name", name);
                res.addProperty("grid", Integer.valueOf(bounds.grid));
                res.addProperty("tiles", Integer.valueOf(bounds.tileCount));
                res.addProperty("slopes", Integer.valueOf(stats.slopes));
                res.addProperty("maxPerBlock", Integer.valueOf(worst));
                res.addProperty("maxAllowedDensity", Integer.valueOf(maxAllowedDensity));
                res.addProperty("totalVol", Double.valueOf(totalVol));
                res.addProperty("densityOk", Boolean.valueOf(densityOk));
                res.addProperty("budgetOk", Boolean.valueOf(budgetOk));
                res.addProperty("blocksOk", Boolean.valueOf(blocksOk));
                res.addProperty("disjointOk", Boolean.valueOf(disjointOk));
                res.addProperty("volOk", Boolean.valueOf(volOk));
                res.addProperty("opaqueOk", Boolean.valueOf(opaqueOk));
                res.addProperty("overlaps", Integer.valueOf(stats.overlaps));
                res.add("invalidBlocks", invalidArr);
                res.addProperty("bagSlots", Integer.valueOf(bagSlots));
                res.addProperty("bagMaxStack", Integer.valueOf(bagMaxStack));
                res.addProperty("dyeMax", Integer.valueOf(dyeMax));
                res.addProperty("pureCMYKUnit", Double.valueOf(pureCMYKUnit));
                res.add("blocks", blocksArr);
                if (dyeObj != null) {
                    res.add("dye", dyeObj);
                }
                res.addProperty("snbt", canonicalSnbt);
                return res;
            }
        }, 30_000L);
    }
}
