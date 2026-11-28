package com.e2ee.agent;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import java.io.File;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Callable;
import net.minecraftforge.fml.common.ObfuscationReflectionHelper;

/**
 * Server-authoritative NBT inspection (blocks/TileEntities, entities, ItemStacks),
 * inventory manipulation (give/take/inv with deltas), and fast in-place flat world reset.
 */
final class NbtOps {
    private NbtOps() {
    }

    private static Class<?> cls(String name) throws Exception {
        return Class.forName(name);
    }

    // ── NBTBase -> JsonElement ───────────────────────────────────────────────

    @SuppressWarnings({"unchecked", "rawtypes"})
    static JsonElement nbtToJson(Object nbtBase) throws Exception {
        if (nbtBase == null) {
            return JsonNull.INSTANCE;
        }
        byte id = ((Number) nbtBase.getClass().getMethod("func_74732_a").invoke(nbtBase)).byteValue();
        switch (id) {
            case 0: // END
                return JsonNull.INSTANCE;
            case 1: // BYTE
            case 2: // SHORT
            case 3: // INT
            case 4: // LONG
            case 5: // FLOAT
            case 6: { // DOUBLE
                Number num = readNumberTag(nbtBase, id);
                return num != null ? new JsonPrimitive(num) : JsonNull.INSTANCE;
            }
            case 7: { // BYTE_ARRAY
                byte[] arr = (byte[]) nbtBase.getClass().getMethod("func_150292_c").invoke(nbtBase);
                JsonArray ja = new JsonArray();
                for (int i = 0; i < arr.length; i++) {
                    ja.add(arr[i]);
                }
                return ja;
            }
            case 8: { // STRING
                String s = (String) nbtBase.getClass().getMethod("func_150285_a_").invoke(nbtBase);
                return new JsonPrimitive(s);
            }
            case 9: { // LIST
                List<Object> list = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.nbt.NBTTagList"), nbtBase, "field_74747_a");
                JsonArray ja = new JsonArray();
                if (list != null) {
                    for (int i = 0; i < list.size(); i++) {
                        ja.add(nbtToJson(list.get(i)));
                    }
                }
                return ja;
            }
            case 10: { // COMPOUND
                JsonObject obj = new JsonObject();
                Set<String> keys = (Set<String>) nbtBase.getClass().getMethod("func_150296_c").invoke(nbtBase);
                Method getTag = nbtBase.getClass().getMethod("func_74781_a", String.class);
                List<String> sorted = new ArrayList<String>(keys);
                Collections.sort(sorted);
                for (int i = 0; i < sorted.size(); i++) {
                    String k = sorted.get(i);
                    obj.add(k, nbtToJson(getTag.invoke(nbtBase, k)));
                }
                return obj;
            }
            case 11: { // INT_ARRAY
                int[] arr = (int[]) nbtBase.getClass().getMethod("func_150302_c").invoke(nbtBase);
                JsonArray ja = new JsonArray();
                for (int i = 0; i < arr.length; i++) {
                    ja.add(arr[i]);
                }
                return ja;
            }
            case 12: { // LONG_ARRAY
                long[] arr = (long[]) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.nbt.NBTTagLongArray"), nbtBase, "field_193587_b");
                JsonArray ja = new JsonArray();
                if (arr != null) {
                    for (int i = 0; i < arr.length; i++) {
                        ja.add(arr[i]);
                    }
                }
                return ja;
            }
            default:
                return new JsonPrimitive(String.valueOf(nbtBase));
        }
    }

    private static Number readNumberTag(Object tag, byte id) {
        try {
            switch (id) {
                case 1: return (Number) tag.getClass().getMethod("func_150290_f").invoke(tag); // getByte
                case 2: return (Number) tag.getClass().getMethod("func_150289_e").invoke(tag); // getShort
                case 3: return (Number) tag.getClass().getMethod("func_150287_d").invoke(tag); // getInt
                case 4: return (Number) tag.getClass().getMethod("func_150291_c").invoke(tag); // getLong
                case 5: return (Number) tag.getClass().getMethod("func_150288_h").invoke(tag); // getFloat
                case 6: return (Number) tag.getClass().getMethod("func_150286_g").invoke(tag); // getDouble
                default: return null;
            }
        } catch (Throwable t) {
            return null;
        }
    }

    static Object newCompound() throws Exception {
        return cls("net.minecraft.nbt.NBTTagCompound").getConstructor().newInstance();
    }

    // ── Read NBT: block / entity / item ──────────────────────────────────────

