package com.e2ee.agent;

import java.lang.reflect.Method;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import net.minecraftforge.fml.common.ObfuscationReflectionHelper;
import net.minecraftforge.fml.common.eventhandler.SubscribeEvent;
import net.minecraftforge.fml.common.gameevent.TickEvent;

// Tick-persistent raw key & mouse button holds. One-shot setKeyBindState can be
// wiped mid-tick; re-asserting every client tick turns "down" into a real hold.
final class RawHold {
    private static final Set<Integer> HELD = ConcurrentHashMap.newKeySet();
    private static final String M_KEYSTATE = "func_74510_a";

    private static final class PendingEvent {
        final int button;
        final boolean down;
        int ticksLeft;
        final int holdKeyCode;
        final int sneakKeyCode;
        final CountDownLatch latch;

        PendingEvent(int button, boolean down, int ticksLeft, int holdKeyCode, int sneakKeyCode, CountDownLatch latch) {
            this.button = button;
            this.down = down;
            this.ticksLeft = ticksLeft;
            this.holdKeyCode = holdKeyCode;
            this.sneakKeyCode = sneakKeyCode;
            this.latch = latch;
        }
    }

    private static final java.util.Queue<PendingEvent> PENDING =
        new java.util.concurrent.ConcurrentLinkedQueue<PendingEvent>();

    static void pressAfter(int button, int ticks) {
        PENDING.add(new PendingEvent(button, true, ticks, Integer.MIN_VALUE, Integer.MIN_VALUE, null));
    }

    static void releaseAfter(int button, int ticks) {
        PENDING.add(new PendingEvent(button, false, ticks, Integer.MIN_VALUE, Integer.MIN_VALUE, null));
    }

    // Schedule press (+ optional hold KeyBinding and sneak KeyBinding) on client tick thread.
    static boolean performClick(int button, int delayTicks, int holdTicks, boolean sneak, long timeoutMs) throws Exception {
        int pressAt = Math.max(1, delayTicks);
        int dur = Math.max(2, holdTicks);
        int releaseAt = pressAt + dur;
        int bindCode = holdTicks > 1 ? mouseKeyCode(button) : Integer.MIN_VALUE;
        int sneakCode = sneak ? sneakKeyCode() : Integer.MIN_VALUE;
        CountDownLatch done = new CountDownLatch(1);
        PENDING.add(new PendingEvent(button, true, pressAt, bindCode, sneakCode, null));
        PENDING.add(new PendingEvent(button, false, releaseAt, bindCode, sneakCode, done));
        boolean ok = done.await(timeoutMs, TimeUnit.MILLISECONDS);
        if (!ok) {
            if (bindCode != Integer.MIN_VALUE) {
                set(bindCode, false);
            }
            if (sneakCode != Integer.MIN_VALUE) {
                set(sneakCode, false);
            }
            // Schedule an immediate synthetic release in case Mouse/KeyBinding already went down.
            PENDING.add(new PendingEvent(button, false, 1, bindCode, sneakCode, null));
        }
        return ok;
    }

