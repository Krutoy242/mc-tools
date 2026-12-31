package com.e2ee.agent;

import com.google.gson.JsonArray;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import java.lang.reflect.Method;
import java.util.List;
import java.util.concurrent.Callable;

import net.minecraftforge.fml.common.ObfuscationReflectionHelper;

// Player intents. Every method hops to the client thread via Mc.sync.
// All member names are stable_39 SRG strings; classes via Class.forName
// (stable names), so javac never needs a deobfuscated jar.
final class Actions {
    private Actions() {
    }

    private static final String M_GETITEM = "func_77973_b";
    private static final String M_COUNT = "func_190916_E";
    private static final String M_ISEMPTY = "func_190926_b";
    private static final String M_DAMAGE = "func_77952_i";
    private static final String F_YAW = "field_70177_z";
    private static final String F_PITCH = "field_70125_A";
    private static final String F_POSX = "field_70165_t";
    private static final String F_POSY = "field_70163_u";
    private static final String F_POSZ = "field_70161_v";
    private static final String M_GETHEALTH = "func_110143_aJ";
    private static final String F_OPENCONTAINER = "field_71070_bA";
    private static final String F_WINDOWID = "field_75152_c";
    private static final String F_SLOTS = "field_75151_b";
    private static final String F_MAININV = "field_70462_a";

    private static Class<?> cls(String name) throws Exception {
        return Class.forName(name);
    }