    static JsonObject nbtBlock(final int x, final int y, final int z, final boolean useTarget) throws Exception {
        final int[] coords = new int[] {x, y, z};
        if (useTarget) {
            int[] hit = Mc.sync(new Callable<int[]>() {
                @Override
                @SuppressWarnings({"unchecked", "rawtypes"})
                public int[] call() throws Exception {
                    RawHold.refreshMouseOver();
                    Object mc = Mc.minecraft();
                    Object mop = ObfuscationReflectionHelper.getPrivateValue(
                        (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71476_x");
                    if (mop == null) {
                        return null;
                    }
                    Object type = mop.getClass().getField("field_72313_a").get(mop);
                    if (!String.valueOf(type).contains("BLOCK")) {
                        return null;
                    }
                    Object bp = mop.getClass().getMethod("func_178782_a").invoke(mop);
                    if (bp == null) {
                        return null;
                    }
                    int bx = ((Number) bp.getClass().getMethod("func_177958_n").invoke(bp)).intValue();
                    int by = ((Number) bp.getClass().getMethod("func_177956_o").invoke(bp)).intValue();
                    int bz = ((Number) bp.getClass().getMethod("func_177952_p").invoke(bp)).intValue();
                    return new int[] {bx, by, bz};
                }
            });
            if (hit == null) {
                return SocketServer.err("no block under crosshair");
            }
            coords[0] = hit[0];
            coords[1] = hit[1];
            coords[2] = hit[2];
        }

        final Object server = Mc.integratedServerSafe();
        if (server == null) {
            return SocketServer.err("no world");
        }
        return Mc.syncServer(server, new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object world = Mc.worldServerForPlayer(server);
                if (world == null) {
                    return SocketServer.err("no server world");
                }
                Class<?> posClass = cls("net.minecraft.util.math.BlockPos");
                Object pos = posClass.getConstructor(int.class, int.class, int.class)
                    .newInstance(coords[0], coords[1], coords[2]);
                Object state = world.getClass().getMethod("func_180495_p", posClass).invoke(world, pos);
                Object block = state.getClass().getMethod("func_177230_c").invoke(state);
                Object rl = block.getClass().getMethod("getRegistryName").invoke(block);
                int meta = ((Number) block.getClass().getMethod("func_176201_c", cls("net.minecraft.block.state.IBlockState"))
                    .invoke(block, state)).intValue();
                Object te = world.getClass().getMethod("func_175625_s", posClass).invoke(world, pos);
                JsonObject o = SocketServer.ok();
                o.addProperty("kind", "block");
                o.addProperty("x", coords[0]);
                o.addProperty("y", coords[1]);
                o.addProperty("z", coords[2]);
                o.addProperty("id", String.valueOf(rl));
                o.addProperty("meta", meta);
                o.addProperty("state", String.valueOf(state));
                o.addProperty("hasTileEntity", te != null);
                if (te != null) {
                    Object tag = newCompound();
                    te.getClass().getMethod("func_189515_b", tag.getClass()).invoke(te, tag);
                    o.add("nbt", nbtToJson(tag));
                    o.addProperty("snbt", String.valueOf(tag));
                } else {
                    o.add("nbt", JsonNull.INSTANCE);
                    o.add("snbt", JsonNull.INSTANCE);
                }
                return o;
            }
        }, 5000L);
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static JsonObject nbtEntity(final String uuidFilter, final String typeFilter,
            final double radius, final boolean useTarget) throws Exception {
        final String[] targetUuid = new String[] {uuidFilter};
        if (useTarget) {
            String hitUuid = Mc.sync(new Callable<String>() {
                @Override
                public String call() throws Exception {
                    RawHold.refreshMouseOver();
                    Object mc = Mc.minecraft();
                    Object mop = ObfuscationReflectionHelper.getPrivateValue(
                        (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71476_x");
                    if (mop == null) {
                        return null;
                    }
                    Object ent = mop.getClass().getField("field_72308_g").get(mop);
                    if (ent == null) {
                        return null;
                    }
                    return String.valueOf(ent.getClass().getMethod("func_110124_au").invoke(ent));
                }
            });
            if (hitUuid == null) {
                return SocketServer.err("no entity under crosshair");
            }
            targetUuid[0] = hitUuid;
        }

        final Object server = Mc.integratedServerSafe();
        if (server == null) {
            return SocketServer.err("no world");
        }
        return Mc.syncServer(server, new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object world = Mc.worldServerForPlayer(server);
                Object sp = Mc.serverPlayer(server);
                if (world == null || sp == null) {
                    return SocketServer.err("no player/world");
                }
                final double px = Mc.d(sp, "field_70165_t");
                final double py = Mc.d(sp, "field_70163_u");
                final double pz = Mc.d(sp, "field_70161_v");
                List<Object> loaded = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.world.World"), world, "field_72996_f");
                final double maxDistSq = radius > 0 ? radius * radius : 256.0;
                List<Object> matches = new ArrayList<Object>();
                Class<?> entListCls = cls("net.minecraft.entity.EntityList");
                Class<?> playerCls = cls("net.minecraft.entity.player.EntityPlayer");
                Method getKey = entListCls.getMethod("func_191301_a", Mc.entityClass());

                for (int i = 0; i < loaded.size(); i++) {
                    Object e = loaded.get(i);
                    if (e == sp && (targetUuid[0] == null || targetUuid[0].isEmpty())
                        && !"player".equalsIgnoreCase(typeFilter) && !"minecraft:player".equalsIgnoreCase(typeFilter)) {
                        continue;
                    }
                    String eu = String.valueOf(e.getClass().getMethod("func_110124_au").invoke(e));
                    if (targetUuid[0] != null && !targetUuid[0].isEmpty()) {
                        if (!eu.equalsIgnoreCase(targetUuid[0])) {
                            continue;
                        }
                    } else {
                        double ex = Mc.d(e, "field_70165_t") - px;
                        double ey = Mc.d(e, "field_70163_u") - py;
                        double ez = Mc.d(e, "field_70161_v") - pz;
                        if (ex * ex + ey * ey + ez * ez > maxDistSq) {
                            continue;
                        }
                        if (typeFilter != null && !typeFilter.isEmpty()) {
                            String tf = typeFilter.toLowerCase();
                            boolean wantPlayer = "player".equals(tf) || "minecraft:player".equals(tf);
                            if (wantPlayer) {
                                if (!playerCls.isInstance(e)) {
                                    continue;
                                }
                            } else {
                                Object key = getKey.invoke(null, e);
                                String ks = key != null ? String.valueOf(key) : e.getClass().getSimpleName();
                                if (!ks.toLowerCase().contains(tf)) {
                                    continue;
                                }
                            }
                        }
                    }
                    matches.add(e);
                }

                Collections.sort(matches, new Comparator<Object>() {
                    @Override
                    public int compare(Object a, Object b) {
                        double da = distSq(a, px, py, pz);
                        double db = distSq(b, px, py, pz);
                        return Double.compare(da, db);
                    }
                });

                JsonArray arr = new JsonArray();
                int limit = Math.min(matches.size(), 10);
                for (int i = 0; i < limit; i++) {
                    Object e = matches.get(i);
                    Object key = getKey.invoke(null, e);
                    String name = String.valueOf(e.getClass().getMethod("func_70005_c_").invoke(e));
                    String eu = String.valueOf(e.getClass().getMethod("func_110124_au").invoke(e));
                    Object tag = newCompound();
                    try {
                        e.getClass().getMethod("func_189511_e", tag.getClass()).invoke(e, tag); // writeToNBT
                    } catch (Throwable ignored) {
                        e.getClass().getMethod("func_184198_c", tag.getClass()).invoke(e, tag);
                    }
                    JsonObject entry = new JsonObject();
                    entry.addProperty("id", key != null ? String.valueOf(key) : e.getClass().getName());
                    entry.addProperty("name", name);
                    entry.addProperty("uuid", eu);
                    entry.addProperty("x", Mc.d(e, "field_70165_t"));
                    entry.addProperty("y", Mc.d(e, "field_70163_u"));
                    entry.addProperty("z", Mc.d(e, "field_70161_v"));
                    entry.add("nbt", nbtToJson(tag));
                    entry.addProperty("snbt", String.valueOf(tag));
                    arr.add(entry);
                }
                JsonObject o = SocketServer.ok();
                o.addProperty("kind", "entity");
                o.addProperty("count", matches.size());
                o.add("entities", arr);
                return o;
            }
        }, 5000L);
    }

    private static double distSq(Object e, double px, double py, double pz) {
        double dx = Mc.d(e, "field_70165_t") - px;
        double dy = Mc.d(e, "field_70163_u") - py;
        double dz = Mc.d(e, "field_70161_v") - pz;
        return dx * dx + dy * dy + dz * dz;
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static JsonObject nbtItem(final String slotSpec) throws Exception {
        final Object server = Mc.integratedServerSafe();
        if (server == null) {
            return SocketServer.err("no world");
        }
        return Mc.syncServer(server, new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object sp = Mc.serverPlayer(server);
                if (sp == null) {
                    return SocketServer.err("no player");
                }
                Object stack = resolveItemStack(sp, slotSpec);
                if (stack == null) {
                    return SocketServer.err("invalid slot: " + slotSpec);
                }
                boolean empty = ((Boolean) stack.getClass().getMethod("func_190926_b").invoke(stack)).booleanValue();
                JsonObject o = SocketServer.ok();
                o.addProperty("kind", "item");
                o.addProperty("slot", slotSpec == null || slotSpec.isEmpty() ? "hand" : slotSpec);
                if (empty) {
                    o.addProperty("empty", true);
                    o.add("nbt", JsonNull.INSTANCE);
                    o.add("snbt", JsonNull.INSTANCE);
                    return o;
                }
                Object item = stack.getClass().getMethod("func_77973_b").invoke(stack);
                Object rl = item.getClass().getMethod("getRegistryName").invoke(item);
                int count = ((Number) stack.getClass().getMethod("func_190916_E").invoke(stack)).intValue();
                int dmg = ((Number) stack.getClass().getMethod("func_77952_i").invoke(stack)).intValue();
                String displayName = String.valueOf(stack.getClass().getMethod("func_82833_r").invoke(stack));
                Object fullTag = newCompound();
                stack.getClass().getMethod("func_77955_b", fullTag.getClass()).invoke(stack, fullTag);
                Object itemTag = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.item.ItemStack"), stack, "field_77990_d");
                o.addProperty("empty", false);
                o.addProperty("id", String.valueOf(rl));
                o.addProperty("count", count);
                o.addProperty("dmg", dmg);
                o.addProperty("name", displayName);
                o.add("tag", nbtToJson(itemTag));
                o.addProperty("tagSnbt", itemTag != null ? String.valueOf(itemTag) : null);
                o.add("nbt", nbtToJson(fullTag));
                o.addProperty("snbt", String.valueOf(fullTag));
                return o;
            }
        }, 5000L);
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static Object resolveItemStack(Object player, String spec) throws Exception {
        Object inv = ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.entity.player.EntityPlayer"), player, "field_71071_by");
        List<Object> main = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.entity.player.InventoryPlayer"), inv, "field_70462_a");
        List<Object> armor = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.entity.player.InventoryPlayer"), inv, "field_70460_b");
        List<Object> offhand = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.entity.player.InventoryPlayer"), inv, "field_184439_c");
        String s = spec == null ? "" : spec.trim().toLowerCase();
        if (s.isEmpty() || "hand".equals(s) || "mainhand".equals(s)) {
            int cur = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                (Class) cls("net.minecraft.entity.player.InventoryPlayer"), inv, "field_70461_c")).intValue();
            return (cur >= 0 && cur < main.size()) ? main.get(cur) : null;
        }
        if ("offhand".equals(s)) {
            return offhand != null && !offhand.isEmpty() ? offhand.get(0) : null;
        }
        if ("feet".equals(s) || "boots".equals(s)) {
            return armor != null && armor.size() > 0 ? armor.get(0) : null;
        }
        if ("legs".equals(s) || "leggings".equals(s)) {
            return armor != null && armor.size() > 1 ? armor.get(1) : null;
        }
        if ("chest".equals(s) || "chestplate".equals(s)) {
            return armor != null && armor.size() > 2 ? armor.get(2) : null;
        }
        if ("head".equals(s) || "helmet".equals(s)) {
            return armor != null && armor.size() > 3 ? armor.get(3) : null;
        }
        if (s.startsWith("armor:")) {
            int idx = Integer.parseInt(s.substring(6));
            return (armor != null && idx >= 0 && idx < armor.size()) ? armor.get(idx) : null;
        }
        if (s.startsWith("container:")) {
            int idx = Integer.parseInt(s.substring(10));
            Object container = ObfuscationReflectionHelper.getPrivateValue(
                (Class) cls("net.minecraft.entity.player.EntityPlayer"), player, "field_71070_bA");
            List<Object> slots = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
                (Class) cls("net.minecraft.inventory.Container"), container, "field_75151_b");
            if (slots == null || idx < 0 || idx >= slots.size()) {
                return null;
            }
            return slots.get(idx).getClass().getMethod("func_75211_c").invoke(slots.get(idx));
        }
        int idx = Integer.parseInt(s);
        return (idx >= 0 && idx < main.size()) ? main.get(idx) : null;
    }

    // ── Inventory give / take / summary ──────────────────────────────────────

    @SuppressWarnings({"unchecked", "rawtypes"})
    static JsonArray playerInvSummary(Object player) throws Exception {
        Object inv = ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.entity.player.EntityPlayer"), player, "field_71071_by");
        List<Object> main = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.entity.player.InventoryPlayer"), inv, "field_70462_a");
        List<Object> armor = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.entity.player.InventoryPlayer"), inv, "field_70460_b");
        List<Object> offhand = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.entity.player.InventoryPlayer"), inv, "field_184439_c");
        JsonArray arr = new JsonArray();
        collectSlots(arr, main, "");
        collectSlots(arr, armor, "armor:");
        collectSlots(arr, offhand, "offhand:");
        return arr;
    }

    private static void collectSlots(JsonArray arr, List<Object> list, String prefix) throws Exception {
        if (list == null) {
            return;
        }
        for (int i = 0; i < list.size(); i++) {
            Object st = list.get(i);
            boolean empty = ((Boolean) st.getClass().getMethod("func_190926_b").invoke(st)).booleanValue();
            if (empty) {
                continue;
            }
            Object item = st.getClass().getMethod("func_77973_b").invoke(st);
            Object rl = item.getClass().getMethod("getRegistryName").invoke(item);
            int n = ((Number) st.getClass().getMethod("func_190916_E").invoke(st)).intValue();
            int dmg = ((Number) st.getClass().getMethod("func_77952_i").invoke(st)).intValue();
            String name = String.valueOf(st.getClass().getMethod("func_82833_r").invoke(st));
            Object stTag = ObfuscationReflectionHelper.getPrivateValue(
                (Class) cls("net.minecraft.item.ItemStack"), st, "field_77990_d");
            JsonObject o = new JsonObject();
            if (prefix.isEmpty()) {
                o.addProperty("slot", i);
            } else {
                o.addProperty("slot", prefix + i);
            }
            o.addProperty("id", String.valueOf(rl));
            o.addProperty("n", n);
            o.addProperty("dmg", dmg);
            o.addProperty("name", name);
            o.addProperty("hasNbt", stTag != null);
            arr.add(o);
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static JsonObject invSummary() throws Exception {
        final Object server = Mc.integratedServerSafe();
        if (server == null) {
            return SocketServer.err("no world");
        }
        return Mc.syncServer(server, new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object sp = Mc.serverPlayer(server);
                if (sp == null) {
                    return SocketServer.err("no player");
                }
                Object inv = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, "field_71071_by");
                int cur = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.InventoryPlayer"), inv, "field_70461_c")).intValue();
                JsonObject o = SocketServer.ok();
                o.addProperty("player", String.valueOf(sp.getClass().getMethod("func_70005_c_").invoke(sp)));
                o.addProperty("selectedSlot", cur);
                o.add("items", playerInvSummary(sp));
                return o;
            }
        }, 5000L);
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static JsonObject giveItem(final String itemId, final int count, final int meta, final String snbt) throws Exception {
        if (itemId == null || itemId.trim().isEmpty()) {
            return SocketServer.err("missing item id");
        }
        if (count <= 0) {
            return SocketServer.err("count must be >= 1");
        }
        final Object server = Mc.integratedServerSafe();
        if (server == null) {
            return SocketServer.err("no world");
        }
        final int qty = count;
        JsonObject res = Mc.syncServer(server, new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object sp = Mc.serverPlayer(server);
                if (sp == null) {
                    return SocketServer.err("no player");
                }
                Class<?> itemCls = cls("net.minecraft.item.Item");
                Object item = itemCls.getMethod("func_111206_d", String.class).invoke(null, itemId.trim());
                if (item == null) {
                    return SocketServer.err("unknown item: " + itemId);
                }
                Class<?> stackCls = cls("net.minecraft.item.ItemStack");
                Object parsedTag = null;
                if (snbt != null && !snbt.trim().isEmpty()) {
                    parsedTag = cls("net.minecraft.nbt.JsonToNBT")
                        .getMethod("func_180713_a", String.class).invoke(null, snbt);
                }
                Object probe = stackCls.getConstructor(itemCls, int.class, int.class)
                    .newInstance(item, Integer.valueOf(1), Integer.valueOf(Math.max(0, meta)));
                int maxStack = Math.max(1, ((Number) stackCls.getMethod("func_77976_d").invoke(probe)).intValue());
                Object inv = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, "field_71071_by");
                Method addMethod = inv.getClass().getMethod("func_70441_a", stackCls);
                Method countMethod = stackCls.getMethod("func_190916_E");
                Method dropMethod = sp.getClass().getMethod("func_71019_a", stackCls, boolean.class);
                Method copyTagMethod = parsedTag != null ? parsedTag.getClass().getMethod("func_74737_b") : null;
                Method setTagMethod = parsedTag != null ? stackCls.getMethod("func_77982_d", parsedTag.getClass()) : null;

                int leftToGive = qty;
                int dropped = 0;
                while (leftToGive > 0) {
                    int batch = Math.min(leftToGive, maxStack);
                    leftToGive -= batch;
                    Object stack = stackCls.getConstructor(itemCls, int.class, int.class)
                        .newInstance(item, Integer.valueOf(batch), Integer.valueOf(Math.max(0, meta)));
                    if (parsedTag != null) {
                        setTagMethod.invoke(stack, copyTagMethod.invoke(parsedTag));
                    }
                    boolean added = ((Boolean) addMethod.invoke(inv, stack)).booleanValue();
                    int rem = ((Number) countMethod.invoke(stack)).intValue();
                    if (!added && rem > 0) {
                        dropped += rem;
                        dropMethod.invoke(sp, stack, Boolean.FALSE);
                    }
                }
                Object container = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, "field_71069_bz");
                container.getClass().getMethod("func_75142_b").invoke(container); // detectAndSendChanges
                JsonObject o = SocketServer.ok();
                o.addProperty("item", itemId.trim());
                o.addProperty("meta", Math.max(0, meta));
                o.addProperty("requested", qty);
                o.addProperty("given", qty - dropped);
                o.addProperty("dropped", dropped);
                o.add("items", playerInvSummary(sp));
                return o;
            }
        }, 5000L);
        if (res.get("ok").getAsBoolean()) {
            AgentLog.log("inv_give", res);
        }
        return res;
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static JsonObject takeItem(final String itemId, final int slot, final int count, final int meta) throws Exception {
        final String trimmedId = itemId == null ? "" : itemId.trim();
        if (slot < 0 && trimmedId.isEmpty()) {
            return SocketServer.err("missing item id or --slot (refusing to wipe all items)");
        }
        if (count != -1 && count <= 0) {
            return SocketServer.err("count must be >= 1");
        }
        final Object server = Mc.integratedServerSafe();
        if (server == null) {
            return SocketServer.err("no world");
        }
        JsonObject res = Mc.syncServer(server, new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object sp = Mc.serverPlayer(server);
                if (sp == null) {
                    return SocketServer.err("no player");
                }
                Object inv = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, "field_71071_by");
                Class<?> itemCls = cls("net.minecraft.item.Item");
                Class<?> stackCls = cls("net.minecraft.item.ItemStack");
                Object emptyStack = stackCls.getField("field_190927_a").get(null);
                Object filterItem = null;
                if (!trimmedId.isEmpty()) {
                    filterItem = itemCls.getMethod("func_111206_d", String.class).invoke(null, trimmedId);
                    if (filterItem == null) {
                        return SocketServer.err("unknown item: " + itemId);
                    }
                }
                int removed = 0;

                if (slot >= 0) {
                    List<Object> main = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
                        (Class) cls("net.minecraft.entity.player.InventoryPlayer"), inv, "field_70462_a");
                    if (slot >= main.size()) {
                        return SocketServer.err("bad slot: " + slot);
                    }
                    Object st = main.get(slot);
                    boolean isEmpty = ((Boolean) stackCls.getMethod("func_190926_b").invoke(st)).booleanValue();
                    if (!isEmpty) {
                        boolean matches = true;
                        if (filterItem != null) {
                            Object curItem = stackCls.getMethod("func_77973_b").invoke(st);
                            if (curItem != filterItem) {
                                matches = false;
                            }
                        }
                        if (matches && meta >= 0) {
                            int curMeta = ((Number) stackCls.getMethod("func_77952_i").invoke(st)).intValue();
                            if (curMeta != meta) {
                                matches = false;
                            }
                        }
                        if (matches) {
                            int n = ((Number) stackCls.getMethod("func_190916_E").invoke(st)).intValue();
                            if (count <= 0 || count >= n) {
                                removed = n;
                                inv.getClass().getMethod("func_70299_a", int.class, stackCls)
                                    .invoke(inv, Integer.valueOf(slot), emptyStack);
                            } else {
                                removed = count;
                                stackCls.getMethod("func_190918_g", int.class).invoke(st, Integer.valueOf(count)); // shrink
                            }
                        }
                    }
                } else {
                    Class<?> nbtCls = cls("net.minecraft.nbt.NBTTagCompound");
                    Method clearMatching = inv.getClass().getMethod(
                        "func_174925_a", itemCls, int.class, int.class, nbtCls);
                    removed = ((Number) clearMatching.invoke(
                        inv,
                        filterItem,
                        Integer.valueOf(meta),
                        Integer.valueOf(count <= 0 ? Integer.MAX_VALUE : count),
                        null)).intValue();
                }

                Object container = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, "field_71069_bz");
                container.getClass().getMethod("func_75142_b").invoke(container);
                JsonObject o = SocketServer.ok();
                o.addProperty("removed", removed);
                if (itemId != null && !itemId.isEmpty()) {
                    o.addProperty("item", itemId);
                }
                if (slot >= 0) {
                    o.addProperty("slot", slot);
                }
                o.add("items", playerInvSummary(sp));
                return o;
            }
        }, 5000L);
        if (res.get("ok").getAsBoolean()) {
            AgentLog.log("inv_take", res);
        }
        return res;
    }

    // ── In-place flat world + player reset (no rejoin) ───────────────────────

    @SuppressWarnings({"unchecked", "rawtypes"})
    static JsonObject resetInPlace(final int rawRadius) throws Exception {
        final int radius = rawRadius <= 0 ? 32 : Math.min(rawRadius, 64);
        final Object server = Mc.integratedServerSafe();
        if (server == null) {
            return SocketServer.err("no world");
        }
        String activeFolder = Mc.activeWorldFolderSafe();
        if (!AutoJoin.isTestWorldName(activeFolder)) {
            return SocketServer.err("refusing in-place reset on non-TEST_ world: " + activeFolder);
        }
        // Release any held keys/locks first.
        LookHold.unlock();
        RawHold.clearAll();
        JsonObject res = Mc.syncServer(server, new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object world = Mc.worldServerForPlayer(server);
                Object sp = Mc.serverPlayer(server);
                if (world == null || sp == null) {
                    return SocketServer.err("no player/world");
                }
                // Close any open GUI container on server + reset player state.
                try {
                    sp.getClass().getMethod("func_71053_j").invoke(sp);
                } catch (Throwable ignored) {
                }
                Object inv = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, "field_71071_by");
                inv.getClass().getMethod("func_174888_l").invoke(inv); // clear()
                Class<?> stackCls = cls("net.minecraft.item.ItemStack");
                Object emptyStack = stackCls.getField("field_190927_a").get(null);
                inv.getClass().getMethod("func_70437_b", stackCls).invoke(inv, emptyStack); // setItemStack(EMPTY)
                try {
                    Object ender = sp.getClass().getMethod("func_71005_bN").invoke(sp);
                    ender.getClass().getMethod("func_174888_l").invoke(ender);
                } catch (Throwable ignored) {
                }
                try {
                    sp.getClass().getMethod("func_70674_bp").invoke(sp); // clearActivePotions
                    sp.getClass().getMethod("func_70066_B").invoke(sp); // extinguish
                    float maxHp = ((Number) sp.getClass().getMethod("func_110138_aP").invoke(sp)).floatValue();
                    sp.getClass().getMethod("func_70606_j", float.class).invoke(sp, Float.valueOf(maxHp));
                    Object food = sp.getClass().getMethod("func_71024_bL").invoke(sp);
                    food.getClass().getMethod("func_75114_a", int.class).invoke(food, Integer.valueOf(20));
                    try {
                        int lvl = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                            (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, "field_71068_ca")).intValue();
                        if (lvl != 0) {
                            sp.getClass().getMethod("func_82242_a", int.class).invoke(sp, Integer.valueOf(-lvl));
                        }
                    } catch (Throwable ignored2) {
                    }
                    ObfuscationReflectionHelper.setPrivateValue(
                        (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, Integer.valueOf(0), "field_71068_ca");
                    ObfuscationReflectionHelper.setPrivateValue(
                        (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, Integer.valueOf(0), "field_71067_cb");
                    ObfuscationReflectionHelper.setPrivateValue(
                        (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, Float.valueOf(0.0f), "field_71106_cc");
                    ObfuscationReflectionHelper.setPrivateValue(
                        (Class) cls("net.minecraft.entity.player.EntityPlayerMP"), sp, Integer.valueOf(-1), "field_71144_ck");
                    ObfuscationReflectionHelper.setPrivateValue(
                        (Class) cls("net.minecraft.util.FoodStats"), food, Float.valueOf(5.0f), "field_75125_b");
                    ObfuscationReflectionHelper.setPrivateValue(
                        (Class) cls("net.minecraft.util.FoodStats"), food, Float.valueOf(0.0f), "field_75126_c");
                    Class<?> entCls = Mc.entityClass();
                    ObfuscationReflectionHelper.setPrivateValue((Class) entCls, sp, Double.valueOf(0.0), "field_70159_w");
                    ObfuscationReflectionHelper.setPrivateValue((Class) entCls, sp, Double.valueOf(0.0), "field_70181_x");
                    ObfuscationReflectionHelper.setPrivateValue((Class) entCls, sp, Double.valueOf(0.0), "field_70179_y");
                    ObfuscationReflectionHelper.setPrivateValue((Class) entCls, sp, Float.valueOf(0.0f), "field_70143_R");
                } catch (Throwable ignored) {
                }
                Object container = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.EntityPlayer"), sp, "field_71069_bz");
                container.getClass().getMethod("func_75142_b").invoke(container);

                // Restore flat layers first in Overworld (dim 0), then sweep non-player entities so block-break drops are cleaned up too.
                int playerDim = Mc.playerDimensionSafe();
                try {
                    playerDim = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                        (Class) Mc.entityClass(), sp, "field_71093_bK")).intValue();
                } catch (Throwable ignored) {
                }
                Object spawnPos = world.getClass().getMethod("func_175694_M").invoke(world); // getSpawnPoint
                int sx = ((Number) spawnPos.getClass().getMethod("func_177958_n").invoke(spawnPos)).intValue();
                int sz = ((Number) spawnPos.getClass().getMethod("func_177952_p").invoke(spawnPos)).intValue();
                int px = (int) Math.floor(Mc.d(sp, "field_70165_t"));
                int pz = (int) Math.floor(Mc.d(sp, "field_70161_v"));
                int blocksChanged = 0;

                if (playerDim == 0) {
                    Class<?> blockCls = cls("net.minecraft.block.Block");
                    Class<?> stateCls = cls("net.minecraft.block.state.IBlockState");
                    Class<?> posCls = cls("net.minecraft.util.math.BlockPos");
                    Class<?> mposCls = cls("net.minecraft.util.math.BlockPos$MutableBlockPos");
                    Method getBlock = blockCls.getMethod("func_149684_b", String.class);
                    Method defState = blockCls.getMethod("func_176223_P");
                    Object airState = defState.invoke(getBlock.invoke(null, "minecraft:air"));
                    Object bedrockState = defState.invoke(getBlock.invoke(null, "minecraft:bedrock"));
                    Object dirtState = defState.invoke(getBlock.invoke(null, "minecraft:dirt"));
                    Object grassState = defState.invoke(getBlock.invoke(null, "minecraft:grass"));
                    Method getState = world.getClass().getMethod("func_180495_p", posCls);
                    Method setState = world.getClass().getMethod("func_180501_a", posCls, stateCls, int.class);
                    Method removeTe = world.getClass().getMethod("func_175713_t", posCls);
                    Method getChunk = world.getClass().getMethod("func_175726_f", posCls);
                    Method topSeg = cls("net.minecraft.world.chunk.Chunk").getMethod("func_76625_h");
                    Object mpos = mposCls.getConstructor(int.class, int.class, int.class).newInstance(0, 0, 0);
                    Method setPos = mposCls.getMethod("func_181079_c", int.class, int.class, int.class);

                    blocksChanged = restoreFlatBox(world, mpos, setPos, getChunk, topSeg,
                        getState, setState, removeTe,
                        bedrockState, dirtState, grassState, airState, sx, sz, radius);
                    if (Math.abs(px - sx) > radius || Math.abs(pz - sz) > radius) {
                        blocksChanged += restoreFlatBox(world, mpos, setPos, getChunk, topSeg,
                            getState, setState, removeTe,
                            bedrockState, dirtState, grassState, airState, px, pz, Math.min(radius, 16));
                    }
                }

                // Remove all non-player entities in the loaded world after restoring blocks.
                List<Object> loaded = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.world.World"), world, "field_72996_f");
                Class<?> playerCls = cls("net.minecraft.entity.player.EntityPlayer");
                Method removeEntity = world.getClass().getMethod("func_72900_e", Mc.entityClass());
                int entitiesRemoved = 0;
                List<Object> snapshot = new ArrayList<Object>(loaded);
                for (int i = 0; i < snapshot.size(); i++) {
                    Object e = snapshot.get(i);
                    if (!playerCls.isInstance(e)) {
                        removeEntity.invoke(world, e);
                        entitiesRemoved++;
                    }
                }

                // Teleport player cleanly to world spawn with zero yaw/pitch synced to client.
                double tx = sx + 0.5;
                double ty = playerDim == 0 ? 4.0
                    : ((Number) spawnPos.getClass().getMethod("func_177956_o").invoke(spawnPos)).doubleValue();
                double tz = sz + 0.5;
                boolean syncedPos = false;
                try {
                    Object conn = ObfuscationReflectionHelper.getPrivateValue(
                        (Class) cls("net.minecraft.entity.player.EntityPlayerMP"), sp, "field_71135_a");
                    if (conn != null) {
                        conn.getClass().getMethod("func_147364_a",
                            double.class, double.class, double.class, float.class, float.class)
                            .invoke(conn, Double.valueOf(tx), Double.valueOf(ty), Double.valueOf(tz),
                                Float.valueOf(0.0f), Float.valueOf(0.0f));
                        syncedPos = true;
                    }
                } catch (Throwable ignored) {
                }
                if (!syncedPos) {
                    sp.getClass().getMethod("func_70634_a", double.class, double.class, double.class)
                        .invoke(sp, Double.valueOf(tx), Double.valueOf(ty), Double.valueOf(tz));
                }
                world.getClass().getMethod("func_72877_b", long.class).invoke(world, Long.valueOf(1000L));
                Object wi = world.getClass().getMethod("func_72912_H").invoke(world);
                wi.getClass().getMethod("func_76084_b", boolean.class).invoke(wi, Boolean.FALSE);
                wi.getClass().getMethod("func_76069_a", boolean.class).invoke(wi, Boolean.FALSE);
                if (AutoJoin.isTestWorldName(Mc.activeWorldFolderSafe())) {
                    Object gr = world.getClass().getMethod("func_82736_K").invoke(world);
                    gr.getClass().getMethod("func_82764_b", String.class, String.class)
                        .invoke(gr, "doMobSpawning", "false");
                }

                JsonObject o = SocketServer.ok();
                o.addProperty("mode", "inplace");
                o.addProperty("dimension", playerDim);
                o.addProperty("radius", radius);
                o.addProperty("blocksChanged", blocksChanged);
                o.addProperty("entitiesRemoved", entitiesRemoved);
                if (playerDim != 0) {
                    o.addProperty("warning", "skipped flat terrain restore in non-Overworld dimension " + playerDim);
                }
                o.addProperty("player", String.valueOf(sp.getClass().getMethod("func_70005_c_").invoke(sp)));
                o.addProperty("spawnX", tx);
                o.addProperty("spawnY", ty);
                o.addProperty("spawnZ", tz);
                return o;
            }
        }, 60_000L);
        // Also close any client-side GuiScreen cleanly.
        try {
            Actions.close();
        } catch (Throwable ignored) {
        }
        AgentLog.log("world_reset", res);
        return res;
    }

    private static int restoreFlatBox(
            Object world, Object mpos, Method setPos, Method getChunk, Method topSeg,
            Method getState, Method setState, Method removeTe,
            Object bedrockState, Object dirtState, Object grassState, Object airState,
            int cx, int cz, int radius) throws Exception {
        int changed = 0;
        for (int x = cx - radius; x <= cx + radius; x++) {
            for (int z = cz - radius; z <= cz + radius; z++) {
                setPos.invoke(mpos, Integer.valueOf(x), Integer.valueOf(0), Integer.valueOf(z));
                int topY = 48;
                try {
                    Object ch = getChunk.invoke(world, mpos);
                    if (ch != null) {
                        int seg = ((Number) topSeg.invoke(ch)).intValue();
                        topY = Math.max(48, Math.min(255, seg + 16));
                    }
                } catch (Throwable ignored) {
                }
                for (int y = 0; y <= topY; y++) {
                    Object want = y == 0 ? bedrockState : (y <= 2 ? dirtState : (y == 3 ? grassState : airState));
                    setPos.invoke(mpos, Integer.valueOf(x), Integer.valueOf(y), Integer.valueOf(z));
                    Object cur = getState.invoke(world, mpos);
                    if (cur != want) {
                        removeTe.invoke(world, mpos);
                        setState.invoke(world, mpos, want, Integer.valueOf(2));
                        changed++;
                    }
                }
            }
        }
        return changed;
    }

    // Optional full recreate without JVM restart (--recreate).
    static JsonObject resetRecreate(final String worldName) throws Exception {
        String active = Mc.activeWorldFolderSafe();
        final String fallback = (active != null && AutoJoin.isTestWorldName(active)) ? active : AutoJoin.DEFAULT_TEST_WORLD;
        final String target = (worldName == null || worldName.trim().isEmpty())
            ? fallback : worldName.trim();
        if (target.contains("..") || target.contains("/") || target.contains("\\") || target.contains(":")) {
            return SocketServer.err("invalid world name: " + target);
        }
        if (!AutoJoin.isTestWorldName(target)) {
            return SocketServer.err("refusing to recreate non-TEST_ world: " + target);
        }
        File savesRoot = new File(Mc.gameDirSafe(), "saves");
        File saveDir = new File(savesRoot, target);
        String rootCanon = savesRoot.getCanonicalPath();
        String saveCanon = saveDir.getCanonicalPath();
        if (!saveCanon.startsWith(rootCanon + File.separator)) {
            return SocketServer.err("refusing to delete outside saves directory: " + target);
        }
        AutoJoin.unloadCurrentWorldAndWait(30_000L);
        for (int attempt = 0; attempt < 5 && saveDir.exists(); attempt++) {
            AutoJoin.deleteRecursive(saveDir);
            if (saveDir.exists()) {
                Thread.sleep(100L);
            }
        }
        if (saveDir.exists()) {
            return SocketServer.err("could not delete existing save directory: " + target);
        }
        AutoJoin.LaunchSpec spec = AutoJoin.defaultTestSpec(target, Boolean.TRUE);
        AutoJoin.Result jr = Mc.sync(new Callable<AutoJoin.Result>() {
            @Override
            public AutoJoin.Result call() {
                return AutoJoin.requestJoin(spec);
            }
        });
        if (!jr.ok) {
            return SocketServer.err("recreate join failed: " + jr.err);
        }
        long joinDeadline = System.currentTimeMillis() + 90_000L;
        boolean ready = false;
        while (System.currentTimeMillis() < joinDeadline) {
            if ("failed".equals(AutoJoin.stateName())) {
                break;
            }
            if (Telemetry.isPlayerReadyNow(Mc.screenNameSafe(), Mc.isInWorldSafe(), Mc.isGamePausedSafe(), Telemetry.isTickingNow())) {
                ready = true;
                break;
            }
            Thread.sleep(250L);
        }
        JsonObject o = SocketServer.ok();
        o.addProperty("mode", "recreate");
        o.addProperty("world", target);
        o.addProperty("state", ready ? "loaded" : "failed");
        o.addProperty("playerReady", ready);
        if (!ready) {
            o.addProperty("ok", false);
            o.addProperty("err", "timed out waiting for recreated world readiness");
        }
        AgentLog.log("world_reset", o);
        return o;
    }
}