    private static int sneakKeyCode() {
        try {
            Object mc = Mc.minecraft();
            Object gs = ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName("net.minecraft.client.Minecraft"), mc, "field_71474_y");
            Object bind = ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName("net.minecraft.client.settings.GameSettings"), gs, "field_74311_E");
            return ((Number) ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName("net.minecraft.client.settings.KeyBinding"),
                bind, "field_74512_d")).intValue();
        } catch (Throwable ignored) {
            return 42; // LWJGL KEY_LSHIFT fallback
        }
    }

    private static int mouseKeyCode(int button) {
        // LWJGL mouse KeyBinding code in MC 1.12.2 is button - 100 (-100 = LMB, -99 = RMB).
        try {
            Object mc = Mc.minecraft();
            Object gs = ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName("net.minecraft.client.Minecraft"), mc, "field_71474_y");
            String field = button == 0 ? "field_74312_F" : "field_74313_G";
            Object bind = ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName("net.minecraft.client.settings.GameSettings"), gs, field);
            return ((Number) ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName("net.minecraft.client.settings.KeyBinding"),
                bind, "field_74512_d")).intValue();
        } catch (Throwable ignored) {
            return button - 100;
        }
    }

    static final java.util.concurrent.atomic.AtomicInteger fired =
        new java.util.concurrent.atomic.AtomicInteger(0);
    static String mopLast = "never";

    static void clearAll() {
        final java.util.List<Integer> releaseButtons = new java.util.ArrayList<Integer>();
        final java.util.List<Integer> releaseKeys = new java.util.ArrayList<Integer>();
        PendingEvent ev;
        while ((ev = PENDING.poll()) != null) {
            if (!ev.down && ev.button >= 0 && !releaseButtons.contains(Integer.valueOf(ev.button))) {
                releaseButtons.add(Integer.valueOf(ev.button));
            }
            if (ev.holdKeyCode != Integer.MIN_VALUE && !releaseKeys.contains(Integer.valueOf(ev.holdKeyCode))) {
                releaseKeys.add(Integer.valueOf(ev.holdKeyCode));
            }
            if (ev.sneakKeyCode != Integer.MIN_VALUE && !releaseKeys.contains(Integer.valueOf(ev.sneakKeyCode))) {
                releaseKeys.add(Integer.valueOf(ev.sneakKeyCode));
            }
            if (ev.latch != null) {
                ev.latch.countDown();
            }
        }
        if (!HELD.isEmpty()) {
            for (Integer c : HELD) {
                if (!releaseKeys.contains(c)) {
                    releaseKeys.add(c);
                }
            }
            HELD.clear();
        }
        if (!releaseKeys.isEmpty() || !releaseButtons.isEmpty()) {
            try {
                Mc.sync(new java.util.concurrent.Callable<Void>() {
                    @Override
                    public Void call() {
                        for (int i = 0; i < releaseKeys.size(); i++) {
                            Actions.releaseRawKeyOnClientThread(releaseKeys.get(i).intValue());
                        }
                        for (int i = 0; i < releaseButtons.size(); i++) {
                            Actions.releaseMouseButtonOnClientThread(releaseButtons.get(i).intValue());
                        }
                        return null;
                    }
                }, 5000L);
            } catch (Throwable ignored) {
            }
        }
    }

    static void set(int code, boolean down) {
        if (down) {
            HELD.add(Integer.valueOf(code));
        } else {
            HELD.remove(Integer.valueOf(code));
        }
    }

    static int count() {
        return HELD.size();
    }

    @SubscribeEvent
    public void onClientTick(TickEvent.ClientTickEvent e) {
        if (e.phase == TickEvent.Phase.START) {
            holdKeys();
        } else {
            mirrorIc2Jump();
        }
    }

    static void refreshMouseOver() {
        try {
            Object mc = Mc.minecraft();
            Object er = ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName("net.minecraft.client.Minecraft"), mc, "field_71460_t");
            Method mo;
            try {
                mo = er.getClass().getMethod("func_78473_a", float.class);
                mo.invoke(er, 1.0f);
            } catch (NoSuchMethodException noArg) {
                mo = er.getClass().getMethod("func_78473_a");
                mo.invoke(er);
            }
            Object mop = ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName("net.minecraft.client.Minecraft"), mc, "field_71476_x");
            mopLast = mop == null ? "null(still)" : String.valueOf(mop);
        } catch (Exception mopFail) {
            mopLast = "err:" + mopFail;
        }
    }

    static void holdKeys() {
        if (!HELD.isEmpty()) {
            try {
                Class<?> kb = Class.forName("net.minecraft.client.settings.KeyBinding");
                Method m = kb.getMethod(M_KEYSTATE, int.class, boolean.class);
                Integer[] codes = HELD.toArray(new Integer[HELD.size()]);
                for (int i = 0; i < codes.length; i++) {
                    m.invoke(null, codes[i].intValue(), true);
                }
            } catch (Exception ex) {
                AgentMod.LOG.warn("E2EE-AGENT rawhold failed: " + ex);
            }
        }
        if (!PENDING.isEmpty() || LookHold.armed() || !HELD.isEmpty()) {
            try {
                boolean noGui = "none".equals(Mc.screenNameSafe());
                if (noGui) {
                    LookHold.ensureFocus();
                    refreshMouseOver();
                }
                Class<?> mouse = Actions.inputClass("org.lwjgl.input.Mouse", "org.lwjglx.input.Mouse");
                Class<?> kb = Class.forName("net.minecraft.client.settings.KeyBinding");
                Method setKb = kb.getMethod(M_KEYSTATE, int.class, boolean.class);
                Method add;
                try {
                    add = mouse.getDeclaredMethod("addButtonEvent", int.class, boolean.class);
                    add.setAccessible(true);
                } catch (Exception noEvent) {
                    add = null;
                }
                int n = PENDING.size();
                for (int i = 0; i < n; i++) {
                    PendingEvent ev = PENDING.poll();
                    if (ev == null) {
                        break;
                    }
                    if (ev.sneakKeyCode != Integer.MIN_VALUE && ev.down && ev.ticksLeft <= 2) {
                        set(ev.sneakKeyCode, true);
                        setKb.invoke(null, ev.sneakKeyCode, true);
                    }
                    if (ev.ticksLeft <= 1) {
                        if (ev.holdKeyCode != Integer.MIN_VALUE) {
                            set(ev.holdKeyCode, ev.down);
                            setKb.invoke(null, ev.holdKeyCode, ev.down);
                        }
                        if (ev.sneakKeyCode != Integer.MIN_VALUE && !ev.down) {
                            set(ev.sneakKeyCode, false);
                            setKb.invoke(null, ev.sneakKeyCode, false);
                        }
                        if (ev.button >= 0) {
                            if (add != null) {
                                add.invoke(null, ev.button, ev.down);
                                fired.incrementAndGet();
                            } else {
                                try {
                                    java.lang.reflect.Field fb = mouse.getDeclaredField("buttons");
                                    fb.setAccessible(true);
                                    java.nio.ByteBuffer buf = (java.nio.ByteBuffer) fb.get(null);
                                    buf.put(ev.button, (byte) (ev.down ? 1 : 0));
                                    fired.incrementAndGet();
                                } catch (Throwable bufFail) {
                                    AgentMod.LOG.warn("E2EE-AGENT mouse click fallback failed: " + bufFail);
                                }
                            }
                        }
                        if (ev.latch != null) {
                            ev.latch.countDown();
                        }
                    } else {
                        ev.ticksLeft--;
                        PENDING.add(ev);
                    }
                }
            } catch (Exception ex) {
                AgentMod.LOG.warn("E2EE-AGENT mouseup failed: " + ex);
            }
        }
    }

    private static boolean ic2Injected = false;

    static void mirrorIc2Jump() {
        try {
            if (HELD.isEmpty() && !ic2Injected) {
                return;
            }
            Class<?> ic2 = Class.forName("ic2.core.IC2");
            Object inst;
            try {
                inst = ic2.getField("instance").get(null);
            } catch (Exception e) {
                inst = ic2.getMethod("getInstance").invoke(null);
            }
            if (inst == null) {
                return;
            }
            Object keyboard = ic2.getField("keyboard").get(inst);
            if (keyboard == null) {
                return;
            }
            Class<?> mcClass = Class.forName("net.minecraft.client.Minecraft");
            Object mcObj = mcClass.getMethod("func_71410_x").invoke(null);
            Object screen = ObfuscationReflectionHelper.getPrivateValue(
                (Class) mcClass, mcObj, "field_71462_r");
            boolean allowed = screen == null;
            if (!allowed) {
                try {
                    Class<?> guiClass = Class.forName("net.minecraft.client.gui.GuiScreen");
                    allowed = ((Boolean) ObfuscationReflectionHelper.getPrivateValue(
                        (Class) guiClass, screen, "field_146291_p")).booleanValue();
                } catch (Exception e) {
                    allowed = false;
                }
            }
            int jumpCode = 57;
            try {
                Class<?> gsClass = Class.forName("net.minecraft.client.settings.GameSettings");
                Class<?> kbClass = Class.forName("net.minecraft.client.settings.KeyBinding");
                Object gs = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) mcClass, mcObj, "field_71474_y");
                Object jumpBind = ObfuscationReflectionHelper.getPrivateValue(
                    (Class) gsClass, gs, "field_74314_A");
                jumpCode = ((Number) ObfuscationReflectionHelper.getPrivateValue(
                    (Class) kbClass, jumpBind, "field_74512_d")).intValue();
            } catch (Exception e) {
                jumpCode = 57;
            }
            boolean wantJump = allowed && HELD.contains(Integer.valueOf(jumpCode));
            Class<?> keyClass = Class.forName("ic2.core.util.Keyboard$Key");
            int jumpBit = 0;
            Object[] constants = keyClass.getEnumConstants();
            if (constants != null) {
                for (int i = 0; i < constants.length; i++) {
                    Enum<?> k = (Enum<?>) constants[i];
                    if ("jump".equals(k.name())) {
                        jumpBit = 1 << k.ordinal();
                        break;
                    }
                }
            }
            if (jumpBit == 0) {
                return;
            }
            java.lang.reflect.Field lastF = null;
            Class<?> walk = keyboard.getClass();
            while (walk != null) {
                try {
                    lastF = walk.getDeclaredField("lastKeyState");
                    break;
                } catch (NoSuchFieldException nsf) {
                    walk = walk.getSuperclass();
                }
            }
            if (lastF == null) {
                return;
            }
            lastF.setAccessible(true);
            int last = lastF.getInt(keyboard);
            if (wantJump) {
                int bits = last | jumpBit;
                sendIc2Keys(ic2, inst, keyboard, bits);
                ic2Injected = true;
            } else if (ic2Injected) {
                sendIc2Keys(ic2, inst, keyboard, last);
                ic2Injected = false;
            }
        } catch (Exception ignored) {
        }
    }

    private static void sendIc2Keys(Class<?> ic2, Object inst,
            Object keyboard, int bits) throws Exception {
        Object net = ic2.getField("network").get(inst);
        Object mgr = net.getClass().getMethod("get", boolean.class)
            .invoke(net, Boolean.FALSE);
        mgr.getClass().getMethod("initiateKeyUpdate", int.class)
            .invoke(mgr, Integer.valueOf(bits));
        Object platform = ic2.getField("platform").get(inst);
        Object player = platform.getClass().getMethod("getPlayerInstance")
            .invoke(platform);
        Class<?> epClass = Class.forName("net.minecraft.entity.player.EntityPlayer");
        keyboard.getClass().getMethod("processKeyUpdate", epClass, int.class)
            .invoke(keyboard, player, Integer.valueOf(bits));
    }
}