    // Registry id of the block at xyz in the CLIENT world, e.g. minecraft:stone.
    static JsonObject block(final int x, final int y, final int z) throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            @SuppressWarnings({"unchecked", "rawtypes"})
            public JsonObject call() throws Exception {
                Object mc = Mc.minecraft();
                Object world = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71441_e");
                if (world == null) {
                    return SocketServer.err("no world");
                }
                Class<?> posClass = cls("net.minecraft.util.math.BlockPos");
                Object pos = posClass.getConstructor(int.class, int.class, int.class)
                    .newInstance(x, y, z);
                Object state = world.getClass().getMethod("func_180495_p", posClass).invoke(world, pos);
                Object block = state.getClass().getMethod("func_177230_c").invoke(state);
                Object rl = block.getClass().getMethod("getRegistryName").invoke(block);
                JsonObject o = SocketServer.ok();
                o.addProperty("id", String.valueOf(rl));
                return o;
            }
        }, 15_000L);
    }

    // Click the first button whose label contains the given text on the
    // current GuiScreen (e.g. "Respawn" on GuiGameOver, or "Yes"/"No" on GuiConfirmation).
    static JsonObject guibtn(final String label) throws Exception {
        Object liveScreen = Mc.currentScreenSafe();
        if (liveScreen != null) {
            try {
                Class<?> notifCls = Class.forName("net.minecraftforge.fml.client.GuiNotification");
                if (notifCls.isInstance(liveScreen)) {
                    return clickModalNotificationButton(liveScreen, label);
                }
            } catch (ClassNotFoundException ignored) {
            }
        }
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            @SuppressWarnings({"unchecked", "rawtypes"})
            public JsonObject call() throws Exception {
                Object mc = Mc.minecraft();
                Object screen = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71462_r");
                if (screen == null) {
                    return SocketServer.err("no screen");
                }
                Class<?> guiScreen = cls("net.minecraft.client.gui.GuiScreen");
                Class<?> guiButton = cls("net.minecraft.client.gui.GuiButton");
                List<Object> buttons = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) guiScreen, screen, "field_146292_n");
                for (Object b : buttons) {
                    String text = (String) ObfuscationReflectionHelper.getPrivateValue(
                        (Class) guiButton, b, "field_146126_j");
                    if (text != null && text.contains(label)) {
                        Method action = guiScreen.getDeclaredMethod("func_146284_a", guiButton);
                        action.setAccessible(true);
                        action.invoke(screen, b);
                        JsonObject o = SocketServer.ok();
                        o.addProperty("screen", screen.getClass().getName());
                        o.addProperty("clicked", text);
                        return o;
                    }
                }
                return SocketServer.err("no button: " + label);
            }
        }, 15_000L);
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static synchronized JsonObject clickModalNotificationButton(Object screen, String label) throws Exception {
        if (screen == Telemetry.dismissedModalScreen) {
            return SocketServer.err("modal already dismissed");
        }
        Class<?> guiScreen = cls("net.minecraft.client.gui.GuiScreen");
        Class<?> guiButton = cls("net.minecraft.client.gui.GuiButton");
        List<Object> buttons = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
            (Class) guiScreen, screen, "field_146292_n");
        if (buttons == null) {
            return SocketServer.err("no buttons on modal");
        }
        Object hit = null;
        String hitText = null;
        for (int i = 0; i < buttons.size(); i++) {
            Object b = buttons.get(i);
            String text = (String) ObfuscationReflectionHelper.getPrivateValue(
                (Class) guiButton, b, "field_146126_j");
            if (text != null && text.contains(label)) {
                hit = b;
                hitText = text;
                break;
            }
        }
        if (hit == null) {
            return SocketServer.err("no button: " + label);
        }
        int id = ((Number) ObfuscationReflectionHelper.getPrivateValue(
            (Class) guiButton, hit, "field_146127_k")).intValue();
        Object query = Telemetry.extractQuery(screen);
        if (query == null) {
            return SocketServer.err("cannot extract StartupQuery from modal");
        }
        try {
            Class<?> confirmCls = Class.forName("net.minecraftforge.fml.client.GuiConfirmation");
            if (confirmCls.isInstance(screen)) {
                query.getClass().getMethod("setResult", boolean.class).invoke(query, Boolean.valueOf(id == 0));
            }
        } catch (ClassNotFoundException ignored) {
        }
        Telemetry.dismissedModalScreen = screen;
        query.getClass().getMethod("finish").invoke(query);
        Telemetry.lastModalNotice = null;
        JsonObject o = SocketServer.ok();
        o.addProperty("screen", screen.getClass().getName());
        o.addProperty("clicked", hitText);
        o.addProperty("modal", true);
        return o;
    }

    // Declared method names+param types of any class (runtime API probe).
    // Pure reflection: no game state, runs on the socket thread.
    static JsonObject methods(String className) throws Exception {
        Class<?> c = Class.forName(className);
        JsonObject o = SocketServer.ok();
        JsonArray arr = new JsonArray();
        Class<?> walk = c;
        while (walk != null) {
            java.lang.reflect.Method[] ms = walk.getDeclaredMethods();
            for (int i = 0; i < ms.length; i++) {
                StringBuilder sig = new StringBuilder(ms[i].getName()).append('(');
                Class<?>[] ps = ms[i].getParameterTypes();
                for (int j = 0; j < ps.length; j++) {
                    if (j > 0) {
                        sig.append(',');
                    }
                    sig.append(ps[j].getSimpleName());
                }
                arr.add(sig.append(')').toString());
            }
            walk = walk.getSuperclass();
        }
        o.add("methods", arr);
        return o;
    }

    // Declared field names+types of any class (runtime SRG names).
    // Pure reflection: no game state, runs on the socket thread.
    static JsonObject fields(String className) throws Exception {
        Class<?> c = Class.forName(className);
        JsonObject o = SocketServer.ok();
        JsonArray arr = new JsonArray();
        Class<?> walk = c;
        while (walk != null) {
            java.lang.reflect.Field[] fs = walk.getDeclaredFields();
            for (int i = 0; i < fs.length; i++) {
                arr.add(fs[i].getName() + ":" + fs[i].getType().getSimpleName());
            }
            walk = walk.getSuperclass();
        }
        o.add("fields", arr);
        return o;
    }

    // First of two class names that loads (dual org.lwjgl/org.lwjglx:
    // lwjglxx compat registers under both prefixes depending on the pack).
    static Class<?> inputClass(String a, String b) throws Exception {
        try {
            return cls(a);
        } catch (ClassNotFoundException e) {
            return cls(b);
        }
    }

    private static boolean isMovementKeyCode(int code) {
        try {
            Object mc = Mc.minecraft();
            Object gs = ObfuscationReflectionHelper.getPrivateValue(
                (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71474_y");
            Class<?> gsCls = cls("net.minecraft.client.settings.GameSettings");
            Class<?> kbCls = cls("net.minecraft.client.settings.KeyBinding");
            String[] fields = new String[] {
                "field_74351_w", // keyBindForward
                "field_74368_y", // keyBindBack
                "field_74370_x", // keyBindLeft
                "field_74366_z", // keyBindRight
                "field_151444_V" // keyBindSprint
            };
            for (String f : fields) {
                Object bind = ObfuscationReflectionHelper.getPrivateValue((Class) gsCls, gs, f);
                int kc = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) kbCls, bind, "field_74512_d")).intValue();
                if (kc == code) {
                    return true;
                }
            }
        } catch (Throwable ignored) {
        }
        return false;
    }

    static void releaseRawKeyOnClientThread(int code) {
        try {
            Class<?> kb = cls("net.minecraft.client.settings.KeyBinding");
            kb.getMethod("func_74510_a", int.class, boolean.class).invoke(null, code, false);
            Object mc = Mc.minecraft();
            Object gs = ObfuscationReflectionHelper.getPrivateValue(
                (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71474_y");
            Object[] binds = (Object[]) ObfuscationReflectionHelper.getPrivateValue(
                (Class) cls("net.minecraft.client.settings.GameSettings"), gs, "field_74324_K");
            for (int i = 0; i < binds.length; i++) {
                int kc = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) kb, binds[i], "field_74512_d")).intValue();
                if (kc == code) {
                    ObfuscationReflectionHelper.setPrivateValue(
                        (Class) kb, binds[i], Boolean.FALSE, "field_74513_e");
                    ObfuscationReflectionHelper.setPrivateValue(
                        (Class) kb, binds[i], Integer.valueOf(0), "field_151474_i");
                    break;
                }
            }
            if (code >= 0) {
                Class<?> lwjgl = inputClass("org.lwjgl.input.Keyboard", "org.lwjglx.input.Keyboard");
                lwjgl.getMethod("addKeyEvent", int.class, boolean.class).invoke(null, code, false);
            }
        } catch (Throwable ignored) {
        }
    }

    static void releaseMouseButtonOnClientThread(int button) {
        try {
            Class<?> mouse = inputClass("org.lwjgl.input.Mouse", "org.lwjglx.input.Mouse");
            try {
                Method add = mouse.getDeclaredMethod("addButtonEvent", int.class, boolean.class);
                add.setAccessible(true);
                add.invoke(null, button, false);
            } catch (NoSuchMethodException e) {
                java.lang.reflect.Field fb = mouse.getDeclaredField("buttons");
                fb.setAccessible(true);
                java.nio.ByteBuffer buf = (java.nio.ByteBuffer) fb.get(null);
                buf.put(button, (byte) 0);
            }
        } catch (Throwable ignored) {
        }
    }

    // Raw held key at LWJGL code level (17 = W): one-shot setKeyBindState
    // plus a client-tick hold (RawHold) so the press survives to movement.
    // Down-edge also sets pressed/pressTime on the binding instance itself
    // (vanilla onTick equivalent): press-edge actions (E, T, digits) need
    // pressTime, which setKeyBindState alone never touches.
    static JsonObject rawkey(final int code, final boolean down) throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            @SuppressWarnings({"unchecked", "rawtypes"})
            public JsonObject call() throws Exception {
                Class<?> kb = cls("net.minecraft.client.settings.KeyBinding");
                Method m = kb.getMethod("func_74510_a", int.class, boolean.class);
                m.invoke(null, code, down);
                RawHold.set(code, down);
                String edge = "none";
                // Down-edge sets pressed/pressTime on the binding instance
                // (vanilla onTick equivalent); up-edge clears pressed again.
                // Both go through the keyBindings array directly because the
                // static KeyBinding map misses our codes (map:miss) and the
                // one-shot setKeyBindState alone never touches them.
                try {
                    Class<?> kbCls = kb;
                    String arrHit = "miss";
                    try {
                        Object mc = Mc.minecraft();
                        Object gs = ObfuscationReflectionHelper.getPrivateValue(
                            (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71474_y");
                        // keyBindings array is field_74324_K (NOT field_151456_ac).
                        Object[] binds = (Object[]) ObfuscationReflectionHelper.getPrivateValue(
                            (Class) cls("net.minecraft.client.settings.GameSettings"),
                            gs, "field_74324_K");
                        for (int i = 0; i < binds.length; i++) {
                            // keyCode=field_74512_d, pressTime=field_151474_i
                            // (field_151472_e is keyCodeDefault, not the live code).
                            int kc = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                                (Class) kbCls, binds[i], "field_74512_d")).intValue();
                            if (kc == code) {
                                ObfuscationReflectionHelper.setPrivateValue(
                                    (Class) kbCls, binds[i],
                                    Boolean.valueOf(down), "field_74513_e");
                                if (down) {
                                    int pt = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                                        (Class) kbCls, binds[i], "field_151474_i")).intValue();
                                    ObfuscationReflectionHelper.setPrivateValue(
                                        (Class) kbCls, binds[i],
                                        Integer.valueOf(pt + 1), "field_151474_i");
                                } else {
                                    // No phantom isPressed() after release:
                                    // unconsumed pressTime would fire once.
                                    ObfuscationReflectionHelper.setPrivateValue(
                                        (Class) kbCls, binds[i],
                                        Integer.valueOf(0), "field_151474_i");
                                }
                                arrHit = down ? "hit" : "cleared";
                                break;
                            }
                        }
                    } catch (Exception e) {
                        arrHit = "err:" + e.getMessage();
                    }
                    edge = "array:" + arrHit;
                } catch (Exception e) {
                    edge = "err:" + e.getMessage();
                }
                JsonObject o = SocketServer.ok();
                o.addProperty("held", RawHold.count());
                o.addProperty("edge", edge);
                String via = "none";
                try {
                    Class<?> lwjgl = inputClass(
                        "org.lwjgl.input.Keyboard", "org.lwjglx.input.Keyboard");
                    Method addKey = lwjgl.getMethod(
                        "addKeyEvent", int.class, boolean.class);
                    addKey.invoke(null, code, down);
                    via = lwjgl.getName() + ":keyevent";
                } catch (Exception e) {
                    via = "err:" + e.getMessage();
                }
                o.addProperty("via", via);
                if (down && BaritoneBridge.isLoaded() && "none".equals(Mc.screenNameSafe())
                    && isMovementKeyCode(code)) {
                    o.addProperty("hint",
                        "Use Baritone via /goto <x> <y> <z> (or /thisway, /axis, /tunnel) instead of raw movement keys.");
                }
                return o;
            }
        }, 15_000L);
    }

    // Inject a look delta into the LIVE Mouse accumulators. Direct dx/dy
    // field writes land in the inert twin when two Mouse copies coexist
    // (org.lwjgl vs org.lwjglx): buttons/absolute moves work because they
    // go through the event path. So deltas go through addMoveEvent too:
    // dx_acc += xArg*scale - latestX, therefore xArg = (latestX + dx)/scale
    // (and mirrored for Y with the display-height flip). Direct field add
    // survives only as fallback.
    static String lookDeltaInject(Class<?> mouse, float dx, float dy) throws Exception {
        String via = mouse.getName() + ":event";
        try {
            java.lang.reflect.Field lx = mouse.getDeclaredField("latestX");
            lx.setAccessible(true);
            java.lang.reflect.Field ly = mouse.getDeclaredField("latestY");
            ly.setAccessible(true);
            float scale = 1.0f;
            int dispH = 0;
            try {
                String pkg = mouse.getName().substring(0, mouse.getName().lastIndexOf(".input.Mouse"));
                Class<?> disp = Class.forName(pkg + ".opengl.Display");
                scale = ((Number) disp.getMethod("getPixelScaleFactor").invoke(null)).floatValue();
                dispH = ((Number) disp.getMethod("getHeight").invoke(null)).intValue();
                if (scale <= 0.0f) {
                    scale = 1.0f;
                }
            } catch (Exception e) {
                scale = 1.0f;
            }
            if (dispH <= 0) {
                throw new NoSuchMethodException("no display height");
            }
            double xArg = (lx.getInt(null) + dx) / scale;
            double yArg = (dispH - ly.getInt(null) - dy) / scale;
            Method add = mouse.getDeclaredMethod(
                "addMoveEvent", double.class, double.class);
            add.setAccessible(true);
            add.invoke(null, xArg, yArg);
        } catch (Exception e) {
            java.lang.reflect.Field fx = mouse.getDeclaredField("dx");
            fx.setAccessible(true);
            fx.setInt(null, fx.getInt(null) + (int) dx);
            java.lang.reflect.Field fy = mouse.getDeclaredField("dy");
            fy.setAccessible(true);
            fy.setInt(null, fy.getInt(null) + (int) dy);
            via = mouse.getName() + ":buffer";
        }
        return via;
    }

    // Dump the currently open container: windowId + every slot.
    // (Sorter work reads chest contents through this; inv covers only the
    // player inventory.) Null per empty slot, else id/n/dmg.
    static JsonObject winv() throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            @SuppressWarnings({"unchecked", "rawtypes"})
            public JsonObject call() throws Exception {
                Object p = Mc.player();
                Object container = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.EntityPlayer"), p, F_OPENCONTAINER);
                int windowId = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.inventory.Container"), container, F_WINDOWID)).intValue();
                List<Object> slots = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.inventory.Container"), container, F_SLOTS);
                JsonObject o = SocketServer.ok();
                o.addProperty("windowId", windowId);
                JsonArray arr = new JsonArray();
                for (int i = 0; i < slots.size(); i++) {
                    Object slot = slots.get(i);
                    Method getStack = slot.getClass().getMethod("func_75211_c");
                    Object stack = getStack.invoke(slot);
                    arr.add(slotJson(stack));
                }
                o.add("slots", arr);
                return o;
            }
        }, 15_000L);
    }

    // Screenshot of the game window: vanilla saveScreenshot into
    // screenshots/, then the newest PNG as base64. Big reply (~0.5 MB),
    // localhost only. Proves visuals (cursor, GUI) without looking.
    static JsonObject shot() throws Exception {
        return shot(false);
    }

    static JsonObject shot(final boolean tempOnly) throws Exception {
        if (tempOnly) {
            String path = Telemetry.requestScreenshot(true);
            boolean minimized = Telemetry.isMinimized();
            JsonObject o = SocketServer.ok();
            o.addProperty("minimized", minimized);
            if (path != null) {
                o.addProperty("path", path);
            } else {
                o.add("path", JsonNull.INSTANCE);
            }
            return o;
        }
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            @SuppressWarnings({"unchecked", "rawtypes"})
            public JsonObject call() throws Exception {
                Object mc = Mc.minecraft();
                Class<?> mcClass = cls("net.minecraft.client.Minecraft");
                Object fb = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) mcClass, mc, "field_147124_at");
                java.io.File gameDir = (java.io.File) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) mcClass, mc, "field_71412_D");
                int w = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) mcClass, mc, "field_71443_c")).intValue();
                int h = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) mcClass, mc, "field_71440_d")).intValue();
                Method save = null;
                for (Method m : cls("net.minecraft.util.ScreenShotHelper").getMethods()) {
                    if (m.getName().equals("func_148260_a")
                        && m.getParameterTypes().length == 4) {
                        save = m;
                        break;
                    }
                }
                if (save == null) {
                    return SocketServer.err("no saveScreenshot");
                }
                save.invoke(null, gameDir, w, h, fb);
                java.io.File dir = new java.io.File(gameDir, "screenshots");
                java.io.File[] pngs = dir.listFiles(new java.io.FilenameFilter() {
                    @Override
                    public boolean accept(java.io.File d, String n) {
                        return n.endsWith(".png");
                    }
                });
                if (pngs == null || pngs.length == 0) {
                    return SocketServer.err("no png");
                }
                java.io.File newest = pngs[0];
                for (int i = 1; i < pngs.length; i++) {
                    if (pngs[i].lastModified() > newest.lastModified()) {
                        newest = pngs[i];
                    }
                }
                byte[] bytes = java.nio.file.Files.readAllBytes(newest.toPath());
                String b64 = java.util.Base64.getEncoder().encodeToString(bytes);
                JsonObject o = SocketServer.ok();
                o.addProperty("file", newest.getName());
                o.addProperty("n", bytes.length);
                o.addProperty("png", b64);
                return o;
            }
        }, 15_000L);
    }

    // All Item.REGISTRY keys (e.g. minecraft:stone). Tries the vanilla
    // static field first (SRG field_150901_e), falls back to
    // ForgeRegistries.ITEMS (same content, stable Forge name).
    static JsonObject regdump() throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            @SuppressWarnings({"unchecked", "rawtypes"})
            public JsonObject call() throws Exception {
                Object registry = null;
                try {
                    registry = cls("net.minecraft.item.Item").getField("field_150901_e").get(null);
                } catch (Exception e) {
                    Object fr = cls("net.minecraftforge.registries.ForgeRegistries")
                        .getField("ITEMS").get(null);
                    registry = fr;
                }
                Method keys = null;
                for (Method m : registry.getClass().getMethods()) {
                    if ((m.getName().equals("func_148742_b") || m.getName().equals("getKeys"))
                        && m.getParameterTypes().length == 0) {
                        keys = m;
                        break;
                    }
                }
                if (keys == null) {
                    return SocketServer.err("no getKeys");
                }
                keys.setAccessible(true);
                java.util.Set<Object> set = (java.util.Set<Object>) keys.invoke(registry);
                java.util.List<String> ids = new java.util.ArrayList<String>(set.size());
                for (Object k : set) {
                    ids.add(String.valueOf(k));
                }
                java.util.Collections.sort(ids);
                JsonObject o = SocketServer.ok();
                o.addProperty("count", ids.size());
                JsonArray arr = new JsonArray();
                for (int i = 0; i < ids.size(); i++) {
                    arr.add(ids.get(i));
                }
                o.add("ids", arr);
                return o;
            }
        }, 15_000L);
    }

    // Display name of player-inventory slot 0-35 (getDisplayName).
    static JsonObject stackname(final int slot) throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            @SuppressWarnings({"unchecked", "rawtypes"})
            public JsonObject call() throws Exception {
                Object p = Mc.player();
                Object invPlayer = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.EntityPlayer"), p, "field_71071_by");
                List<Object> main = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.entity.player.InventoryPlayer"), invPlayer, F_MAININV);
                if (slot < 0 || slot >= main.size()) {
                    return SocketServer.err("bad slot");
                }
                Object stack = main.get(slot);
                Method empty = stack.getClass().getMethod(M_ISEMPTY);
                if ((Boolean) empty.invoke(stack)) {
                    return SocketServer.err("empty");
                }
                Method getItem = stack.getClass().getMethod(M_GETITEM);
                Object item = getItem.invoke(stack);
                Object rl = item.getClass().getMethod("getRegistryName").invoke(item);
                Method count = stack.getClass().getMethod(M_COUNT);
                int n = ((Number) count.invoke(stack)).intValue();
                Method dn = stack.getClass().getMethod("func_82833_r");
                String name = String.valueOf(dn.invoke(stack));
                JsonObject o = SocketServer.ok();
                o.addProperty("id", String.valueOf(rl));
                o.addProperty("name", name);
                o.addProperty("n", n);
                return o;
            }
        }, 15_000L);
    }

    // Bot cursor: virtual position in scaled GUI coords (y-down), shown as
    // a magenta crosshair. Never touches the OS mouse: hover/click steer
    // vanilla's Mouse position through addMoveEvent for a few ticks.
    static JsonObject cursor(final int x, final int y) throws Exception {
        int[] s = CursorBot.scaled();
        CursorBot.sx = Math.max(0, Math.min(s[0] - 1, x));
        CursorBot.sy = Math.max(0, Math.min(s[1] - 1, y));
        CursorBot.visible = true;
        return CursorBot.stateJson();
    }

    static JsonObject cursordelta(final int dx, final int dy) throws Exception {
        int[] s = CursorBot.scaled();
        if (CursorBot.sx < 0 || CursorBot.sy < 0) {
            CursorBot.sx = s[0] / 2;
            CursorBot.sy = s[1] / 2;
        }
        return cursor(CursorBot.sx + dx, CursorBot.sy + dy);
    }

    static JsonObject cursoroff() throws Exception {
        CursorBot.visible = false;
        CursorBot.hoverTicks = 0;
        return CursorBot.stateJson();
    }

    static JsonObject cursorhover(final int ticks) throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                CursorBot.hoverTicks = ticks <= 0 ? 10 : ticks;
                CursorBot.moveNow();
                return CursorBot.stateJson();
            }
        }, 15_000L);
    }

    static JsonObject cursorclick(final int button) throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                CursorBot.moveNow();
                if (CursorBot.hoverTicks < 8) {
                    CursorBot.hoverTicks = 8;
                }
                RawHold.pressAfter(button, 2);
                RawHold.releaseAfter(button, 6);
                return CursorBot.stateJson();
            }
        }, 15_000L);
    }

    static JsonObject cursorstate() throws Exception {
        return CursorBot.stateJson();
    }

    // What the open GuiContainer sees under the CURRENT vanilla Mouse
    // position (proves a virtual hover landed: arm cursorhover, wait a
    // tick or two, read). Non-container screens report screen+null slot.
    static JsonObject cursorslot() throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            @SuppressWarnings({"unchecked", "rawtypes"})
            public JsonObject call() throws Exception {
                Object mc = Mc.minecraft();
                Object screen = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71462_r");
                if (screen == null) {
                    return SocketServer.err("no screen");
                }
                Class<?> gc = cls("net.minecraft.client.gui.inventory.GuiContainer");
                if (!gc.isInstance(screen)) {
                    JsonObject o = SocketServer.ok();
                    o.add("slot", JsonNull.INSTANCE);
                    o.addProperty("screen", screen.getClass().getName());
                    return o;
                }
                Object slot = screen.getClass().getMethod("getSlotUnderMouse").invoke(screen);
                if (slot == null) {
                    JsonObject o = SocketServer.ok();
                    o.add("slot", JsonNull.INSTANCE);
                    return o;
                }
                int num = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.inventory.Slot"),
                    slot, "field_75222_d")).intValue();
                JsonObject o = SocketServer.ok();
                o.addProperty("slot", num);
                try {
                    int spx = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                        (Class) cls("net.minecraft.inventory.Slot"),
                        slot, "field_75223_e")).intValue();
                    int spy = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                        (Class) cls("net.minecraft.inventory.Slot"),
                        slot, "field_75221_f")).intValue();
                    int gl = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                        (Class) gc, screen, "field_147003_i")).intValue();
                    int gt = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                        (Class) gc, screen, "field_147009_r")).intValue();
                    o.addProperty("x", gl + spx);
                    o.addProperty("y", gt + spy);
                } catch (Exception e) {
                    // rect stays absent; slot number is the payload.
                }
                return o;
            }
        }, 15_000L);
    }

    // Close any open GuiScreen (displayGuiScreen(null)). Test hermeticity:
    // movement/clicks need screen none, chest/inventory tests leave one open.
    // Also closes the server-side container (player.closeScreen) so a chest
    // GuiChest does not linger open server-side after a display-null only.
    static JsonObject close() throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Object mc = Mc.minecraft();
                try {
                    Object p = Mc.player();
                    p.getClass().getMethod("func_71053_j").invoke(p);
                } catch (Exception ignored) {
                }
                Method m = mc.getClass().getMethod("func_147108_a",
                    cls("net.minecraft.client.gui.GuiScreen"));
                m.invoke(mc, new Object[] {null});
                JsonObject o = SocketServer.ok();
                o.addProperty("screen", Mc.screenName());
                return o;
            }
        }, 15_000L);
    }

    // GUI key event via the Keyboard queue: GuiScreen.keyTyped reads
    // Keyboard.getEventKey/Character, NOT KeyBinding state — so rawkey can
    // never press Esc/E in a GUI. addKeyEvent(key, state) feeds that queue.
    static JsonObject keybd(final int code, final boolean down) throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Class<?> kb = inputClass(
                    "org.lwjgl.input.Keyboard", "org.lwjglx.input.Keyboard");
                Method m = kb.getMethod("addKeyEvent", int.class, boolean.class);
                m.invoke(null, code, down);
                JsonObject o = SocketServer.ok();
                o.addProperty("via", kb.getName());
                return o;
            }
        }, 15_000L);
    }

    // Situational awareness: motion vector + air gap below feet + ground id.
    // dy = air blocks between feet block and first solid (1 = standing).
    // ground = "void" when nothing solid down to y=0.
    static JsonObject trace() throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            @SuppressWarnings({"unchecked", "rawtypes"})
            public JsonObject call() throws Exception {
                Object p = Mc.player();
                double x = Mc.d(p, "field_70165_t");
                double y = Mc.d(p, "field_70163_u");
                double z = Mc.d(p, "field_70161_v");
                double mx = Mc.d(p, "field_70159_w");
                double my = Mc.d(p, "field_70181_x");
                double mz = Mc.d(p, "field_70179_y");
                String ground = "void";
                int dy = -1;
                Object mc = Mc.minecraft();
                Object world = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71441_e");
                Class<?> posClass = null;
                if (world != null) {
                    posClass = cls("net.minecraft.util.math.BlockPos");
                    java.lang.reflect.Constructor<?> ctor =
                        posClass.getConstructor(int.class, int.class, int.class);
                    Method isAir = null;
                    Method[] ms = world.getClass().getMethods();
                    for (int i = 0; i < ms.length; i++) {
                        // isAirBlock(BlockPos) — NOT func_175697_a (wrong fn,
                        // always-true: every trace reported void).
                        if (ms[i].getName().equals("func_175623_d")
                            && ms[i].getParameterTypes().length == 1) {
                            isAir = ms[i];
                            break;
                        }
                    }
                    if (isAir != null) {
                        int bx = (int) Math.floor(x);
                        int bz = (int) Math.floor(z);
                        int feet = (int) Math.floor(y);
                        for (int yy = feet; yy >= 0; yy--) {
                            Object bp = ctor.newInstance(bx, yy, bz);
                            boolean air = ((Boolean) isAir.invoke(world, bp)).booleanValue();
                            if (!air) {
                                dy = feet - yy;
                                Object state = world.getClass().getMethod(
                                    "func_180495_p", posClass).invoke(world, bp);
                                Object block = state.getClass().getMethod(
                                    "func_177230_c").invoke(state);
                                Object rl = block.getClass().getMethod(
                                    "getRegistryName").invoke(block);
                                ground = String.valueOf(rl);
                                break;
                            }
                        }
                    }
                }
                // Aim check for the raw open path: where the head points and
                // what vanilla raycast (objectMouseOver) actually hovers.
                float yaw = 0.0f;
                float pitch = 0.0f;
                String hover = "none";
                try {
                    yaw = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                        (Class) Mc.entityClass(), p, F_YAW)).floatValue();
                    pitch = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                        (Class) Mc.entityClass(), p, F_PITCH)).floatValue();
                    // Deterministic crosshair raycast (own code, no renderer):
                    // eye -> eye + look * 4.5 through World.rayTraceBlocks.
                    // Vanilla's objectMouseOver goes null/stale whenever the
                    // unfocused renderer idles, so it can't be trusted here.
                    // (The click queue still refreshes the vanilla field too,
                    // because rightClickMouse itself reads it.)
                    if (world != null && posClass != null) {
                        try {
                            Class<?> vecClass = cls("net.minecraft.util.math.Vec3d");
                            Object eye = p.getClass().getMethod(
                                "func_174824_e", float.class).invoke(p, 1.0f);
                            Object look = p.getClass().getMethod(
                                "func_70676_i", float.class).invoke(p, 1.0f);
                            double ex = vecClass.getField("field_72450_a").getDouble(eye);
                            double ey = vecClass.getField("field_72448_b").getDouble(eye);
                            double ez = vecClass.getField("field_72449_c").getDouble(eye);
                            double lx = vecClass.getField("field_72450_a").getDouble(look);
                            double ly = vecClass.getField("field_72448_b").getDouble(look);
                            double lz = vecClass.getField("field_72449_c").getDouble(look);
                            java.lang.reflect.Constructor<?> vctor = vecClass.getConstructor(
                                double.class, double.class, double.class);
                            Object end = vctor.newInstance(
                                ex + lx * 4.5, ey + ly * 4.5, ez + lz * 4.5);
                            Method ray = null;
                            for (Method m : world.getClass().getMethods()) {
                                Class<?>[] ps = m.getParameterTypes();
                                if (ps.length == 5
                                    && ps[0] == vecClass && ps[1] == vecClass
                                    && ps[2] == boolean.class
                                    && m.getReturnType() != void.class) {
                                    // Prefer the classic raycast; any
                                    // (Vec3d,Vec3d,boolean,boolean,boolean)
                                    // overload will do.
                                    if (m.getName().equals("func_147447_a")) {
                                        ray = m;
                                        break;
                                    }
                                    if (ray == null) {
                                        ray = m;
                                    }
                                }
                            }
                            if (ray != null) {
                                Object hit = ray.invoke(world, eye, end,
                                    false, false, false);
                                if (hit != null) {
                                    Object type = hit.getClass()
                                        .getField("field_72313_a").get(hit);
                                    String ts = String.valueOf(type);
                                    if (ts.contains("BLOCK")) {
                                        Object bp = hit.getClass().getMethod(
                                            "func_178782_a").invoke(hit);
                                        Object state = world.getClass().getMethod(
                                            "func_180495_p", posClass).invoke(world, bp);
                                        Object block = state.getClass().getMethod(
                                            "func_177230_c").invoke(state);
                                        Object rl = block.getClass().getMethod(
                                            "getRegistryName").invoke(block);
                                        hover = "BLOCK " + bp + " " + rl;
                                    } else {
                                        hover = ts;
                                    }
                                } else {
                                    hover = "MISS";
                                }
                            }
                        } catch (Exception ignored2) {
                            hover = "ERR:" + String.valueOf(ignored2);
                        }
                    }
                } catch (Exception ignored) {
                }
                JsonObject o = SocketServer.ok();
                o.addProperty("mx", mx);
                o.addProperty("my", my);
                o.addProperty("mz", mz);
                o.addProperty("dy", dy);
                o.addProperty("ground", ground);
                o.addProperty("yaw", yaw);
                o.addProperty("pitch", pitch);
                o.addProperty("hover", hover);
                return o;
            }
        }, 15_000L);
    }

    // Drain raw Mouse events (up to 8): proves whether injected button
    // events reach the vanilla Mouse.next() queue. [] = nothing pending.
    // Disable pause-on-focus-loss (GameSettings.field_82881_y, the F3+P
    // flag): an unfocused window reopens GuiIngameMenu within a tick of
    // every close, which eats movement and clicks. Headless-test staple.
    static JsonObject nopause() throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            @SuppressWarnings({"unchecked", "rawtypes"})
            public JsonObject call() throws Exception {
                Object mc = Mc.minecraft();
                Object gs = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71474_y");
                ObfuscationReflectionHelper.setPrivateValue(
                    (Class) cls("net.minecraft.client.settings.GameSettings"),
                    gs, Boolean.FALSE, "field_82881_y");
                JsonObject o = SocketServer.ok();
                o.addProperty("pauseOnLostFocus", false);
                return o;
            }
        }, 15_000L);
    }

    // Run a server command on the integrated-server thread and capture what
    // it tells the sender (e.g. /time query daytime -> "The time is 123").
    // Sender is a Proxy over ICommandSender (runtime-loaded, so no
    // compile-time MC interface): dispatch is by signature, never by SRG
    // name — the only SRG string is getUnformattedText, with fallbacks.
    static JsonObject cmd(final String text) throws Exception {
        return cmd(text, 60_000L);
    }

    static JsonObject cmd(final String text, final long rawTimeoutMs) throws Exception {
        final String stripped = (text == null ? "" : text).trim();
        final String command = stripped.startsWith("/") ? stripped.substring(1).trim() : stripped;
        if (command.isEmpty()) {
            return SocketServer.err("empty command");
        }
        String[] split = command.split("\\s+", 2);
        final String verb = split[0].toLowerCase(java.util.Locale.ROOT);
        final String rest = split.length > 1 ? split[1].trim() : "";

        if ("b".equals(verb) || "baritone".equals(verb)) {
            return BaritoneBridge.execute(rest.isEmpty() ? "modified" : rest);
        }

        Object mc = Mc.minecraft();
        final Object server = integratedServer(mc);
        if (server == null && !Mc.isInWorldSafe()) {
            return SocketServer.err("no world");
        }
        final boolean baritoneLoaded = BaritoneBridge.isLoaded();
        if (baritoneLoaded && BaritoneBridge.hasCommand(verb)) {
            if ("stop".equals(verb) || server == null || !serverHasCommand(server, verb)) {
                return BaritoneBridge.execute(command);
            }
        } else if (!baritoneLoaded && BaritoneBridge.isKnownBaritoneVerb(verb)) {
            if ("stop".equals(verb) || server == null || !serverHasCommand(server, verb)) {
                return BaritoneBridge.execute(command);
            }
        }

        if (server == null) {
            return SocketServer.err("no world");
        }
        final StringBuffer out = new StringBuffer();
        long timeoutMs = rawTimeoutMs <= 0 ? 60_000L : Math.max(1000L, Math.min(300_000L, rawTimeoutMs));
        int result = Mc.syncServer(server, new Callable<Integer>() {
            @Override
            public Integer call() throws Exception {
                Object mgr = commandManager(server);
                java.lang.reflect.Method exec = null;
                Class<?> senderIf = cls("net.minecraft.command.ICommandSender");
                for (java.lang.reflect.Method m : mgr.getClass().getMethods()) {
                    Class<?>[] p = m.getParameterTypes();
                    if (p.length == 2 && p[0] == senderIf && p[1] == String.class) {
                        exec = m;
                        break;
                    }
                }
                if (exec == null) {
                    throw new IllegalStateException("no executeCommand");
                }
                Object sender = captureSender(senderIf, server, out);
                return (Integer) exec.invoke(mgr, sender, command);
            }
        }, timeoutMs).intValue();
        boolean ok = result > 0;
        String s = out.toString();
        if (s.endsWith("\n")) {
            s = s.substring(0, s.length() - 1);
        }
        JsonObject o = SocketServer.ok();
        o.addProperty("engine", "server");
        o.addProperty("success", result);
        o.addProperty("output", s);
        if (!ok) {
            o.addProperty("ok", false);
        }
        return o;
    }

    @SuppressWarnings("unchecked")
    private static boolean serverHasCommand(final Object server, final String verb) throws Exception {
        return Boolean.TRUE.equals(Mc.syncServer(server, new Callable<Boolean>() {
            @Override
            public Boolean call() throws Exception {
                Object mgr = commandManager(server);
                java.util.Map<String, ?> map = (java.util.Map<String, ?>) mgr.getClass()
                    .getMethod("func_71555_a").invoke(mgr);
                return Boolean.valueOf(map != null && map.containsKey(verb));
            }
        }, 5000L));
    }

    private static Object integratedServer(Object mc) throws Exception {
        for (java.lang.reflect.Method m : mc.getClass().getMethods()) {
            if (m.getParameterTypes().length == 0
                && m.getReturnType().getName()
                    .equals("net.minecraft.server.integrated.IntegratedServer")) {
                return m.invoke(mc);
            }
        }
        return null;
    }

    private static Object commandManager(Object server) throws Exception {
        for (java.lang.reflect.Method m : server.getClass().getMethods()) {
            if (m.getParameterTypes().length == 0
                && m.getReturnType().getName()
                    .equals("net.minecraft.command.ICommandManager")) {
                return m.invoke(server);
            }
        }
        throw new IllegalStateException("no getCommandManager");
    }

    private static Object textComponent(String s) throws Exception {
        return cls("net.minecraft.util.text.TextComponentString")
            .getConstructor(String.class).newInstance(s);
    }

    static String unformatted(Object comp) {
        try {
            try {
                // getUnformattedText (stable_39); plain text, no section signs.
                return String.valueOf(comp.getClass()
                    .getMethod("func_150260_c").invoke(comp));
            } catch (Exception e) {
                // getFormattedText fallback (may carry section-sign codes).
                return String.valueOf(comp.getClass()
                    .getMethod("func_150254_d").invoke(comp));
            }
        } catch (Exception e) {
            return String.valueOf(comp);
        }
    }

    private static int[] serverPlayerBlock(Object server) {
        try {
            Object sp = Mc.serverPlayer(server);
            if (sp != null) {
                return new int[] {
                    (int) Math.floor(Mc.d(sp, F_POSX)),
                    (int) Math.floor(Mc.d(sp, F_POSY)),
                    (int) Math.floor(Mc.d(sp, F_POSZ))};
            }
        } catch (Exception ignored) {
        }
        return new int[] {0, 0, 0};
    }

    private static Object serverPlayerBlockPos(Object server) {
        int[] b = serverPlayerBlock(server);
        try {
            return cls("net.minecraft.util.math.BlockPos")
                .getConstructor(int.class, int.class, int.class)
                .newInstance(b[0], b[1], b[2]);
        } catch (Exception e) {
            return null;
        }
    }

    private static Object captureSender(Class<?> senderIf, final Object server,
            final StringBuffer out) throws Exception {
        final Object clientWorld = ObfuscationReflectionHelper.getPrivateValue(
            (Class) cls("net.minecraft.client.Minecraft"),
            Mc.minecraft(), "field_71441_e");
        return java.lang.reflect.Proxy.newProxyInstance(
            Actions.class.getClassLoader(),
            new Class<?>[] {senderIf},
            new java.lang.reflect.InvocationHandler() {
                @Override
                public Object invoke(Object proxy, java.lang.reflect.Method m,
                        Object[] args) {
                    String n = m.getName();
                    Class<?>[] p = m.getParameterTypes();
                    Class<?> r = m.getReturnType();
                    if (n.equals("toString") && p.length == 0) {
                        return "e2ee";
                    }
                    if (n.equals("hashCode") && p.length == 0) {
                        return System.identityHashCode(proxy);
                    }
                    if (n.equals("equals") && p.length == 1) {
                        return proxy == args[0];
                    }
                    // sendMessage(ITextComponent): the capture itself.
                    if (p.length == 1 && p[0].getName()
                            .equals("net.minecraft.util.text.ITextComponent")) {
                        out.append(unformatted(args[0])).append('\n');
                        return null;
                    }
                    // getName(): the only no-arg String on the interface.
                    if (p.length == 0 && r == String.class) {
                        return "e2ee";
                    }
                    // canUseCommand(int, String): ops-level, always true.
                    if (r == boolean.class) {
                        return Boolean.TRUE;
                    }
                    // getDisplayName(): fresh text component per call.
                    if (p.length == 0 && r.getName().equals(
                            "net.minecraft.util.text.ITextComponent")) {
                        try {
                            return textComponent("e2ee");
                        } catch (Exception e) {
                            return null;
                        }
                    }
                    // getServer(): the integrated server we run on.
                    if (p.length == 0 && r.getName()
                            .equals("net.minecraft.server.MinecraftServer")) {
                        return server;
                    }
                    // getEntityWorld(): server world 0 (console semantics —
                    // world commands like /give need a WorldServer, never
                    // the client copy). Client world is the fallback.
                    if (p.length == 0
                        && r.getName().equals("net.minecraft.world.World")) {
                        Object w = Mc.worldServerForPlayer(server);
                        return w != null ? w : clientWorld;
                    }
                    // getPosition()/getPositionVector(): the player's block
                    // (console uses spawn; nearest-player selectors need a
                    // real spot — with one player online both agree).
                    if (p.length == 0 && r.getName()
                            .equals("net.minecraft.util.math.BlockPos")) {
                        return serverPlayerBlockPos(server);
                    }
                    if (p.length == 0 && r.getName()
                            .equals("net.minecraft.util.math.Vec3d")) {
                        int[] b = serverPlayerBlock(server);
                        try {
                            return cls("net.minecraft.util.math.Vec3d")
                                .getConstructor(double.class, double.class, double.class)
                                .newInstance(b[0] + 0.5, b[1], b[2] + 0.5);
                        } catch (Exception e) {
                            return null;
                        }
                    }
                    if (r == void.class) {
                        return null;
                    }
                    if (!r.isPrimitive()) {
                        return null;
                    }
                    if (r == int.class || r == long.class
                        || r == short.class || r == byte.class) {
                        return 0;
                    }
                    if (r == double.class || r == float.class) {
                        return 0.0;
                    }
                    if (r == char.class) {
                        return (char) 0;
                    }
                    return null;
                }
            });
    }

    static JsonObject join(final String text) throws Exception {
        return join(text, null);
    }

    // Explicit world join over the socket: loads world now on the client
    // thread (idempotent: already-loaded/joining/pending answer ok, no
    // relaunch). Empty text uses the active boot descriptor or TEST_E2EE_FLAT.
    static JsonObject join(final String text, final Boolean recreateOverride) throws Exception {
        String trimmed = text != null ? text.trim() : "";
        String pending = AutoJoin.pendingWorld();
        AutoJoin.LaunchSpec boot = AutoJoin.resolveBootSpec();
        final String folder = !trimmed.isEmpty()
            ? trimmed
            : (pending != null ? pending : (boot != null && boot.world != null ? boot.world : AutoJoin.DEFAULT_TEST_WORLD));
        if (folder == null || folder.isEmpty()) {
            return SocketServer.err("no world");
        }
        if (folder.contains("..") || folder.contains("/") || folder.contains("\\") || folder.contains(":")) {
            return SocketServer.err("invalid world name: " + folder);
        }
        if (!AutoJoin.isTestWorldName(folder) && !AutoJoin.worldExistsSafe(folder)) {
            return SocketServer.err("no such world: " + folder);
        }
        final AutoJoin.LaunchSpec spec = AutoJoin.resolveJoinSpec(folder, recreateOverride);
        String activeBefore = Mc.activeWorldFolderSafe();
        if (Mc.isInWorldSafe() && (spec.recreate || !spec.world.equals(activeBefore))) {
            AutoJoin.unloadCurrentWorldAndWait(30_000L);
        }
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                AutoJoin.Result r = AutoJoin.requestJoin(spec);
                if (!r.ok) {
                    JsonObject o = SocketServer.err(r.err);
                    o.addProperty("state", r.state);
                    return o;
                }
                JsonObject o = SocketServer.ok();
                String actual = Mc.activeWorldFolderSafe();
                if (actual == null) {
                    actual = AutoJoin.joiningWorld();
                }
                if (actual == null) {
                    actual = AutoJoin.pendingWorld();
                }
                o.addProperty("world", actual != null ? actual : folder);
                o.addProperty("state", r.state);
                return o;
            }
        }, 15_000L);
    }

    // Lock-free client snapshot + best-effort in-world pos/inv/world/player:
    // never throws when player == null and never deadlocks on modal screens.
    static JsonObject state() throws Exception {
        return state(false);
    }

    static JsonObject state(final boolean withShot) throws Exception {
        boolean inWorld = Mc.isInWorldSafe();
        boolean fmlLoaded = Telemetry.isFmlLoaded();
        Object screenObj = Mc.currentScreenSafe();
        if (Telemetry.dismissedModalScreen != null && screenObj != Telemetry.dismissedModalScreen) {
            Telemetry.dismissedModalScreen = null;
        }
        boolean maskedDismissed = screenObj != null && screenObj == Telemetry.dismissedModalScreen;
        String screen = maskedDismissed
            ? "GuiScreenWorking"
            : Telemetry.simpleClassName(screenObj);
        List<String> buttons = maskedDismissed
            ? new java.util.ArrayList<String>()
            : Telemetry.currentButtonsSnapshot();
        if (!maskedDismissed && buttons.isEmpty() && screenObj != null) {
            buttons = Telemetry.readButtonsSafe(screenObj);
        }
        boolean paused = Mc.isGamePausedSafe();
        boolean minimized = Telemetry.isMinimized();
        boolean focused = Telemetry.isFocused();
        boolean mouseGrabbed = Telemetry.isMouseGrabbed();
        boolean ticking = Telemetry.isTickingNow();
        boolean serverRunning = Mc.integratedServerSafe() != null;
        boolean playerReady = Telemetry.isPlayerReadyNow(screen, inWorld, paused, ticking);
        String gameplay = Telemetry.gameplayState(screen, inWorld, paused, minimized, ticking);
        String shotPath = withShot ? Telemetry.requestScreenshot(false) : null;
        String notice = Telemetry.activeNotice();

        JsonObject o = SocketServer.ok();
        o.addProperty("version", AgentMod.VERSION);
        o.addProperty("bootId", AgentMod.BOOT_ID);
        o.addProperty("uptimeMs", System.currentTimeMillis() - AgentMod.BOOT_AT_MS);
        try {
            o.add("perf", PerfMonitor.stateSnapshot());
        } catch (Throwable ignored) {
        }
        o.addProperty("inWorld", inWorld);
        o.addProperty("fmlLoaded", fmlLoaded);
        o.addProperty("serverRunning", serverRunning);
        o.addProperty("playerReady", playerReady);
        o.addProperty("worldSettleMs", Telemetry.worldSettleMs());
        long tickAgeMs = Telemetry.lastTickAgeMs();
        if (tickAgeMs >= 0L) {
            o.addProperty("lastTickAgeMs", tickAgeMs);
        }
        long renderAgeMs = Telemetry.lastRenderAgeMs();
        if (renderAgeMs >= 0L) {
            o.addProperty("lastRenderAgeMs", renderAgeMs);
        }
        o.addProperty("screenAgeMs", Telemetry.screenAgeMs());
        String[] ctSnap = Telemetry.clientThreadSnapshot();
        if (ctSnap != null) {
            o.addProperty("clientThreadState", ctSnap[0]);
            o.addProperty("clientThreadStack", ctSnap[1]);
            String stState = Telemetry.serverThreadStateSafe();
            if (stState != null) {
                o.addProperty("serverThreadState", stState);
            }
        }
        o.addProperty("lookLocked", LookHold.isBlockLocked());
        o.addProperty("screen", screen);
        JsonArray btnArr = new JsonArray();
        for (int i = 0; i < buttons.size(); i++) {
            btnArr.add(buttons.get(i));
        }
        o.add("buttons", btnArr);
        o.addProperty("gameplay", gameplay);
        o.addProperty("ticking", ticking);
        o.addProperty("paused", paused);
        o.addProperty("minimized", minimized);
        o.addProperty("focused", focused);
        o.addProperty("mouseGrabbed", mouseGrabbed);
        o.addProperty("mouseMode", mouseGrabbed ? "grabbed" : "free");
        o.addProperty("autoJoin", AutoJoin.stateName());
        String ajWorld = Mc.activeWorldFolderSafe();
        if (ajWorld == null) {
            ajWorld = AutoJoin.joiningWorld();
        }
        if (ajWorld == null) {
            ajWorld = AutoJoin.pendingWorld();
        }
        if (ajWorld != null && !ajWorld.isEmpty()) {
            o.addProperty("autoJoinWorld", ajWorld);
        }
        if (notice != null && !notice.isEmpty()) {
            o.addProperty("notice", notice);
        } else {
            o.add("notice", JsonNull.INSTANCE);
        }
        if (shotPath != null) {
            o.addProperty("screenshot", shotPath);
        } else {
            o.add("screenshot", JsonNull.INSTANCE);
        }
        o.add("crafttweaker", Telemetry.craftTweakerStatusJson());

        if (inWorld && (ticking || paused) && !"GuiConfirmation".equals(screen) && !"GuiNotification".equals(screen)) {
            try {
                JsonObject worldData = Mc.sync(new Callable<JsonObject>() {
                    @Override
                    @SuppressWarnings({"unchecked", "rawtypes"})
                    public JsonObject call() throws Exception {
                        Object mc = Mc.minecraft();
                        Object p = Mc.player();
                        double x = Mc.d(p, F_POSX);
                        double y = Mc.d(p, F_POSY);
                        double z = Mc.d(p, F_POSZ);
                        float yaw = Mc.f(p, F_YAW);
                        float pitch = Mc.f(p, F_PITCH);
                        java.lang.reflect.Method gh = p.getClass().getMethod(M_GETHEALTH);
                        float health = ((Number) gh.invoke(p)).floatValue();
                        String playerName = String.valueOf(p.getClass().getMethod("func_70005_c_").invoke(p));
                        int dim = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                            (Class) Mc.entityClass(), p, "field_71093_bK")).intValue();

                        Object invPlayer = ObfuscationReflectionHelper.getPrivateValue(
                            (Class) cls("net.minecraft.entity.player.EntityPlayer"), p, "field_71071_by");
                        List<Object> main = (List<Object>) ObfuscationReflectionHelper.getPrivateValue(
                            (Class) cls("net.minecraft.entity.player.InventoryPlayer"), invPlayer, F_MAININV);

                        JsonObject pos = new JsonObject();
                        pos.addProperty("x", x);
                        pos.addProperty("y", y);
                        pos.addProperty("z", z);
                        pos.addProperty("yaw", yaw);
                        pos.addProperty("pitch", pitch);
                        pos.addProperty("health", health);

                        JsonObject playerObj = new JsonObject();
                        playerObj.addProperty("name", playerName);
                        playerObj.addProperty("alive", health > 0.0f);
                        playerObj.addProperty("x", x);
                        playerObj.addProperty("y", y);
                        playerObj.addProperty("z", z);
                        playerObj.addProperty("yaw", yaw);
                        playerObj.addProperty("pitch", pitch);
                        playerObj.addProperty("health", health);
                        playerObj.addProperty("dimension", dim);

                        JsonObject worldObj = new JsonObject();
                        String folder = Mc.activeWorldFolderSafe();
                        if (folder != null) {
                            worldObj.addProperty("folder", folder);
                            worldObj.addProperty("isTestWorld", AutoJoin.isTestWorldName(folder));
                        } else {
                            worldObj.addProperty("isTestWorld", false);
                        }
                        worldObj.addProperty("dimension", dim);
                        try {
                            Object cw = ObfuscationReflectionHelper.getPrivateValue(
                                (Class) Class.forName("net.minecraft.client.Minecraft"), mc, "field_71441_e");
                            Object srv = Mc.integratedServerSafe();
                            Object sw = srv != null ? Mc.worldServerForPlayer(srv) : null;
                            Object wRef = sw != null ? sw : cw;
                            if (wRef != null) {
                                Object wi = wRef.getClass().getMethod("func_72912_H").invoke(wRef);
                                Object wt = wi.getClass().getMethod("func_76067_t").invoke(wi);
                                worldObj.addProperty("worldType",
                                    String.valueOf(wt.getClass().getMethod("func_77127_a").invoke(wt)));
                                Object diff = wRef.getClass().getMethod("func_175659_aa").invoke(wRef);
                                if (diff != null) {
                                    worldObj.addProperty("difficulty", String.valueOf(diff));
                                }
                                Object gm = wi.getClass().getMethod("func_76077_q").invoke(wi);
                                if (gm != null) {
                                    worldObj.addProperty("gameMode", String.valueOf(gm));
                                }
                                Object gr = wRef.getClass().getMethod("func_82736_K").invoke(wRef);
                                boolean mobSpawn = ((Boolean) gr.getClass()
                                    .getMethod("func_82766_b", String.class)
                                    .invoke(gr, "doMobSpawning")).booleanValue();
                                worldObj.addProperty("doMobSpawning", mobSpawn);
                            }
                        } catch (Throwable ignored) {
                        }

                        JsonObject w = new JsonObject();
                        w.add("pos", pos);
                        w.add("player", playerObj);
                        w.add("world", worldObj);
                        JsonArray arr = new JsonArray();
                        for (int i = 0; i < main.size(); i++) {
                            arr.add(slotJson(main.get(i)));
                        }
                        w.add("inv", arr);
                        Telemetry.refreshWindowFlags();
                        w.add("baritone", BaritoneBridge.statusJson());
                        return w;
                    }
                }, 400L);
                o.add("pos", worldData.get("pos"));
                o.add("player", worldData.get("player"));
                o.add("world", worldData.get("world"));
                o.add("inv", worldData.get("inv"));
                o.add("baritone", worldData.get("baritone"));
                boolean freshMin = Telemetry.isMinimized();
                boolean freshGrab = Telemetry.isMouseGrabbed();
                o.addProperty("minimized", freshMin);
                o.addProperty("focused", Telemetry.isFocused());
                o.addProperty("mouseGrabbed", freshGrab);
                o.addProperty("mouseMode", freshGrab ? "grabbed" : "free");
                o.addProperty("gameplay", Telemetry.gameplayState(screen, inWorld, paused, freshMin, ticking));
                return o;
            } catch (Throwable syncErr) {
                o.addProperty("syncStalled", true);
            }
        } else if (inWorld && !ticking && !paused) {
            o.addProperty("syncStalled", true);
        }
        o.add("pos", JsonNull.INSTANCE);
        o.add("player", JsonNull.INSTANCE);
        o.add("world", JsonNull.INSTANCE);
        o.add("inv", new JsonArray());
        o.add("baritone", BaritoneBridge.cachedOrInertStatusJson());
        if (!inWorld) {
            Telemetry.refreshWindowFlagsIfDormant(screen);
            try {
                boolean freshMin = Telemetry.isMinimized();
                boolean freshGrab = Telemetry.isMouseGrabbed();
                o.addProperty("minimized", freshMin);
                o.addProperty("focused", Telemetry.isFocused());
                o.addProperty("mouseGrabbed", freshGrab);
                o.addProperty("mouseMode", freshGrab ? "grabbed" : "free");
                o.addProperty("gameplay", Telemetry.gameplayState(screen, inWorld, paused, freshMin, ticking));
            } catch (Throwable ignored) {
            }
        }
        return o;
    }

    private static double[] faceOffsets(String face) {
        String f = face == null ? "center" : face.trim().toLowerCase(java.util.Locale.ROOT);
        if ("exact".equals(f) || "none".equals(f) || "raw".equals(f)) {
            return new double[] {0.0, 0.0, 0.0};
        }
        if ("up".equals(f) || "top".equals(f)) {
            return new double[] {0.5, 0.95, 0.5};
        }
        if ("down".equals(f) || "bottom".equals(f)) {
            return new double[] {0.5, 0.05, 0.5};
        }
        if ("north".equals(f)) {
            return new double[] {0.5, 0.5, 0.05};
        }
        if ("south".equals(f)) {
            return new double[] {0.5, 0.5, 0.95};
        }
        if ("west".equals(f)) {
            return new double[] {0.05, 0.5, 0.5};
        }
        if ("east".equals(f)) {
            return new double[] {0.95, 0.5, 0.5};
        }
        return new double[] {0.5, 0.5, 0.5};
    }

    private static double[] resolveCoordOffsets(double x, double y, double z, String face) {
        String f = face == null ? "" : face.trim().toLowerCase(java.util.Locale.ROOT);
        boolean hasFraction = (x != Math.floor(x)) || (y != Math.floor(y)) || (z != Math.floor(z));
        if (hasFraction && f.isEmpty()) {
            return new double[] {0.0, 0.0, 0.0};
        }
        return faceOffsets(f.isEmpty() ? "center" : f);
    }

    private static boolean isExactFace(double[] off, String face) {
        if (off[0] != 0.0 || off[1] != 0.0 || off[2] != 0.0) {
            return false;
        }
        String f = face == null ? "" : face.trim().toLowerCase(java.util.Locale.ROOT);
        return f.isEmpty() || "exact".equals(f) || "none".equals(f) || "raw".equals(f);
    }

    static JsonObject look(final JsonObject req) throws Exception {
        if (SocketServer.rb(req, "unlock")) {
            return lookunlock();
        }
        final boolean hasCoords = req.has("x") && !req.get("x").isJsonNull()
            && req.has("y") && !req.get("y").isJsonNull()
            && req.has("z") && !req.get("z").isJsonNull();
        final boolean hasYawPitch = req.has("yaw") && !req.get("yaw").isJsonNull()
            && req.has("pitch") && !req.get("pitch").isJsonNull();
        if (!hasCoords && !hasYawPitch) {
            return SocketServer.err("look requires (x, y, z) or (yaw, pitch) or unlock:true");
        }
        final boolean lock = SocketServer.rb(req, "lock");
        final double rawX = hasCoords ? SocketServer.rn(req, "x") : 0;
        final double rawY = hasCoords ? SocketServer.rn(req, "y") : 0;
        final double rawZ = hasCoords ? SocketServer.rn(req, "z") : 0;
        final String faceArg = SocketServer.rs(req, "face");
        final double[] off = hasCoords ? resolveCoordOffsets(rawX, rawY, rawZ, faceArg) : new double[] {0, 0, 0};
        final boolean useExact = hasCoords && isExactFace(off, faceArg);
        final double rx = (useExact ? rawX : Math.floor(rawX)) + off[0];
        final double ry = (useExact ? rawY : Math.floor(rawY)) + off[1];
        final double rz = (useExact ? rawZ : Math.floor(rawZ)) + off[2];
        final double yaw = hasYawPitch ? SocketServer.rn(req, "yaw") : 0;
        final double pitch = hasYawPitch ? SocketServer.rn(req, "pitch") : 0;

        Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                if (hasCoords) {
                    if (lock) {
                        LookHold.lockPoint(rx, ry, rz);
                    } else {
                        float[] ang = LookHold.anglesTo(rx, ry, rz);
                        LookHold.armTargetAngles(ang[0], ang[1]);
                    }
                } else {
                    LookHold.armTargetAngles(yaw, pitch);
                }
                RawHold.refreshMouseOver();
                return SocketServer.ok();
            }
        });
        // Give the client loop up to ~2 ticks if raw Mouse delta needs to drain.
        try {
            Thread.sleep(100L);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
        }
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                RawHold.refreshMouseOver();
                float[] h = LookHold.head();
                JsonObject o = SocketServer.ok();
                o.addProperty("yaw", h[0]);
                o.addProperty("pitch", h[1]);
                o.addProperty("locked", LookHold.isBlockLocked());
                if (hasCoords) {
                    o.addProperty("x", rx);
                    o.addProperty("y", ry);
                    o.addProperty("z", rz);
                }
                if (BaritoneBridge.isLoaded()) {
                    if (BaritoneBridge.isActiveSafe()) {
                        o.addProperty("hint",
                            "Baritone is currently active; use /stop (or /pause) before manual look so camera control does not conflict.");
                    } else if (hasCoords && !lock) {
                        double dist = eyeDistanceTo(rx, ry, rz);
                        if (dist > 6.0) {
                            o.addProperty("hint", String.format(java.util.Locale.ROOT,
                                "Target is %.1f blocks away; use Baritone /goto %d %d %d to navigate there.",
                                dist, (int) Math.floor(rx), (int) Math.floor(ry), (int) Math.floor(rz)));
                        }
                    }
                }
                o.addProperty("hover", RawHold.mopLast);
                return o;
            }
        }, 15_000L);
    }

    private static double eyeDistanceTo(double tx, double ty, double tz) {
        try {
            Object p = Mc.player();
            double px = Mc.d(p, F_POSX);
            double py = Mc.d(p, F_POSY);
            double pz = Mc.d(p, F_POSZ);
            double eyeY = py + ((Number) p.getClass().getMethod("func_70047_e").invoke(p)).doubleValue();
            double dx = tx - px;
            double dy = ty - eyeY;
            double dz = tz - pz;
            return Math.sqrt(dx * dx + dy * dy + dz * dz);
        } catch (Throwable ignored) {
            return 0.0;
        }
    }

    static JsonObject lookunlock() throws Exception {
        return Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() {
                LookHold.unlock();
                return LookHold.statusJson();
            }
        }, 15_000L);
    }

    static JsonObject click(final JsonObject req) throws Exception {
        final String rawBtn = SocketServer.rs(req, "button").toLowerCase(java.util.Locale.ROOT);
        final int btn;
        if ("left".equals(rawBtn) || "lmb".equals(rawBtn) || "attack".equals(rawBtn) || "0".equals(rawBtn)) {
            btn = 0;
        } else if ("right".equals(rawBtn) || "rmb".equals(rawBtn) || "use".equals(rawBtn) || "1".equals(rawBtn)) {
            btn = 1;
        } else if (req.has("button") && req.get("button").isJsonPrimitive() && req.get("button").getAsJsonPrimitive().isNumber()) {
            btn = (int) SocketServer.rn(req, "button") == 1 ? 1 : 0;
        } else {
            return SocketServer.err("button must be left/right (0/1)");
        }
        final int holdTicks = Math.max(1, req.has("holdTicks") ? (int) SocketServer.rn(req, "holdTicks") : 1);
        final boolean sneak = SocketServer.rb(req, "sneak");
        final boolean hasCoords = req.has("x") && !req.get("x").isJsonNull()
            && req.has("y") && !req.get("y").isJsonNull()
            && req.has("z") && !req.get("z").isJsonNull();

        final double rawX = hasCoords ? SocketServer.rn(req, "x") : 0;
        final double rawY = hasCoords ? SocketServer.rn(req, "y") : 0;
        final double rawZ = hasCoords ? SocketServer.rn(req, "z") : 0;
        final String faceArg = SocketServer.rs(req, "face");
        final double[] off = hasCoords ? resolveCoordOffsets(rawX, rawY, rawZ, faceArg) : new double[] {0, 0, 0};
        final boolean useExact = hasCoords && isExactFace(off, faceArg);
        final double targetX = (useExact ? rawX : Math.floor(rawX)) + off[0];
        final double targetY = (useExact ? rawY : Math.floor(rawY)) + off[1];
        final double targetZ = (useExact ? rawZ : Math.floor(rawZ)) + off[2];
        final int blockX = hasCoords ? (int) Math.floor(rawX) : 0;
        final int blockY = hasCoords ? (int) Math.floor(rawY) : 0;
        final int blockZ = hasCoords ? (int) Math.floor(rawZ) : 0;

        int aimDelay = 1;
        if (hasCoords) {
            look(req);
            aimDelay = 3;
        } else if (sneak) {
            aimDelay = 2; // let keyBindSneak apply 1 tick before button press
        }

        final ClickPreSnap pre = BaritoneBridge.isLoaded() ? snapshotPreClick() : null;
        final int firedBefore = RawHold.fired.get();
        long waitMs = Math.max(5000L, (aimDelay + holdTicks) * 75L + 2000L);
        boolean completed = RawHold.performClick(btn, aimDelay, holdTicks, sneak, waitMs);

        JsonObject post = Mc.sync(new Callable<JsonObject>() {
            @Override
            public JsonObject call() {
                RawHold.refreshMouseOver();
                String screen = Mc.screenNameSafe();
                JsonObject o = SocketServer.ok();
                o.addProperty("button", btn == 0 ? "left" : "right");
                o.addProperty("holdTicks", holdTicks);
                o.addProperty("fired", Math.max(0, RawHold.fired.get() - firedBefore));
                o.addProperty("screen", screen);
                o.addProperty("hover", RawHold.mopLast);
                if (pre != null) {
                    String hint = computeClickHint(
                        pre, btn, sneak, hasCoords, targetX, targetY, targetZ, blockX, blockY, blockZ, screen);
                    if (hint != null) {
                        o.addProperty("hint", hint);
                    }
                }
                return o;
            }
        }, 15_000L);
        if (!completed) {
            post.addProperty("ok", false);
            post.addProperty("err", "click timed out waiting for client tick");
        }
        return post;
    }

    private static final class ClickPreSnap {
        boolean baritoneActive;
        String screen;
        boolean mopIsBlock;
        Object adjPos;
        Object adjBlockBefore;
        boolean hasTe;
        boolean holdingItemBlock;
        int heldCount;
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static ClickPreSnap snapshotPreClick() {
        try {
            return Mc.sync(new Callable<ClickPreSnap>() {
                @Override
                public ClickPreSnap call() {
                    ClickPreSnap snap = new ClickPreSnap();
                    snap.baritoneActive = BaritoneBridge.isActiveSafe();
                    snap.screen = Mc.screenNameSafe();
                    try {
                        RawHold.refreshMouseOver();
                        Object mc = Mc.minecraft();
                        Object mop = ObfuscationReflectionHelper.getPrivateValue(
                            (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71476_x");
                        Object world = ObfuscationReflectionHelper.getPrivateValue(
                            (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71441_e");
                        if (mop != null && world != null) {
                            Object type = mop.getClass().getField("field_72313_a").get(mop);
                            if (String.valueOf(type).contains("BLOCK")) {
                                snap.mopIsBlock = true;
                                Object bp = mop.getClass().getMethod("func_178782_a").invoke(mop);
                                snap.hasTe = world.getClass().getMethod(
                                    "func_175625_s", cls("net.minecraft.util.math.BlockPos")).invoke(world, bp) != null;
                                Object side = mop.getClass().getField("field_178784_b").get(mop);
                                if (side != null) {
                                    snap.adjPos = bp.getClass().getMethod("func_177972_a", side.getClass()).invoke(bp, side);
                                    Object st = world.getClass().getMethod(
                                        "func_180495_p", cls("net.minecraft.util.math.BlockPos")).invoke(world, snap.adjPos);
                                    snap.adjBlockBefore = st.getClass().getMethod("func_177230_c").invoke(st);
                                }
                            }
                        }
                        Object player = Mc.player();
                        Object held = player.getClass().getMethod("func_184614_ca").invoke(player);
                        if (held != null && !Boolean.TRUE.equals(held.getClass().getMethod(M_ISEMPTY).invoke(held))) {
                            Object item = held.getClass().getMethod(M_GETITEM).invoke(held);
                            snap.holdingItemBlock = cls("net.minecraft.item.ItemBlock").isInstance(item);
                            snap.heldCount = ((Number) held.getClass().getMethod(M_COUNT).invoke(held)).intValue();
                        }
                    } catch (Throwable ignored) {
                    }
                    return snap;
                }
            }, 5000L);
        } catch (Throwable ignored) {
            return new ClickPreSnap();
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static String computeClickHint(
            ClickPreSnap pre, int btn, boolean sneak, boolean hasCoords,
            double targetX, double targetY, double targetZ,
            int blockX, int blockY, int blockZ, String postScreen) {
        try {
            if (pre.baritoneActive) {
                return "Baritone is currently active; use /stop (or /pause) before manual click so controls do not conflict.";
            }
            if (hasCoords) {
                double dist = eyeDistanceTo(targetX, targetY, targetZ);
                if (dist > 4.5) {
                    return String.format(java.util.Locale.ROOT,
                        "Target is %.1f blocks away (out of reach); use Baritone /goto %d %d %d first.",
                        dist, blockX, blockY, blockZ);
                }
            }
            if (!"none".equals(pre.screen) || !"none".equals(postScreen) || !pre.mopIsBlock) {
                return null;
            }
            if (btn == 0 && !pre.hasTe) {
                return "Use Baritone (/mine <block_id> or /sel + /sel cleararea) instead of manual click-mining.";
            }
            if (btn == 1 && !sneak && !pre.hasTe && pre.holdingItemBlock) {
                boolean placed = false;
                Object player = Mc.player();
                Object held = player.getClass().getMethod("func_184614_ca").invoke(player);
                int postCount = 0;
                if (held != null && !Boolean.TRUE.equals(held.getClass().getMethod(M_ISEMPTY).invoke(held))) {
                    postCount = ((Number) held.getClass().getMethod(M_COUNT).invoke(held)).intValue();
                }
                if (postCount < pre.heldCount) {
                    placed = true;
                } else if (pre.adjPos != null) {
                    Object mc = Mc.minecraft();
                    Object world = ObfuscationReflectionHelper.getPrivateValue(
                        (Class) cls("net.minecraft.client.Minecraft"), mc, "field_71441_e");
                    if (world != null) {
                        Object st = world.getClass().getMethod(
                            "func_180495_p", cls("net.minecraft.util.math.BlockPos")).invoke(world, pre.adjPos);
                        Object adjAfter = st.getClass().getMethod("func_177230_c").invoke(st);
                        if (adjAfter != pre.adjBlockBefore) {
                            placed = true;
                        }
                    }
                }
                if (placed) {
                    return "Use Baritone (/build or /sel) for block placement instead of manual clicking.";
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    static JsonObject nbt(final JsonObject req) throws Exception {
        String kind = SocketServer.rs(req, "kind").toLowerCase(java.util.Locale.ROOT);
        if ("block".equals(kind)) {
            int x = (int) SocketServer.rn(req, "x");
            int y = (int) SocketServer.rn(req, "y");
            int z = (int) SocketServer.rn(req, "z");
            boolean target = SocketServer.rb(req, "target");
            return NbtOps.nbtBlock(x, y, z, target);
        }
        if ("entity".equals(kind)) {
            String uuid = SocketServer.rs(req, "uuid");
            String type = SocketServer.rs(req, "type");
            double radius = SocketServer.rn(req, "radius");
            boolean target = SocketServer.rb(req, "target");
            return NbtOps.nbtEntity(uuid, type, radius, target);
        }
        if ("item".equals(kind)) {
            String slot = SocketServer.rs(req, "slot");
            return NbtOps.nbtItem(slot);
        }
        return SocketServer.err("nbt kind must be block, entity, or item");
    }

    // One ItemStack as JsonElement (null element per empty slot).
    // Shared by inv()/winv()/state() so all report identical shapes.
    private static com.google.gson.JsonElement slotJson(Object stack) throws Exception {
        Method empty = stack.getClass().getMethod(M_ISEMPTY);
        if ((Boolean) empty.invoke(stack)) {
            return JsonNull.INSTANCE;
        }
        Object item = stack.getClass().getMethod(M_GETITEM).invoke(stack);
        Object rl = item.getClass().getMethod("getRegistryName").invoke(item);
        int count = ((Number) stack.getClass().getMethod(M_COUNT).invoke(stack)).intValue();
        int dmg = ((Number) stack.getClass().getMethod(M_DAMAGE).invoke(stack)).intValue();
        JsonObject o = new JsonObject();
        o.addProperty("id", String.valueOf(rl));
        o.addProperty("n", count);
        o.addProperty("dmg", dmg);
        return o;
    }
}
